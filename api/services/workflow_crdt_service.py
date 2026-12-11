"""Join CRDT projection and whole-graph replacement to the workflow draft lifecycle."""

import logging
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from configs import dify_config
from events.app_event import app_draft_workflow_was_synced
from extensions.application_services.agent_retirement import retire_unowned_workflow_agents
from extensions.ext_socketio import sio
from libs.helper import to_timestamp
from models.model import App, AppMode
from models.workflow import Workflow
from repositories.workflow.crdt_repository import SQLAlchemyWorkflowCrdtRepository
from repositories.workflow.upload_file_references import lock_new_workflow_upload_file_references
from repositories.workflow_collaboration_repository import WorkflowCollaborationRepository
from services.workflow_crdt_store import CrdtState, DraftNotFoundError, WorkflowCrdtStore

logger = logging.getLogger(__name__)

WORKFLOW_COLLABORATION_APP_MODES = (AppMode.WORKFLOW, AppMode.ADVANCED_CHAT)


@dataclass(frozen=True, slots=True)
class DraftGraphReset:
    """Capture a staged epoch and draft metadata for delivery after commit."""

    app_id: str
    epoch: int
    snapshot: bytes
    hash: str
    updated_at: int


def build_crdt_store(repository: SQLAlchemyWorkflowCrdtRepository) -> WorkflowCrdtStore:
    """Bind Loro operations and the configured packet limit to the repository transaction."""
    return WorkflowCrdtStore(repository, max_update_bytes=dify_config.WORKFLOW_COLLABORATION_CRDT_MAX_UPDATE_BYTES)


def initialize_draft_crdt(session: Session, *, app_id: str, tenant_id: str) -> CrdtState:
    """Read or initialize the admitted draft's checkpoint under the caller's transaction."""
    return build_crdt_store(SQLAlchemyWorkflowCrdtRepository(session)).get_or_init_state(app_id, tenant_id=tenant_id)


def reset_draft_crdt(session: Session, draft: Workflow) -> DraftGraphReset | None:
    """Stage a new epoch from the final Workflow/Chatflow graph in the caller's write transaction.

    The caller owns the draft lock or its initial insert. The prior WAL and causal pending updates
    are discarded atomically. With v2 disabled, only apps with an existing checkpoint are reset.
    """
    repository = SQLAlchemyWorkflowCrdtRepository(session)
    if not dify_config.WORKFLOW_COLLABORATION_V2_ENABLED and not repository.has_state(
        draft.app_id, tenant_id=draft.tenant_id
    ):
        return None
    session.flush()
    epoch, snapshot, _ = build_crdt_store(repository).reset_from_graph(
        draft.app_id, draft.graph_dict, tenant_id=draft.tenant_id
    )
    return DraftGraphReset(draft.app_id, epoch, snapshot, draft.unique_hash, _updated_at(draft))


def publish_graph_reset(reset: DraftGraphReset | None) -> None:
    """Publish a committed graph replacement and refresh its epoch cache."""
    if reset is None:
        return
    refresh_collaboration_epoch(reset.app_id, reset.epoch)
    _emit(
        reset.app_id,
        "graph_reset",
        {"epoch": reset.epoch, "snapshot": reset.snapshot, "hash": reset.hash, "updatedAt": reset.updated_at},
    )


def refresh_collaboration_epoch(app_id: str, epoch: int) -> None:
    """Warm the epoch cache after reading or committing a checkpoint. PostgreSQL remains authoritative."""
    try:
        WorkflowCollaborationRepository().refresh_cached_epoch(app_id, epoch)
    except Exception:
        logger.exception("Failed to refresh workflow collaboration epoch: app_id=%s epoch=%s", app_id, epoch)


