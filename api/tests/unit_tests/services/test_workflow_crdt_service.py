"""Check v2 projection through the real draft lifecycle and shared draft readers."""

import json
from collections.abc import Callable
from dataclasses import dataclass
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from loro import VersionVector
from sqlalchemy import event, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import ORMExecuteState, Session, sessionmaker
from sqlalchemy.sql import Select

from core.app.entities.app_invoke_entities import InvokeFrom
from core.helper import tool_parameter_cache
from core.helper.tool_parameter_cache import ToolParameterCache, ToolParameterCacheType
from enums import DeploymentEdition
from events.app_event import app_published_workflow_was_updated
from events.event_handlers import sync_webhook_when_app_created
from extensions.ext_redis import RedisClientWrapper
from models.agent import WorkflowAgentBindingType, WorkflowAgentNodeBinding
from models.agent_config_entities import WorkflowNodeJobConfig
from models.enums import AppTriggerStatus, AppTriggerType
from models.model import AppMode
from models.trigger import AppTrigger, WorkflowWebhookTrigger
from models.workflow import Workflow, WorkflowCrdtState, WorkflowCrdtUpdate
from repositories.trigger.app_repository import SQLAlchemyAppTriggerRepository
from services import workflow_crdt_service
from services.agent.dsl_service import AgentDslService
from services.app_dsl_service import AppDslService
from services.app_generate_service import AppGenerateService
from services.errors.file import UploadFileReferenceNotFoundError
from services.trigger.webhook_service import WebhookBindingService, WebhookContext
from services.workflow_crdt_service import ensure_draft_projected, flush_crdt_to_draft
from services.workflow_crdt_store import export_graph_from_loro_doc
from services.workflow_service import WorkflowService
from tests.helpers.unit.model_factories import make_upload_file
from tests.helpers.unit.services.workflow_crdt_fixtures import (
    canvas_node,
    load_loro_doc,
    node_edit,
    seed_crdt_workflow,
    stored_draft,
    workflow_graph,
)


@dataclass(frozen=True)
class _Triggers:
    webhook_draft_bindings: WebhookBindingService


@dataclass(frozen=True)
class _Services:
    triggers: _Triggers


@pytest.fixture
def room_events(
    sqlite_session_factory: sessionmaker[Session],
    config_overrides: Callable[..., None],
    monkeypatch: pytest.MonkeyPatch,
) -> list[tuple[str, dict[str, object], str]]:
    """Enable collaboration with real webhook persistence and a captured socket transport."""
    config_overrides(WORKFLOW_COLLABORATION_V2_ENABLED=True, DEPLOYMENT_EDITION=DeploymentEdition.COMMUNITY)
    webhooks = SQLAlchemyAppTriggerRepository(session_factory=sqlite_session_factory)
    services = _Services(_Triggers(WebhookBindingService(sync_bindings=webhooks.sync_draft_webhooks)))
    monkeypatch.setattr(sync_webhook_when_app_created, "application_services", lambda: services)
    monkeypatch.setattr(
        "services.app_generate_service.WorkflowService", lambda: WorkflowService(sqlite_session_factory)
    )
    emitted: list[tuple[str, dict[str, object], str]] = []

    def record(event_name: str, payload: dict[str, object], *, room: str) -> None:
        emitted.append((event_name, payload, room))

    monkeypatch.setattr(workflow_crdt_service.sio, "emit", record)
    return emitted


