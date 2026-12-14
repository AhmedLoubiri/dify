"""Checkpoint Loro history and materialize the canvas view in the caller's transaction."""

from __future__ import annotations

import logging
from collections import defaultdict, deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from time import perf_counter
from typing import TYPE_CHECKING, Literal, NotRequired, Protocol, TypedDict

from loro import EncodedBlobMode, ExportMode, LoroDoc, LoroList, LoroMap, ValueOrContainer, VersionVector

if TYPE_CHECKING:
    from loro import LoroValue

logger = logging.getLogger(__name__)

_REQUIRED_NODE_FIELDS = ("id", "type", "position", "sourcePosition", "targetPosition")
_OPTIONAL_NODE_FIELDS = (
    "width",
    "height",
    "parentId",
    "positionAbsolute",
    "extent",
    "zIndex",
    "draggable",
    "selectable",
    "dragHandle",
    "dragging",
    "connectable",
    "expandParent",
    "focusable",
    "hidden",
    "style",
    "className",
    "ariaLabel",
    "resizing",
    "deletable",
)
_SHARED_PRIVATE_DATA_FIELDS = frozenset(
    {
        "_children",
        "_connectedSourceHandleIds",
        "_connectedTargetHandleIds",
        "_targetBranches",
    }
)

type GraphItem = dict[str, LoroValue]


class ProjectedGraph(TypedDict):
    """The valid canvas view, with a viewport only when supplied by the caller."""

    nodes: list[GraphItem]
    edges: list[GraphItem]
    viewport: NotRequired[Mapping[str, LoroValue]]


class InvalidUpdateError(ValueError):
    """The packet cannot be appended to the Loro update log."""


class EpochMismatchError(ValueError):
    """The supplied epoch has no matching checkpoint in the admitted app."""

    def __init__(self, *, received_epoch: int, current_epoch: int | None) -> None:
        """Report the rejected epoch; None means the app has no initialized state."""
        self.received_epoch = received_epoch
        self.current_epoch = current_epoch
        message = f"Expected CRDT epoch {current_epoch}, received {received_epoch}"
        if current_epoch is None:
            message = "Workflow CRDT state has not been initialized"
        super().__init__(message)


class DraftNotFoundError(LookupError):
    """The admitted app has no draft to use as the checkpoint's base."""


def _objects(value: LoroValue) -> list[GraphItem]:
    """Extract the object entries of a graph array; missing arrays are empty."""
    return [entry for entry in value if isinstance(entry, dict)] if isinstance(value, list) else []


def build_loro_doc_from_graph(graph: Mapping[str, LoroValue]) -> LoroDoc:
    """Seed a full document from a draft using the collaboration manager's container layout."""
    doc = LoroDoc()
    nodes = doc.get_map("nodes")
    edges = doc.get_map("edges")
    for node in _objects(graph.get("nodes")):
        _insert_node(nodes, node)

    for index, edge in enumerate(_objects(graph.get("edges"))):
        edge_id = edge.get("id")
        if not isinstance(edge_id, str):
            edge_id = f"edge:{index}"
        if isinstance(edge_data := edge.get("data"), dict):
            edge = {
                **edge,
                "data": {key: value for key, value in edge_data.items() if key != "_connectedNodeIsSelected"},
            }
        edges.insert(edge_id, edge)
    doc.commit()
    return doc


def _insert_node(nodes: LoroMap, node: GraphItem) -> None:
    """Write a canvas node using the shared node and data container layout."""
    node_id = node["id"]
    assert isinstance(node_id, str)
    container = nodes.insert_container(node_id, LoroMap())
    assert isinstance(container, LoroMap)
    for key in _REQUIRED_NODE_FIELDS:
        container.insert(key, node.get(key))
    for key in _OPTIONAL_NODE_FIELDS:
        if key in node:
            container.insert(key, node[key])

    data = container.insert_container("data", LoroMap())
    assert isinstance(data, LoroMap)
    if isinstance(node_data := node.get("data"), dict):
        for key, value in node_data.items():
            if key != "selected" and (not key.startswith("_") or key in _SHARED_PRIVATE_DATA_FIELDS):
                _insert_node_data_value(data, key, value)