def ensure_draft_projected(app_id: str, *, tenant_id: str, session: Session) -> None:
    """Project accepted updates before an admitted draft read or before taking business row locks.

    Projection owns a separate transaction on the same bind. The caller's work is never committed here.
    The empty-WAL path probes an index and returns before taking any row locks.
    """
    if dify_config.WORKFLOW_COLLABORATION_V2_ENABLED:
        flush_crdt_to_draft(app_id, tenant_id=tenant_id, sessions=sessionmaker(session.get_bind().engine))


def flush_crdt_to_draft(app_id: str, *, tenant_id: str, sessions: sessionmaker[Session]) -> CrdtState | None:
    """Project a live Workflow/Chatflow draft and compact its WAL before publishing save effects.

    The session owns all graph, file reference, binding, and checkpoint writes. Failures during
    staging preserve the WAL for retry. Empty logs and deleted apps need no projection.
    """
    from services.agent.workflow_publish_service import WorkflowAgentPublishService

    with sessions() as session:
        repository = SQLAlchemyWorkflowCrdtRepository(session)
        store = build_crdt_store(repository)
        if not store.has_pending_updates(app_id, tenant_id=tenant_id):
            return None
        app = session.scalar(
            select(App).where(
                App.id == app_id,
                App.tenant_id == tenant_id,
                App.status == "normal",
                App.mode.in_(WORKFLOW_COLLABORATION_APP_MODES),
            )
        )
        if app is None:
            return None
        try:
            locked = repository.lock_draft_and_state(app_id, tenant_id=tenant_id)
        except DraftNotFoundError:
            return None

        previous = locked.state
        draft = locked.draft
        previous_graph = draft.graph
        retirement_candidates: set[str] = set()

        def finalize_projection(account_id: str) -> None:
            """Validate the staged graph and collect retirements while the draft and checkpoint are locked."""
            lock_new_workflow_upload_file_references(
                session, tenant_id=tenant_id, previous_payloads=(previous_graph,), current_payloads=(draft.graph,)
            )
            retirement_candidates.update(
                WorkflowAgentPublishService.sync_agent_bindings_for_draft(
                    session=session, draft_workflow=draft, account_id=account_id
                )
            )
            WorkflowAgentPublishService.validate_agent_nodes_for_draft_sync(session=session, draft_workflow=draft)

        state, backfill = store.flush_locked(
            locked, app_id=app_id, tenant_id=tenant_id, finalize_projection=finalize_projection
        )
        if previous is not None and (state.epoch, state.applied_seq) == (previous.epoch, previous.applied_seq):
            return state
        updated_at = _updated_at(draft)
        session.expire_on_commit = False
        session.commit()

    if previous is None or previous.epoch != state.epoch:
        publish_graph_reset(DraftGraphReset(app_id, state.epoch, state.snapshot, state.base_draft_hash, updated_at))
    else:
        try:
            try:
                retire_unowned_workflow_agents(
                    tenant_id=tenant_id, agent_ids=retirement_candidates, account_id=state.updated_by
                )
            finally:
                app_draft_workflow_was_synced.send(app, synced_draft_workflow=draft)
        finally:
            refresh_collaboration_epoch(app_id, state.epoch)
            if backfill is not None:
                _emit(app_id, "graph_update", {"epoch": state.epoch, "seq": state.applied_seq, "delta": backfill})
            _emit(
                app_id,
                "draft_saved",
                {
                    "epoch": state.epoch,
                    "seq": state.applied_seq,
                    "hash": state.base_draft_hash,
                    "updatedAt": updated_at,
                },
            )
    return state


def _updated_at(draft: Workflow) -> int:
    """Use the workflow response's timestamp convention for collaboration events."""
    return to_timestamp(draft.updated_at or draft.created_at)


def _emit(app_id: str, event: str, payload: dict[str, object]) -> None:
    """Deliver committed state to the room and log transport failures."""
    try:
        sio.emit(event, payload, room=app_id)
    except Exception:
        logger.exception("Failed to emit workflow collaboration %s: app_id=%s", event, app_id)
