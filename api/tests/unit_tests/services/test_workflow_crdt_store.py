"""Exercise workflow CRDT checkpoints with real SQLAlchemy sessions and Loro documents."""

import json
import logging
from base64 import b64decode
from pathlib import Path
from typing import TypedDict
from uuid import uuid4

import pytest
from loro import EncodedBlobMode, ExportMode, LoroDoc, LoroMap, ValueOrContainer, VersionVector
from sqlalchemy import select
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.schema import CreateTable

from models.workflow import Workflow, WorkflowCrdtState, WorkflowCrdtUpdate
from repositories.workflow.crdt_repository import SQLAlchemyWorkflowCrdtRepository
from services.workflow_crdt_store import (
    CrdtState,
    EpochMismatchError,
    GraphItem,
    InvalidUpdateError,
    ProjectedGraph,
    WorkflowCrdtStore,
    build_loro_doc_from_graph,
    compute_sync_payload,
    export_graph_from_loro_doc,
    project_valid_graph,
    validate_update_bytes,
)
from tests.helpers.unit.model_factories import make_workflow

_APP_ID = str(uuid4())
_TENANT_ID = str(uuid4())
_WORKFLOW_ID = str(uuid4())
_EDITOR_ID = str(uuid4())
_MAX_UPDATE_BYTES = 1_048_576
_FIXTURES = Path(__file__).parents[2] / "fixtures" / "workflow_crdt"


def _graph(title: str = "Start") -> GraphItem:
    """Return a fresh draft graph with one visible node and an editor viewport."""
    return {
        "nodes": [
            {"id": "start", "type": "custom", "position": {"x": 0, "y": 0}, "data": {"title": title, "type": "start"}}
        ],
        "edges": [],
        "viewport": {"x": 25, "y": -15, "zoom": 0.75},
    }


@pytest.fixture
def database(sqlite_session_factory: sessionmaker[Session]) -> sessionmaker[Session]:
    """Persist a draft and a published version so projection can target only the draft."""
    with sqlite_session_factory.begin() as session:
        session.add_all(
            [
                make_workflow(
                    workflow_id=_WORKFLOW_ID,
                    app_id=_APP_ID,
                    tenant_id=_TENANT_ID,
                    graph=_graph(),
                    created_by=_EDITOR_ID,
                ),
                make_workflow(app_id=_APP_ID, tenant_id=_TENANT_ID, version="published", graph=_graph("Published")),
            ]
        )
    return sqlite_session_factory


def _store(session: Session) -> WorkflowCrdtStore:
    """Bind the store to this fixture's transaction."""
    return WorkflowCrdtStore(SQLAlchemyWorkflowCrdtRepository(session), max_update_bytes=_MAX_UPDATE_BYTES)


def _draft(session: Session) -> Workflow:
    """Return the fixture's persisted draft in the supplied transaction."""
    draft = session.get(Workflow, _WORKFLOW_ID)
    assert draft is not None
    return draft


def _initialize(database: sessionmaker[Session]) -> CrdtState:
    """Commit an initialized checkpoint to make it visible to separate append transactions."""
    with database.begin() as session:
        return _store(session).get_or_init_state(_APP_ID, tenant_id=_TENANT_ID)


def _load_doc(snapshot: bytes) -> LoroDoc:
    """Import a checkpoint into a fresh peer."""
    doc = LoroDoc()
    doc.import_(snapshot)
    return doc


def _start_data(doc: LoroDoc) -> LoroMap:
    """Return the live map for the fixture start node's data."""
    data = doc.get_by_str_path("nodes/start/data")
    assert isinstance(data, ValueOrContainer.Container)
    assert isinstance(data.container, LoroMap)
    return data.container


def _causal_updates(snapshot: bytes) -> tuple[bytes, bytes]:
    """Produce a title edit and a description edit whose predecessor is the first packet."""
    peer = _load_doc(snapshot)
    before_title = peer.oplog_vv
    _start_data(peer).insert("title", "Renamed")
    first = peer.export(ExportMode.Updates(before_title))
    before_description = peer.oplog_vv
    _start_data(peer).insert("desc", "Second edit")
    return first, peer.export(ExportMode.Updates(before_description))


def _append(database: sessionmaker[Session], update_bytes: bytes, *, epoch: int = 1) -> int:
    """Commit a validated packet in its own append transaction and return its sequence."""
    with database.begin() as session:
        accepted_epoch, seq = _store(session).append_update(
            _APP_ID, tenant_id=_TENANT_ID, epoch=epoch, update_bytes=update_bytes, user_id=_EDITOR_ID
        )
        assert accepted_epoch == epoch
        return seq