def _insert_node_data_value(data: LoroMap, key: str, value: LoroValue) -> None:
    """Preserve the shared list representation of editable array fields."""
    if key in {"variables", "parameters"} or (key == "prompt_template" and isinstance(value, list)):
        items = data.insert_container(key, LoroList())
        assert isinstance(items, LoroList)
        if isinstance(value, list):
            for item in value:
                items.push(item)
    else:
        data.insert(key, value)


def _map_entry(parent: LoroMap, key: str) -> LoroMap | None:
    """Return a nested map when the key holds a Loro map container."""
    value = parent.get(key)
    if isinstance(value, ValueOrContainer.Container) and isinstance(value.container, LoroMap):
        return value.container
    return None


def _backfill_node_data(doc: LoroDoc, before: ProjectedGraph, after: Mapping[str, LoroValue]) -> bytes | None:
    """Apply server-owned binding fields while preserving the other canvas history and live containers.

    Projection finalization may edit node data. The graph topology and node identities stay fixed.
    """
    original_data = {node["id"]: node.get("data") for node in before["nodes"] if isinstance(node["id"], str)}
    version = doc.oplog_vv
    nodes = doc.get_map("nodes")
    for node in _objects(after.get("nodes")):
        node_id = node["id"]
        assert isinstance(node_id, str)
        previous = original_data[node_id]
        current = node["data"]
        if current != previous:
            node_map = _map_entry(nodes, node_id)
            if node_map is None:
                nodes.insert(node_id, node)
            elif (data_map := _map_entry(node_map, "data")) is None:
                node_map.insert("data", current)
            else:
                assert isinstance(previous, dict)
                assert isinstance(current, dict)
                for key in previous.keys() - current.keys():
                    data_map.delete(key)
                for key, value in current.items():
                    if key not in previous or previous[key] != value:
                        _insert_node_data_value(data_map, key, value)

    doc.commit()
    return doc.export(ExportMode.Updates(version)) if doc.oplog_vv.distance_between(version) else None


def _project_node(node: GraphItem, children: Sequence[GraphItem]) -> GraphItem:
    """Omit legacy editor selection and reconcile child order without mutating the source node."""
    if "selected" in node:
        node = {key: value for key, value in node.items() if key != "selected"}
    data = node.get("data")
    if not isinstance(data, dict):
        return {**node, "data": {}}
    if "selected" in data:
        data = {key: value for key, value in data.items() if key != "selected"}
        node = {**node, "data": data}

    current = data.get("_children")
    if current is None and data.get("type") not in ("iteration", "loop"):
        return node

    child_types = {
        child_id: child_data.get("type")
        for child in children
        if isinstance(child_id := child.get("id"), str) and isinstance(child_data := child.get("data"), dict)
    }
    ordered_ids = dict.fromkeys(
        [
            *(child_id for item in _objects(current) if isinstance(child_id := item.get("nodeId"), str)),
            *child_types,
        ]
    )
    projected: list[LoroValue] = [
        {"nodeId": child_id, "nodeType": child_type}
        for child_id in ordered_ids
        if (child_type := child_types.get(child_id))
    ]
    return node if current == projected else {**node, "data": {**data, "_children": projected}}


def project_valid_graph(raw_nodes: Sequence[GraphItem], raw_edges: Sequence[GraphItem]) -> ProjectedGraph:
    """Keep only nodes reachable from roots and edges between them, without editing either input."""
    children_by_parent: dict[str, list[GraphItem]] = defaultdict(list)
    reachable: deque[GraphItem] = deque()
    for node in raw_nodes:
        if isinstance(node.get("id"), str):
            parent_id = node.get("parentId")
            if isinstance(parent_id, str) and parent_id:
                children_by_parent[parent_id].append(node)
            else:
                reachable.append(node)

    valid_ids: set[str] = set()
    projected_nodes: list[GraphItem] = []
    while reachable:
        node = reachable.popleft()
        node_id = node["id"]
        assert isinstance(node_id, str)
        if node_id not in valid_ids:
            children = children_by_parent.get(node_id, ())
            reachable.extend(children)
            valid_ids.add(node_id)
            projected_nodes.append(_project_node(node, children))

    return {
        "nodes": projected_nodes,
        "edges": [
            edge
            for edge in raw_edges
            if isinstance(source := edge.get("source"), str)
            and isinstance(target := edge.get("target"), str)
            and source in valid_ids
            and target in valid_ids
        ],
    }


