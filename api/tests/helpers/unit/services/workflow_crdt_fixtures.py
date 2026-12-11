"""Seed workflow and Loro state for collaboration v2 tests."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import uuid4

from loro import ExportMode, LoroDoc, LoroMap, ValueOrContainer
from sqlalchemy.orm import Session, sessionmaker

from models.account import Account, TenantAccountJoin, TenantAccountRole
from models.model import App, AppMode
from models.workflow import Workflow
from repositories.workflow.crdt_repository import SQLAlchemyWorkflowCrdtRepository
from services.workflow_crdt_service import build_crdt_store, initialize_draft_crdt
from services.workflow_crdt_store import CrdtState, GraphItem
from tests.helpers.unit.model_factories import make_account, make_app, make_tenant, make_workflow

if TYPE_CHECKING:
    from loro import LoroValue


@dataclass(frozen=True)
class CrdtWorkflow:
    sessions: sessionmaker[Session]
    app: App
    editor: Account
    draft_id: str
    published_id: str

    def checkpoint(self) -> CrdtState:
        """Initialize or read a committed checkpoint."""
        with self.sessions.begin() as session:
            return initialize_draft_crdt(session, app_id=self.app.id, tenant_id=self.app.tenant_id)

    def append(self, state: CrdtState, delta: bytes) -> int:
        """Commit an update as this fixture's workspace editor and return its WAL sequence."""
        with self.sessions.begin() as session:
            _, seq = build_crdt_store(SQLAlchemyWorkflowCrdtRepository(session)).append_update(
                self.app.id, tenant_id=self.app.tenant_id, epoch=state.epoch, update_bytes=delta, user_id=self.editor.id
            )
            return seq


def seed_crdt_workflow(
    sessions: sessionmaker[Session], *, graph: Mapping[str, LoroValue] | None = None, mode: AppMode = AppMode.WORKFLOW
) -> CrdtWorkflow:
    """Create a workspace editor, an admitted app, and independent draft and publication rows."""
    tenant = make_tenant(tenant_id=str(uuid4()))
    editor = make_account(account_id=str(uuid4()), tenant=tenant, role=TenantAccountRole.EDITOR)
    app = make_app(app_id=str(uuid4()), tenant_id=tenant.id, mode=mode, created_by=editor.id)
    draft = make_workflow(
        app_id=app.id,
        tenant_id=tenant.id,
        created_by=editor.id,
        graph=graph if graph is not None else workflow_graph("Draft"),
    )
    published = make_workflow(
        app_id=app.id,
        tenant_id=tenant.id,
        created_by=editor.id,
        graph=workflow_graph("Published"),
        version="published",
    )
    app.workflow_id = published.id
    with sessions.begin() as session:
        session.add_all(
            [
                tenant,
                editor,
                app,
                draft,
                published,
                TenantAccountJoin(tenant_id=tenant.id, account_id=editor.id, role=TenantAccountRole.EDITOR),
            ]
        )
    return CrdtWorkflow(sessions, app, editor, draft.id, published.id)


def canvas_node(node_id: str, data: GraphItem) -> GraphItem:
    """Build a node using the shared canvas shape."""
    return {"id": node_id, "type": "custom", "position": {"x": 0, "y": 0}, "data": data}


def workflow_graph(title: str) -> GraphItem:
    """Build a one-node workflow with a viewport."""
    return {"nodes": [canvas_node("start", {"title": title, "type": "start"})], "edges": [], "viewport": {"x": 2}}


def load_loro_doc(snapshot: bytes) -> LoroDoc:
    """Import a checkpoint with an independent peer ID."""
    doc = LoroDoc()
    doc.import_(snapshot)
    return doc


def node_edit(snapshot: bytes, node_id: str, values: Mapping[str, LoroValue]) -> bytes:
    """Export an incremental packet from an independent editor's node data changes."""
    doc = load_loro_doc(snapshot)
    version = doc.oplog_vv
    data = doc.get_by_str_path(f"nodes/{node_id}/data")
    assert isinstance(data, ValueOrContainer.Container)
    assert isinstance(data.container, LoroMap)
    for key, value in values.items():
        data.container.insert(key, value)
    return doc.export(ExportMode.Updates(version))


def stored_draft(session: Session, fixture: CrdtWorkflow) -> Workflow:
    """Require this fixture's draft in the given transaction."""
    return session.get_one(Workflow, fixture.draft_id)