def _flush(database: sessionmaker[Session]) -> CrdtState:
    """Commit a checkpoint in a fresh transaction."""
    with database.begin() as session:
        return _store(session).flush_crdt_to_draft(_APP_ID, tenant_id=_TENANT_ID)


def test_models_compile_to_postgresql_binary_columns_and_a_serial_wal_key() -> None:
    """Verify the production column types, defaults, and indexed lookup paths."""
    state = WorkflowCrdtState.metadata.tables[WorkflowCrdtState.__tablename__]
    wal = WorkflowCrdtUpdate.metadata.tables[WorkflowCrdtUpdate.__tablename__]
    state_ddl = str(CreateTable(state).compile(dialect=postgresql.dialect()))
    wal_ddl = str(CreateTable(wal).compile(dialect=postgresql.dialect()))
    assert "snapshot BYTEA NOT NULL" in state_ddl
    assert "pending_updates BYTEA" in state_ddl
    assert "pending_updates BYTEA NOT NULL" not in state_ddl
    assert "version_vector BYTEA NOT NULL" in state_ddl
    assert "app_id UUID NOT NULL" in state_ddl
    assert "base_draft_hash VARCHAR(64) NOT NULL" in state_ddl
    assert "schema_version INTEGER DEFAULT 1 NOT NULL" in state_ddl
    assert "epoch BIGINT DEFAULT 1 NOT NULL" in state_ddl
    assert "applied_seq BIGINT DEFAULT 0 NOT NULL" in state_ddl
    assert "seq BIGSERIAL NOT NULL" in wal_ddl
    assert "update_bytes BYTEA NOT NULL" in wal_ddl
    assert {index.name: list(index.columns.keys()) for index in state.indexes} == {
        "workflow_crdt_states_tenant_idx": ["tenant_id"]
    }
    assert {index.name: list(index.columns.keys()) for index in wal.indexes} == {
        "workflow_crdt_updates_app_epoch_seq_idx": ["app_id", "epoch", "seq"]
    }


def test_append_rejects_invalid_packets_and_stale_epochs(database: sessionmaker[Session]) -> None:
    """Only a valid packet with the current tenant's epoch creates a WAL row."""
    initial = _initialize(database)
    first, _ = _causal_updates(initial.snapshot)
    corrupt = first[:-1] + bytes([first[-1] ^ 1])

    with database.begin() as session:
        store = _store(session)
        for payload in (b"", b"loro junk", corrupt, initial.snapshot, b"x" * (_MAX_UPDATE_BYTES + 1)):
            with pytest.raises(InvalidUpdateError):
                store.append_update(_APP_ID, tenant_id=_TENANT_ID, epoch=1, update_bytes=payload, user_id=_EDITOR_ID)
        with pytest.raises(EpochMismatchError) as stale:
            store.append_update(_APP_ID, tenant_id=_TENANT_ID, epoch=2, update_bytes=first, user_id=_EDITOR_ID)
        assert (stale.value.received_epoch, stale.value.current_epoch) == (2, 1)
        with pytest.raises(EpochMismatchError) as wrong_tenant:
            store.append_update(_APP_ID, tenant_id=str(uuid4()), epoch=1, update_bytes=first, user_id=_EDITOR_ID)
        assert wrong_tenant.value.current_epoch is None
        assert not store.has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)

    validate_update_bytes(first, max_update_bytes=len(first))
    seq = _append(database, first)
    with database() as session:
        row = session.get(WorkflowCrdtUpdate, seq)
        assert row is not None
        assert (row.app_id, row.tenant_id, row.epoch, row.user_id, row.update_bytes) == (
            _APP_ID,
            _TENANT_ID,
            1,
            _EDITOR_ID,
            first,
        )
        assert row.created_at.tzinfo is None