def _map_entries(values: LoroValue) -> list[GraphItem]:
    """Read a root map's JSON objects in the key order used by the frontend."""
    if not isinstance(values, dict):
        return []
    return [value for key in sorted(values) if isinstance(value := values[key], dict)]


def export_graph_from_loro_doc(doc: LoroDoc, *, viewport: Mapping[str, LoroValue] | None = None) -> ProjectedGraph:
    """Project a canvas view without changing CRDT operations; pass None to omit the viewport."""
    raw = doc.get_deep_value()
    assert isinstance(raw, dict)
    graph = project_valid_graph(_map_entries(raw.get("nodes")), _map_entries(raw.get("edges")))
    if viewport is not None:
        graph["viewport"] = dict(viewport)
    return graph


def _import_update(doc: LoroDoc, update_bytes: bytes) -> None:
    """Import an incremental packet, including pending ops. Loro raises BaseException on decode errors."""
    try:
        metadata = LoroDoc.decode_import_blob_meta(update_bytes, check_checksum=True)
        if metadata.mode != EncodedBlobMode.Updates:
            raise InvalidUpdateError("Expected a Loro incremental update")
        doc.import_(update_bytes)
    except BaseException as error:
        if type(error) is not BaseException:
            raise
        raise InvalidUpdateError("Invalid Loro update") from error


def validate_update_bytes(update_bytes: bytes, *, max_update_bytes: int) -> None:
    """Reject out-of-bounds or malformed packets; a well-formed pending update is valid."""
    if not update_bytes or len(update_bytes) > max_update_bytes:
        raise InvalidUpdateError(f"Loro update size must be between 1 and {max_update_bytes} bytes")
    _import_update(LoroDoc(), update_bytes)


class ResetSyncPayload(TypedDict):
    reset_required: Literal[True]
    snapshot: bytes
    server_version: bytes


class DeltaSyncPayload(TypedDict):
    reset_required: Literal[False]
    server_delta: bytes
    server_version: bytes


def compute_sync_payload(
    doc: LoroDoc,
    server_epoch: int,
    *,
    client_epoch: int | None = None,
    client_version_bytes: bytes | None = None,
) -> ResetSyncPayload | DeltaSyncPayload:
    """Export applied history from the current doc; absent or invalid client state needs a snapshot.

    Loro's decoder accepts trailing bytes. Check the encoded size while allowing peer entries in any order.
    """
    if client_epoch == server_epoch and client_version_bytes is not None:
        try:
            client_version = VersionVector.decode(client_version_bytes)
        except BaseException as error:
            if type(error) is not BaseException:
                raise
        else:
            if len(client_version.encode()) == len(client_version_bytes):
                delta = doc.export(ExportMode.Updates(client_version))
                return {"reset_required": False, "server_delta": delta, "server_version": doc.oplog_vv.encode()}
    snapshot = doc.export(ExportMode.Snapshot())
    return {"reset_required": True, "snapshot": snapshot, "server_version": doc.oplog_vv.encode()}


@dataclass(frozen=True, slots=True)
class CrdtState:
    """Full checkpoint and log watermark; zero sequence means a fresh epoch."""

    epoch: int
    snapshot: bytes
    pending_updates: bytes | None
    version_vector: bytes
    base_draft_hash: str
    applied_seq: int
    updated_by: str | None


@dataclass(frozen=True, slots=True)
class CrdtUpdate:
    """An accepted update in append order with its editor."""

    seq: int
    update_bytes: bytes
    user_id: str


class LockedWorkflowCrdt(Protocol):
    """Access to one admitted app's workflow draft and CRDT state while both are locked."""

    @property
    def draft_graph(self) -> Mapping[str, LoroValue]: ...

    @property
    def draft_hash(self) -> str: ...

    @property
    def draft_editor(self) -> str | None: ...

    @property
    def state(self) -> CrdtState | None: ...

    def updates(self, epoch: int) -> Sequence[CrdtUpdate]:
        """Read this app's buffered updates in ascending sequence for the supplied epoch."""
        ...

    def stage_draft_graph(self, graph: ProjectedGraph, *, editor: str) -> None:
        """Stage a changed projection on the locked draft for the current editor."""
        ...

    def save_checkpoint(self, state: CrdtState) -> CrdtState:
        """Save the state with the final staged draft's hash.

        Delete updates through the checkpoint watermark in its epoch. A zero watermark
        resets the log across all epochs. All writes stay in the caller's transaction.
        """
        ...