def test_flush_commits_binding_backfill_file_references_and_draft_receivers(
    sqlite_session_factory: sessionmaker[Session],
    room_events: list[tuple[str, dict[str, object], str]],
    redis_transport: tuple[RedisClientWrapper, MagicMock],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A projected save has the same committed graph in PostgreSQL, Loro and draft lifecycle observers."""
    fixture = seed_crdt_workflow(
        sqlite_session_factory,
        graph={
            "nodes": [
                canvas_node(
                    "agent", {"type": "agent", "version": "2", "agent_node_kind": "dify_agent", "title": "Agent"}
                ),
                canvas_node("hook", {"type": "trigger-webhook", "title": "Webhook"}),
                canvas_node(
                    "tool",
                    {
                        "type": "tool",
                        "title": "Tool",
                        "provider_type": "builtin",
                        "provider_id": "search",
                        "provider_name": "search",
                        "tool_name": "lookup",
                        "tool_label": "Lookup",
                        "tool_configurations": {},
                        "tool_parameters": {},
                    },
                ),
            ],
            "edges": [],
            "viewport": {"x": 7, "y": 2, "zoom": 0.7},
        },
    )
    file = make_upload_file(tenant_id=fixture.app.tenant_id, created_by=fixture.editor.id)
    orphan_id = str(uuid4())
    binding = WorkflowAgentNodeBinding(
        tenant_id=fixture.app.tenant_id,
        app_id=fixture.app.id,
        workflow_id=fixture.draft_id,
        workflow_version=Workflow.VERSION_DRAFT,
        node_id="removed",
        binding_type=WorkflowAgentBindingType.INLINE_AGENT,
        agent_id=orphan_id,
        node_job_config=WorkflowNodeJobConfig(),
        created_by=fixture.editor.id,
    )
    with fixture.sessions.begin() as session:
        session.add_all([file, binding])
    state = fixture.checkpoint()
    delta = node_edit(
        state.snapshot,
        "agent",
        {
            "title": "Edited agent",
            "agent_session_generation": str(uuid4()),
            "asset": {"file_kind": "upload_file", "file_id": file.id},
        },
    )
    seq = fixture.append(state, delta)

    wrapper, commands = redis_transport
    deleted_keys: list[str] = []

    def redis_command(command: str, key: str, *_args: object, **_kwargs: object) -> None:
        if command == "DEL":
            deleted_keys.append(key)

    monkeypatch.setattr(tool_parameter_cache, "redis_client", wrapper)
    commands.side_effect = redis_command
    cache = ToolParameterCache(
        fixture.app.tenant_id,
        "builtin.search",
        "lookup",
        ToolParameterCacheType.PARAMETER,
        f"WORKFLOW.{fixture.app.id}.tool",
        redis=wrapper,
    )
    locks: list[str] = []

    def record_lock(statement: ORMExecuteState) -> None:
        if isinstance(statement.statement, Select):
            sql = str(statement.statement.compile(dialect=postgresql.dialect()))
            if "FOR UPDATE" in sql or "FOR SHARE" in sql:
                locks.append(sql.split("FROM ", 1)[1].split()[0])

    retirement: list[set[str]] = []

    def retire(*, tenant_id: str, agent_ids: set[str], account_id: str) -> None:
        assert (tenant_id, account_id) == (fixture.app.tenant_id, fixture.editor.id)
        with fixture.sessions() as observer:
            assert observer.get(WorkflowCrdtUpdate, seq) is None
            assert observer.get(WorkflowAgentNodeBinding, binding.id) is None
        retirement.append(agent_ids)

    monkeypatch.setattr(workflow_crdt_service, "retire_unowned_workflow_agents", retire)
    event.listen(fixture.sessions, "do_orm_execute", record_lock)
    try:
        flushed = flush_crdt_to_draft(fixture.app.id, tenant_id=fixture.app.tenant_id, sessions=fixture.sessions)
    finally:
        event.remove(fixture.sessions, "do_orm_execute", record_lock)
    assert flushed is not None
    assert (flushed.epoch, flushed.applied_seq) == (state.epoch, seq)
    assert locks[:2] == ["workflows", "workflow_crdt_states"]
    assert "upload_files" in locks
    assert retirement == [{orphan_id}]
    assert deleted_keys == [cache.cache_key]
    with fixture.sessions() as session:
        draft = stored_draft(session, fixture)
        graph = draft.graph_dict
        assert graph["nodes"][0]["data"]["title"] == "Edited agent"
        assert "agent_session_generation" not in graph["nodes"][0]["data"]
        assert graph["viewport"] == {"x": 7, "y": 2, "zoom": 0.7}
        assert draft.unique_hash == flushed.base_draft_hash
        assert session.scalars(select(WorkflowWebhookTrigger.node_id)).one() == "hook"
        assert session.get(WorkflowCrdtUpdate, seq) is None

    assert [name for name, _, _ in room_events] == ["graph_update", "draft_saved"]
    assert all(room == fixture.app.id for _, _, room in room_events)
    backfill = room_events[0][1]["delta"]
    assert isinstance(backfill, bytes)
    client = load_loro_doc(state.snapshot)
    client.import_(delta)
    client.import_(backfill)
    assert client.oplog_vv.distance_between(VersionVector.decode(flushed.version_vector)) == 0
    assert export_graph_from_loro_doc(client, viewport=graph["viewport"]) == graph


def test_failed_projection_preserves_checkpoint_and_update_for_retry(
    sqlite_session_factory: sessionmaker[Session],
    room_events: list[tuple[str, dict[str, object], str]],
) -> None:
    """File reference rejection rolls back the staged draft and leaves its accepted WAL in place."""
    fixture = seed_crdt_workflow(sqlite_session_factory)
    original = fixture.checkpoint()
    delta = node_edit(original.snapshot, "start", {"asset": {"file_kind": "upload_file", "file_id": str(uuid4())}})
    seq = fixture.append(original, delta)
    with pytest.raises(UploadFileReferenceNotFoundError):
        flush_crdt_to_draft(fixture.app.id, tenant_id=fixture.app.tenant_id, sessions=fixture.sessions)
    assert fixture.checkpoint() == original
    assert room_events == []
    with fixture.sessions() as session:
        assert session.get(WorkflowCrdtUpdate, seq) is not None
        assert "asset" not in stored_draft(session, fixture).graph_dict["nodes"][0]["data"]


@pytest.mark.parametrize("surface", ["run", "chatflow-run", "publish", "export"])
def test_draft_barrier_projects_wal_before_read_or_publish_lock(
    sqlite_session_factory: sessionmaker[Session], room_events: list[tuple[str, dict[str, object], str]], surface: str
) -> None:
    """Draft consumers see accepted edits, and publication keeps its existing business transaction."""
    mode = AppMode.ADVANCED_CHAT if surface == "chatflow-run" else AppMode.WORKFLOW
    fixture = seed_crdt_workflow(sqlite_session_factory, mode=mode)
    state = fixture.checkpoint()
    seq = fixture.append(state, node_edit(state.snapshot, "start", {"title": "Accepted edit"}))
    with fixture.sessions() as session:
        if surface in ("run", "chatflow-run"):
            graph = AppGenerateService._get_workflow(fixture.app, InvokeFrom.DEBUGGER, session=session).graph_dict
        elif surface == "publish":

            def require_committed_before_lock(statement: ORMExecuteState) -> None:
                if isinstance(statement.statement, Select):
                    sql = str(statement.statement.compile(dialect=postgresql.dialect()))
                    if "FROM workflows" in sql and "FOR UPDATE" in sql:
                        with fixture.sessions() as observer:
                            assert observer.get(WorkflowCrdtUpdate, seq) is None

            event.listen(session, "do_orm_execute", require_committed_before_lock)
            try:
                with app_published_workflow_was_updated.muted():
                    graph = (
                        WorkflowService(fixture.sessions)
                        .publish_workflow(session=session, app_model=fixture.app, account=fixture.editor)
                        .graph_dict
                    )
            finally:
                event.remove(session, "do_orm_execute", require_committed_before_lock)
        else:
            graph = AppDslService.load_export_data(fixture.app, session=session).data["workflow"]["graph"]
        assert graph["nodes"][0]["data"]["title"] == "Accepted edit"
        session.rollback()

    with fixture.sessions() as observer:
        assert stored_draft(observer, fixture).graph_dict["nodes"][0]["data"]["title"] == "Accepted edit"
        assert observer.get(WorkflowCrdtUpdate, seq) is None
    assert room_events[0][0] == "draft_saved"


def test_empty_barrier_and_published_run_leave_crdt_history_alone(
    sqlite_session_factory: sessionmaker[Session], room_events: list[tuple[str, dict[str, object], str]]
) -> None:
    """The empty barrier leaves the checkpoint uninitialized and production ignores pending edits."""
    fixture = seed_crdt_workflow(sqlite_session_factory)
    with fixture.sessions() as session:
        ensure_draft_projected(fixture.app.id, tenant_id=fixture.app.tenant_id, session=session)
        assert session.get(WorkflowCrdtState, fixture.app.id) is None

    state = fixture.checkpoint()
    seq = fixture.append(state, node_edit(state.snapshot, "start", {"title": "Draft only"}))
    with fixture.sessions() as session:
        result = AppGenerateService._get_workflow(fixture.app, InvokeFrom.SERVICE_API, session=session)
        assert result.graph_dict["nodes"][0]["data"]["title"] == "Published"
        assert session.get(WorkflowCrdtUpdate, seq) is not None
    assert room_events == []


def test_webhook_debug_reads_latest_wal_and_production_reads_the_publication(
    sqlite_session_factory: sessionmaker[Session], room_events: list[tuple[str, dict[str, object], str]]
) -> None:
    """Debug and production webhook admission select independent graph versions."""
    fixture = seed_crdt_workflow(
        sqlite_session_factory,
        graph={"nodes": [canvas_node("hook", {"type": "trigger-webhook", "title": "Draft"})], "edges": []},
    )
    tenant_id, app_id = fixture.app.tenant_id, fixture.app.id
    repository = SQLAlchemyAppTriggerRepository(session_factory=fixture.sessions)
    repository.sync_draft_webhooks(tenant_id=tenant_id, app_id=app_id, created_by=fixture.editor.id, node_ids=["hook"])
    with fixture.sessions.begin() as session:
        session.get_one(Workflow, fixture.published_id).graph = json.dumps(
            {
                "nodes": [canvas_node("hook", {"type": "trigger-webhook", "title": "Published"})],
                "edges": [],
            }
        )
        session.add(
            AppTrigger(
                tenant_id=tenant_id,
                app_id=app_id,
                node_id="hook",
                title="Published",
                trigger_type=AppTriggerType.TRIGGER_WEBHOOK,
                status=AppTriggerStatus.ENABLED,
            )
        )
        webhook_id = session.scalars(select(WorkflowWebhookTrigger.webhook_id)).one()

    state = fixture.checkpoint()
    seq = fixture.append(state, node_edit(state.snapshot, "hook", {"title": "Latest draft"}))
    production = repository.get_webhook_context(webhook_id=webhook_id, debug=False)
    assert isinstance(production, WebhookContext)
    assert production.node_config["data"]["title"] == "Published"
    with fixture.sessions() as session:
        assert session.get(WorkflowCrdtUpdate, seq) is not None
    assert room_events == []

    debug = repository.get_webhook_context(webhook_id=webhook_id, debug=True)
    assert isinstance(debug, WebhookContext)
    assert debug.node_config["data"]["title"] == "Latest draft"
    with fixture.sessions() as session:
        assert session.get(WorkflowCrdtUpdate, seq) is None
    assert [name for name, _, _ in room_events] == ["draft_saved"]


@pytest.mark.parametrize("enabled", [False, True])
def test_whole_graph_sync_and_restore_replace_collaboration_epochs(
    sqlite_session_factory: sessionmaker[Session],
    room_events: list[tuple[str, dict[str, object], str]],
    config_overrides: Callable[..., None],
    enabled: bool,
) -> None:
    """A prior collaboration epoch is fenced on external replacements even during flag rollback."""
    config_overrides(WORKFLOW_COLLABORATION_V2_ENABLED=enabled)
    fixture = seed_crdt_workflow(sqlite_session_factory)
    service = WorkflowService(fixture.sessions)
    initial = fixture.checkpoint()
    seq = fixture.append(initial, node_edit(initial.snapshot, "start", {"title": "Superseded"}))
    with fixture.sessions() as session:
        service.sync_draft_workflow(
            app_model=fixture.app,
            account=fixture.editor,
            session=session,
            graph=workflow_graph("Whole graph"),
            features={},
            unique_hash=stored_draft(session, fixture).unique_hash,
            environment_variables=[],
            conversation_variables=[],
        )
    reset = fixture.checkpoint()
    assert (reset.epoch, reset.applied_seq, reset.pending_updates) == (initial.epoch + 1, 0, None)
    with fixture.sessions() as session:
        assert session.get(WorkflowCrdtUpdate, seq) is None
    next_seq = fixture.append(reset, node_edit(reset.snapshot, "start", {"title": "Also superseded"}))
    with fixture.sessions() as session:
        restored = service.restore_published_workflow_to_draft(
            app_model=fixture.app, workflow_id=fixture.published_id, account=fixture.editor, session=session
        )
        assert restored.graph_dict["nodes"][0]["data"]["title"] == "Published"
    assert fixture.checkpoint().epoch == reset.epoch + 1
    assert [payload["epoch"] for event_name, payload, _ in room_events if event_name == "graph_reset"] == [2, 3]
    with fixture.sessions() as session:
        assert session.get(WorkflowCrdtUpdate, next_seq) is None


def test_dsl_import_resets_once_from_the_materialized_graph(
    sqlite_session_factory: sessionmaker[Session],
    room_events: list[tuple[str, dict[str, object], str]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The deferred DSL save seeds Loro after the binding package materializes its final graph."""
    fixture = seed_crdt_workflow(sqlite_session_factory)
    original = fixture.checkpoint()
    monkeypatch.setattr("services.app_dsl_service.WorkflowService", lambda: WorkflowService(fixture.sessions))

    def materialize(
        _self: AgentDslService, *, workflow: Workflow, **_kwargs: object
    ) -> tuple[None, list[object], set[str]]:
        workflow.graph = json.dumps(workflow_graph("Materialized destination"))
        return None, [], set()

    monkeypatch.setattr(AgentDslService, "import_workflow_packages", materialize)
    with fixture.sessions() as session:
        local_app = session.get_one(type(fixture.app), fixture.app.id)
        AppDslService(session=session)._create_or_update_app(
            app=local_app,
            account=fixture.editor,
            data={
                "app": {"mode": AppMode.WORKFLOW.value},
                "workflow": {"graph": workflow_graph("Portable")},
                "agent_packages": {"node": {}},
            },
        )

    checkpoint = fixture.checkpoint()
    assert checkpoint.epoch == original.epoch + 1
    assert room_events[0][0] == "graph_reset"
    assert len(room_events) == 1
    assert export_graph_from_loro_doc(load_loro_doc(checkpoint.snapshot))["nodes"][0]["data"] == {
        "title": "Materialized destination",
        "type": "start",
    }