def test_flush_is_atomic_and_targets_only_the_draft(database: sessionmaker[Session]) -> None:
    """Rolling back restores both the checkpoint and WAL; committing preserves the viewport."""
    initial = _initialize(database)
    first, _ = _causal_updates(initial.snapshot)
    seq = _append(database, first)
    with database() as session:
        assert _store(session).flush_crdt_to_draft(_APP_ID, tenant_id=_TENANT_ID).applied_seq == seq
        assert session.get(WorkflowCrdtUpdate, seq) is None
        session.rollback()

    with database.begin() as session:
        store = _store(session)
        assert store.get_or_init_state(_APP_ID, tenant_id=_TENANT_ID) == initial
        assert _draft(session).graph_dict == _graph()
        assert store.has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)
        assert not store.has_pending_updates(_APP_ID, tenant_id=str(uuid4()))
        flushed = store.ensure_draft_projected(_APP_ID, tenant_id=_TENANT_ID)
        assert flushed is not None
        assert flushed.applied_seq == seq

    with database() as session:
        draft = _draft(session)
        assert draft.graph_dict["nodes"][0]["data"]["title"] == "Renamed"
        assert draft.graph_dict["viewport"] == _graph()["viewport"]
        assert draft.updated_by == _EDITOR_ID
        state = session.get(WorkflowCrdtState, _APP_ID)
        assert state is not None
        assert state.base_draft_hash == draft.unique_hash
        assert state.applied_seq == seq
        assert state.updated_by == _EDITOR_ID
        assert state.updated_at == draft.updated_at
        assert state.schema_version == 1
        published = session.scalar(select(Workflow).where(Workflow.version == "published"))
        assert published is not None
        assert published.graph_dict == _graph("Published")
        assert _store(session).ensure_draft_projected(_APP_ID, tenant_id=_TENANT_ID) is None


def test_flush_skips_corrupt_wal_rows_and_records_watermark(
    database: sessionmaker[Session], caplog: pytest.LogCaptureFixture
) -> None:
    """A corrupt persisted packet does not suppress a later edit in the same epoch."""
    initial = _initialize(database)
    first, second = _causal_updates(initial.snapshot)
    _append(database, first)
    with database.begin() as session:
        corrupt = WorkflowCrdtUpdate(
            app_id=_APP_ID, tenant_id=_TENANT_ID, epoch=1, update_bytes=b"corrupt", user_id=str(uuid4())
        )
        session.add(corrupt)
    seq = _append(database, second)
    caplog.set_level(logging.INFO, logger="services.workflow_crdt_store")

    flushed = _flush(database)
    assert flushed.applied_seq == seq
    assert flushed.updated_by == _EDITOR_ID
    assert flushed.pending_updates is None
    assert _start_data(_load_doc(flushed.snapshot)).get_deep_value() == {
        "type": "start",
        "title": "Renamed",
        "desc": "Second edit",
    }
    records = {record.message: record for record in caplog.records}
    assert records["workflow_crdt_update_skipped"].__dict__["seq"] == corrupt.seq
    assert records["workflow_crdt_flush"].__dict__["import_ms"] >= 0
    assert records["workflow_crdt_flush"].__dict__["export_ms"] >= 0
    with database() as session:
        assert not _store(session).has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)


def test_flush_persists_causal_pending_updates_across_transactions(database: sessionmaker[Session]) -> None:
    """The second packet is removed from WAL only after its pending bytes are checkpointed."""
    initial = _initialize(database)
    first, second = _causal_updates(initial.snapshot)
    second_seq = _append(database, second)
    pending = _flush(database)
    assert pending.applied_seq == second_seq
    assert pending.pending_updates is not None
    assert (
        VersionVector.decode(pending.version_vector).distance_between(VersionVector.decode(initial.version_vector)) == 0
    )
    assert _start_data(_load_doc(pending.snapshot)).get_deep_value() == {"type": "start", "title": "Start"}

    first_seq = _append(database, first)
    assert first_seq > second_seq
    restored = _flush(database)
    assert restored.pending_updates is None
    assert restored.applied_seq == first_seq
    with database() as session:
        assert _draft(session).graph_dict["nodes"][0]["data"] == {
            "type": "start",
            "title": "Renamed",
            "desc": "Second edit",
        }


def test_empty_projection_keeps_the_draft_and_checkpoints_the_deletion(
    database: sessionmaker[Session], caplog: pytest.LogCaptureFixture
) -> None:
    """Keep the persisted nonempty graph and record the deletion in the authoritative history."""
    initial = _initialize(database)
    peer = _load_doc(initial.snapshot)
    version = peer.oplog_vv
    peer.get_map("nodes").delete("start")
    seq = _append(database, peer.export(ExportMode.Updates(version)))

    state = _flush(database)
    assert state.applied_seq == seq
    assert state.base_draft_hash == initial.base_draft_hash
    assert export_graph_from_loro_doc(_load_doc(state.snapshot)) == {"nodes": [], "edges": []}
    assert any(record.message == "workflow_crdt_empty_projection" for record in caplog.records)
    with database() as session:
        assert _draft(session).graph_dict == _graph()
        assert _draft(session).updated_by is None
        assert not _store(session).has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)