class WorkflowCrdtPersistence(Protocol):
    """Persistence bound to an active caller transaction and scoped by app and tenant."""

    def lock_draft_and_state(self, app_id: str, *, tenant_id: str) -> LockedWorkflowCrdt:
        """Lock the draft first, then its checkpoint; raise DraftNotFoundError without a draft."""
        ...

    def has_pending_updates(self, app_id: str, *, tenant_id: str) -> bool:
        """Probe the indexed update log without loading the checkpoint or draft."""
        ...

    def append_update(self, app_id: str, *, tenant_id: str, epoch: int, update_bytes: bytes, user_id: str) -> int:
        """Insert a validated update and return its sequence while holding a shared checkpoint lock.

        Raise EpochMismatchError on a missing or different epoch and leave the log intact.
        """
        ...


class WorkflowCrdtStore:
    """Maintain a durable Loro checkpoint and draft view for an admitted workflow app.

    Callers own commit and rollback. Append uses a shared checkpoint lock and must
    finish its transaction before callers acquire draft locks for other operations.
    """

    def __init__(self, persistence: WorkflowCrdtPersistence, *, max_update_bytes: int) -> None:
        """Bind operations to the caller's transaction with a positive packet size limit."""
        if max_update_bytes <= 0:
            raise ValueError("max_update_bytes must be positive")
        self._persistence = persistence
        self._max_update_bytes = max_update_bytes

    def append_update(
        self, app_id: str, *, tenant_id: str, epoch: int, update_bytes: bytes, user_id: str
    ) -> tuple[int, int]:
        """Validate first, append in the current epoch, and return the epoch and database sequence."""
        validate_update_bytes(update_bytes, max_update_bytes=self._max_update_bytes)
        seq = self._persistence.append_update(
            app_id, tenant_id=tenant_id, epoch=epoch, update_bytes=update_bytes, user_id=user_id
        )
        return epoch, seq

    def has_pending_updates(self, app_id: str, *, tenant_id: str) -> bool:
        """Report whether the admitted app has any uncheckpointed WAL rows."""
        return self._persistence.has_pending_updates(app_id, tenant_id=tenant_id)

    def get_or_init_state(self, app_id: str, *, tenant_id: str) -> CrdtState:
        """Return the checkpoint, creating a fresh epoch if the draft was written outside the store."""
        locked = self._persistence.lock_draft_and_state(app_id, tenant_id=tenant_id)
        return self._get_or_init_locked(locked, app_id=app_id, tenant_id=tenant_id)

    def reset_from_graph(
        self, app_id: str, graph: Mapping[str, LoroValue], *, tenant_id: str
    ) -> tuple[int, bytes, bytes]:
        """Start a new epoch from the graph already written to the locked draft in this transaction."""
        locked = self._persistence.lock_draft_and_state(app_id, tenant_id=tenant_id)
        if graph != locked.draft_graph:
            raise ValueError("CRDT reset requires the current draft graph")
        state = self._reset_locked(locked, graph)
        return state.epoch, state.snapshot, state.version_vector

    def load_current_doc(self, app_id: str, *, tenant_id: str) -> tuple[int, int, LoroDoc]:
        """Return the epoch, latest accepted sequence, and doc without projecting the WAL."""
        locked = self._persistence.lock_draft_and_state(app_id, tenant_id=tenant_id)
        state = self._get_or_init_locked(locked, app_id=app_id, tenant_id=tenant_id)
        updates = locked.updates(state.epoch)
        doc, _ = _replay_updates(state, updates, app_id=app_id, tenant_id=tenant_id)
        return state.epoch, updates[-1].seq if updates else state.applied_seq, doc

    def ensure_draft_projected(self, app_id: str, *, tenant_id: str) -> CrdtState | None:
        """Flush observed WAL rows before a draft read; return None when the log is empty."""
        if self.has_pending_updates(app_id, tenant_id=tenant_id):
            return self.flush_crdt_to_draft(app_id, tenant_id=tenant_id)
        return None

    def flush_crdt_to_draft(self, app_id: str, *, tenant_id: str) -> CrdtState:
        """Checkpoint the locked epoch, preserve its pending ops and compact its log atomically."""
        locked = self._persistence.lock_draft_and_state(app_id, tenant_id=tenant_id)
        state, _ = self.flush_locked(locked, app_id=app_id, tenant_id=tenant_id, finalize_projection=None)
        return state

    def flush_locked(
        self,
        locked: LockedWorkflowCrdt,
        *,
        app_id: str,
        tenant_id: str,
        finalize_projection: Callable[[str], None] | None,
    ) -> tuple[CrdtState, bytes | None]:
        """Project a locked draft, then checkpoint any node data written by its transaction participants.

        The caller holds both locks. The finalizer runs only on a graph change and may edit node data.
        A failure leaves rollback to the caller. The optional delta contains the finalizer's edits.
        """
        state = self._get_or_init_locked(locked, app_id=app_id, tenant_id=tenant_id)
        updates = locked.updates(state.epoch)
        if not updates:
            return state, None

        started = perf_counter()
        doc, editor = _replay_updates(state, updates, app_id=app_id, tenant_id=tenant_id)
        imported = perf_counter()
        draft_graph = locked.draft_graph
        viewport = draft_graph.get("viewport")
        graph = export_graph_from_loro_doc(doc, viewport=viewport if isinstance(viewport, dict) else None)
        context = {"app_id": app_id, "tenant_id": tenant_id, "epoch": state.epoch, "applied_seq": updates[-1].seq}
        delta = None
        if draft_graph.get("nodes") and not graph["nodes"]:
            logger.warning("workflow_crdt_empty_projection", extra=context)
        elif editor is not None and graph != draft_graph:
            locked.stage_draft_graph(graph, editor=editor)
            if finalize_projection is not None:
                finalize_projection(editor)
                if (final_graph := locked.draft_graph) != graph:
                    delta = _backfill_node_data(doc, graph, final_graph)

        checkpoint = CrdtState(
            epoch=state.epoch,
            snapshot=doc.export(ExportMode.Snapshot()),
            pending_updates=doc.export_pending_updates() or None,
            version_vector=doc.oplog_vv.encode(),
            base_draft_hash=state.base_draft_hash,
            applied_seq=updates[-1].seq,
            updated_by=editor if editor is not None else state.updated_by,
        )
        exported = perf_counter()
        saved = locked.save_checkpoint(checkpoint)
        logger.info(
            "workflow_crdt_flush",
            extra={
                **context,
                "updates": len(updates),
                "import_ms": (imported - started) * 1000,
                "export_ms": (exported - imported) * 1000,
            },
        )
        return saved, delta

    def _get_or_init_locked(self, locked: LockedWorkflowCrdt, *, app_id: str, tenant_id: str) -> CrdtState:
        """Reuse the aligned checkpoint or rebuild it from the locked draft."""
        state = locked.state
        if state is not None:
            if state.base_draft_hash == locked.draft_hash:
                return state
            logger.warning(
                "workflow_crdt_draft_changed",
                extra={"app_id": app_id, "tenant_id": tenant_id, "epoch": state.epoch},
            )
        return self._reset_locked(locked, locked.draft_graph)

    @staticmethod
    def _reset_locked(locked: LockedWorkflowCrdt, graph: Mapping[str, LoroValue]) -> CrdtState:
        """Replace the checkpoint and discard every previous update for this locked app."""
        state = locked.state
        doc = build_loro_doc_from_graph(graph)
        checkpoint = CrdtState(
            epoch=1 if state is None else state.epoch + 1,
            snapshot=doc.export(ExportMode.Snapshot()),
            pending_updates=None,
            version_vector=doc.oplog_vv.encode(),
            base_draft_hash=locked.draft_hash,
            applied_seq=0,
            updated_by=locked.draft_editor,
        )
        return locked.save_checkpoint(checkpoint)


def _replay_updates(
    state: CrdtState, updates: Sequence[CrdtUpdate], *, app_id: str, tenant_id: str
) -> tuple[LoroDoc, str | None]:
    """Restore the checkpoint and replay WAL rows, returning the last successfully imported editor."""
    doc = LoroDoc()
    doc.import_(state.snapshot)
    if state.pending_updates:
        doc.import_(state.pending_updates)

    editor = None
    for update in updates:
        try:
            _import_update(doc, update.update_bytes)
        except InvalidUpdateError:
            logger.warning(
                "workflow_crdt_update_skipped",
                extra={"app_id": app_id, "tenant_id": tenant_id, "epoch": state.epoch, "seq": update.seq},
            )
        else:
            editor = update.user_id
    return doc, editor