def test_reset_clears_pending_and_stale_wal_for_a_new_epoch(database: sessionmaker[Session]) -> None:
    """Reset and a same-transaction draft replacement share a hash and invalidate older packets."""
    initial = _initialize(database)
    first, second = _causal_updates(initial.snapshot)
    _append(database, second)
    assert _flush(database).pending_updates is not None
    _append(database, first)

    replacement = _graph("Restored")
    with database.begin() as session:
        _draft(session).graph = json.dumps(replacement)
        epoch, snapshot, version = _store(session).reset_from_graph(_APP_ID, replacement, tenant_id=_TENANT_ID)
        assert epoch == initial.epoch + 1
        assert _start_data(_load_doc(snapshot)).get_deep_value() == {"type": "start", "title": "Restored"}
    with database.begin() as session:
        store = _store(session)
        state = store.get_or_init_state(_APP_ID, tenant_id=_TENANT_ID)
        assert (state.epoch, state.snapshot, state.version_vector) == (epoch, snapshot, version)
        assert state.pending_updates is None
        assert state.applied_seq == 0
        assert not store.has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)
        with pytest.raises(EpochMismatchError):
            store.append_update(_APP_ID, tenant_id=_TENANT_ID, epoch=1, update_bytes=first, user_id=_EDITOR_ID)


def test_flush_recovers_from_a_bypass_draft_write(database: sessionmaker[Session]) -> None:
    """An external draft write supersedes stale WAL and rebuilds the checkpoint once."""
    initial = _initialize(database)
    first, _ = _causal_updates(initial.snapshot)
    _append(database, first)
    with database.begin() as session:
        _draft(session).graph = json.dumps(_graph("External"))

    rebuilt = _flush(database)
    assert rebuilt.epoch == initial.epoch + 1
    assert _start_data(_load_doc(rebuilt.snapshot)).get_deep_value() == {"type": "start", "title": "External"}
    with database.begin() as session:
        assert _store(session).get_or_init_state(_APP_ID, tenant_id=_TENANT_ID) == rebuilt
        assert not _store(session).has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)


def test_sync_payload_catches_up_from_unprojected_wal(database: sessionmaker[Session]) -> None:
    """A current client gets a delta including the WAL while the draft remains unprojected."""
    initial = _initialize(database)
    first, _ = _causal_updates(initial.snapshot)
    _append(database, first)
    with database.begin() as session:
        epoch, _, current = _store(session).load_current_doc(_APP_ID, tenant_id=_TENANT_ID)
        assert _draft(session).graph_dict == _graph()
        assert _store(session).has_pending_updates(_APP_ID, tenant_id=_TENANT_ID)

    payload = compute_sync_payload(current, epoch, client_epoch=epoch, client_version_bytes=initial.version_vector)
    assert not payload["reset_required"]
    delta = payload.get("server_delta")
    assert isinstance(delta, bytes)
    client = _load_doc(initial.snapshot)
    client.import_(delta)
    assert client.get_deep_value() == current.get_deep_value()
    assert client.oplog_vv.distance_between(VersionVector.decode(payload["server_version"])) == 0


@pytest.mark.parametrize(
    ("epoch", "version"),
    [(None, None), (2, b"\x00"), (1, None), (1, b""), (1, b"invalid"), (1, b"\x00\xff")],
)
def test_sync_payload_resets_a_stale_or_invalid_client(epoch: int | None, version: bytes | None) -> None:
    """An unknown epoch or malformed version gets the server's full snapshot."""
    doc = build_loro_doc_from_graph(_graph())
    payload = compute_sync_payload(doc, 1, client_epoch=epoch, client_version_bytes=version)
    assert payload["reset_required"]
    snapshot = payload.get("snapshot")
    assert isinstance(snapshot, bytes)
    assert LoroDoc.decode_import_blob_meta(snapshot, True).mode == EncodedBlobMode.Snapshot
    assert _load_doc(snapshot).get_deep_value() == doc.get_deep_value()


def test_project_ignores_legacy_node_selection_without_rewriting_the_snapshot() -> None:
    """Loading an old snapshot must preserve its history but omit editor selection from the draft."""
    doc = build_loro_doc_from_graph(_graph())
    start = doc.get_by_str_path("nodes/start")
    assert isinstance(start, ValueOrContainer.Container)
    assert isinstance(start.container, LoroMap)
    start.container.insert("selected", True)
    _start_data(doc).insert("selected", True)
    restored = _load_doc(doc.export(ExportMode.Snapshot()))
    before = restored.get_deep_value()

    projected = export_graph_from_loro_doc(restored)

    assert "selected" not in projected["nodes"][0]
    assert projected["nodes"][0]["data"] == {"title": "Start", "type": "start"}
    assert restored.get_deep_value() == before


def test_project_empty_doc_without_registering_root_containers() -> None:
    """An unseeded document materializes an empty graph without creating Loro containers."""
    doc = LoroDoc()
    raw = doc.get_deep_value()
    assert export_graph_from_loro_doc(doc) == {"nodes": [], "edges": []}
    assert doc.get_deep_value() == raw


class _PythonGolden(TypedDict):
    snapshot: str
    version: str
    projected: ProjectedGraph


class _JavaScriptGolden(_PythonGolden):
    deleteParent: str
    editChild: str
    appendPrompt: str


class _Goldens(TypedDict):
    python: _PythonGolden
    javascript: _JavaScriptGolden


def test_python_build_matches_the_checkpoint_used_by_javascript() -> None:
    """The Python builder still produces the data and projection consumed by the JS tests."""
    graph: GraphItem = json.loads((_FIXTURES / "graph.json").read_text())
    golden: _Goldens = json.loads((_FIXTURES / "golden.json").read_text())
    python = golden["python"]
    built = build_loro_doc_from_graph(graph)
    decoded = _load_doc(b64decode(python["snapshot"]))
    assert built.get_deep_value() == decoded.get_deep_value()
    assert decoded.oplog_vv.distance_between(VersionVector.decode(b64decode(python["version"]))) == 0
    assert export_graph_from_loro_doc(built) == python["projected"]


def test_javascript_packets_converge_in_python_after_a_pending_checkpoint() -> None:
    """Restore an out-of-order JS update and merge concurrent deletion and edits without data loss."""
    golden: _Goldens = json.loads((_FIXTURES / "golden.json").read_text())
    javascript = golden["javascript"]
    source = _load_doc(b64decode(golden["python"]["snapshot"]))
    source.import_(b64decode(javascript["deleteParent"]))
    status = source.import_(b64decode(javascript["appendPrompt"]))
    assert status.pending is not None
    pending = source.export_pending_updates()
    assert pending is not None

    restored = _load_doc(source.export(ExportMode.Snapshot()))
    assert restored.import_(pending).pending is not None
    restored.import_(b64decode(javascript["editChild"]))
    assert restored.export_pending_updates() is None
    merged = _load_doc(b64decode(javascript["snapshot"]))
    raw = restored.get_deep_value()
    assert raw == merged.get_deep_value()
    assert restored.oplog_vv.distance_between(VersionVector.decode(b64decode(javascript["version"]))) == 0
    projected = export_graph_from_loro_doc(restored)
    assert projected == javascript["projected"]
    assert restored.get_deep_value() == raw
    assert {node["id"] for node in projected["nodes"]}.isdisjoint(
        {"iteration", "iteration-child", "iteration-grandchild"}
    )
    assert "iteration-child-link" not in {edge["id"] for edge in projected["edges"]}


def test_project_keeps_children_in_existing_order_with_correct_types() -> None:
    """Reconcile the projected child index without changing node or edge inputs."""
    parent: GraphItem = {
        "id": "parent",
        "data": {"type": "loop", "_children": [{"nodeId": "b", "nodeType": "start"}, {"nodeId": "missing"}]},
    }
    nodes: list[GraphItem] = [
        {"id": "a", "parentId": "parent", "data": {"type": "llm"}},
        parent,
        {"id": "b", "parentId": "parent", "data": {"type": "tool"}},
        {"id": "orphan", "parentId": "missing", "data": {"type": "code"}},
        {"id": "descendant", "parentId": "orphan", "data": {"type": "code"}},
    ]
    edges: list[GraphItem] = [
        {"id": "visible", "source": "a", "target": "b"},
        {"id": "dangling", "source": "parent", "target": "descendant"},
    ]
    before = json.dumps((nodes, edges))
    projected = project_valid_graph(nodes, edges)
    assert [node["id"] for node in projected["nodes"]] == ["parent", "a", "b"]
    assert projected["nodes"][0]["data"] == {
        "type": "loop",
        "_children": [{"nodeId": "b", "nodeType": "tool"}, {"nodeId": "a", "nodeType": "llm"}],
    }
    assert projected["edges"] == [edges[0]]
    assert json.dumps((nodes, edges)) == before
