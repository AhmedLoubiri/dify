"""SQLAlchemy persistence for the workflow CRDT store within a caller-owned transaction."""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import replace
from datetime import datetime
from itertools import starmap
from typing import override

from sqlalchemy import delete, exists, select
from sqlalchemy.orm import Session

from libs.datetime_utils import naive_utc_now
from models.model import App, AppMode
from models.workflow import Workflow, WorkflowCrdtState, WorkflowCrdtUpdate
from services.workflow_crdt_store import (
    CrdtState,
    CrdtUpdate,
    DraftNotFoundError,
    EpochMismatchError,
    GraphItem,
    LockedWorkflowCrdt,
    ProjectedGraph,
    WorkflowCrdtPersistence,
)


class SQLAlchemyWorkflowCrdtRepository(WorkflowCrdtPersistence):
    """Scope each query to the admitted tenant and app and hold locks through commit."""

    def __init__(self, session: Session) -> None:
        """Use the supplied session for all operations; the caller owns its transaction."""
        self._session = session

    @override
    def lock_draft_and_state(self, app_id: str, *, tenant_id: str) -> _LockedWorkflowCrdt:
        """Acquire draft then checkpoint row locks; a draft also serializes first initialization."""
        draft = self._session.scalar(
            select(Workflow)
            .where(
                Workflow.app_id == app_id, Workflow.tenant_id == tenant_id, Workflow.version == Workflow.VERSION_DRAFT
            )
            .limit(1)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if draft is None:
            raise DraftNotFoundError("Workflow draft does not exist")
        state = self._session.scalar(
            select(WorkflowCrdtState)
            .where(WorkflowCrdtState.app_id == app_id, WorkflowCrdtState.tenant_id == tenant_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        return _LockedWorkflowCrdt(self._session, draft, state)

    def has_state(self, app_id: str, *, tenant_id: str) -> bool:
        """Probe for an existing collaboration epoch without loading its snapshot."""
        return (
            self._session.scalar(
                select(exists().where(WorkflowCrdtState.app_id == app_id, WorkflowCrdtState.tenant_id == tenant_id))
            )
            is True
        )

    @override
    def has_pending_updates(self, app_id: str, *, tenant_id: str) -> bool:
        """Check the app prefix of the WAL index without touching draft or checkpoint rows."""
        return (
            self._session.scalar(
                select(exists().where(WorkflowCrdtUpdate.app_id == app_id, WorkflowCrdtUpdate.tenant_id == tenant_id))
            )
            is True
        )

    def has_flush_batch(self, app_id: str, *, tenant_id: str, epoch: int, threshold: int) -> bool:
        """Check for at least threshold pending rows in one epoch using the ordered WAL index."""
        return (
            self._session.scalar(
                select(WorkflowCrdtUpdate.seq)
                .where(
                    WorkflowCrdtUpdate.app_id == app_id,
                    WorkflowCrdtUpdate.tenant_id == tenant_id,
                    WorkflowCrdtUpdate.epoch == epoch,
                )
                .order_by(WorkflowCrdtUpdate.seq)
                .offset(threshold - 1)
                .limit(1)
            )
            is not None
        )

    def stale_app_ids(self, *, before: datetime) -> list[tuple[str, str]]:
        """Return the distinct app and tenant pairs with stale WAL for a live workflow app."""
        rows = self._session.execute(
            select(WorkflowCrdtUpdate.app_id, WorkflowCrdtUpdate.tenant_id)
            .join(App, (App.id == WorkflowCrdtUpdate.app_id) & (App.tenant_id == WorkflowCrdtUpdate.tenant_id))
            .where(
                WorkflowCrdtUpdate.created_at < before,
                App.status == "normal",
                App.mode.in_((AppMode.WORKFLOW, AppMode.ADVANCED_CHAT)),
            )
            .distinct()
        )
        return [(app_id, tenant_id) for app_id, tenant_id in rows]

    def delete_app_state(self, app_id: str, *, tenant_id: str) -> None:
        """Remove the checkpoint and WAL after the app's drafts have been deleted."""
        self._session.execute(
            delete(WorkflowCrdtState).where(
                WorkflowCrdtState.app_id == app_id, WorkflowCrdtState.tenant_id == tenant_id
            )
        )
        self._session.execute(
            delete(WorkflowCrdtUpdate).where(
                WorkflowCrdtUpdate.app_id == app_id, WorkflowCrdtUpdate.tenant_id == tenant_id
            )
        )

    @override
    def append_update(self, app_id: str, *, tenant_id: str, epoch: int, update_bytes: bytes, user_id: str) -> int:
        """Share the checkpoint lock with appenders and serialize with flushes and resets."""
        current_epoch = self._session.scalar(
            select(WorkflowCrdtState.epoch)
            .where(WorkflowCrdtState.app_id == app_id, WorkflowCrdtState.tenant_id == tenant_id)
            .with_for_update(read=True)
        )
        if epoch != current_epoch:
            raise EpochMismatchError(received_epoch=epoch, current_epoch=current_epoch)
        row = WorkflowCrdtUpdate(
            app_id=app_id, tenant_id=tenant_id, epoch=epoch, update_bytes=update_bytes, user_id=user_id
        )
        self._session.add(row)
        self._session.flush()
        return row.seq


class _LockedWorkflowCrdt(LockedWorkflowCrdt):
    """The checkpoint and draft acquired in that transaction's fixed lock order."""

    def __init__(self, session: Session, draft: Workflow, state: WorkflowCrdtState | None) -> None:
        """Retain the locked rows; None means the checkpoint has not been initialized."""
        self._session = session
        self._draft = draft
        self._state = state
        self._projected_at: datetime | None = None

    @property
    def draft(self) -> Workflow:
        """Return the locked draft for transaction participants."""
        return self._draft

    @property
    @override
    def draft_graph(self) -> GraphItem:
        """Decode the draft graph visible in the transaction."""
        return dict(self._draft.graph_dict)

    @property
    @override
    def draft_hash(self) -> str:
        """Use the same hash as other draft readers and writers."""
        return self._draft.unique_hash

    @property
    @override
    def draft_editor(self) -> str | None:
        """Return the last draft editor, or None if the draft was only created."""
        return self._draft.updated_by

    @property
    @override
    def state(self) -> CrdtState | None:
        """Read a detached checkpoint value, or None when it is absent."""
        row = self._state
        if row is None:
            return None
        return CrdtState(
            epoch=row.epoch,
            snapshot=row.snapshot,
            pending_updates=row.pending_updates,
            version_vector=row.version_vector,
            base_draft_hash=row.base_draft_hash,
            applied_seq=row.applied_seq,
            updated_by=row.updated_by,
        )

    @override
    def updates(self, epoch: int) -> Sequence[CrdtUpdate]:
        """Read the locked app's epoch in ascending log order."""
        rows = self._session.execute(
            select(WorkflowCrdtUpdate.seq, WorkflowCrdtUpdate.update_bytes, WorkflowCrdtUpdate.user_id)
            .where(
                WorkflowCrdtUpdate.app_id == self._draft.app_id,
                WorkflowCrdtUpdate.tenant_id == self._draft.tenant_id,
                WorkflowCrdtUpdate.epoch == epoch,
            )
            .order_by(WorkflowCrdtUpdate.seq)
        )
        return list(starmap(CrdtUpdate, rows))

    @override
    def stage_draft_graph(self, graph: ProjectedGraph, *, editor: str) -> None:
        """Stage the graph and its editor on the locked draft before checkpointing."""
        self._projected_at = naive_utc_now()
        self._draft.graph = json.dumps(graph)
        self._draft.updated_at = self._projected_at
        self._draft.updated_by = editor

    @override
    def save_checkpoint(self, state: CrdtState) -> CrdtState:
        """Write the checkpoint and compact its matching WAL in the caller's transaction."""
        now = self._projected_at or naive_utc_now()
        saved = replace(state, base_draft_hash=self._draft.unique_hash)
        row = self._state
        if row is None:
            row = WorkflowCrdtState(
                app_id=self._draft.app_id,
                tenant_id=self._draft.tenant_id,
                snapshot=saved.snapshot,
                version_vector=saved.version_vector,
                base_draft_hash=saved.base_draft_hash,
            )
            self._session.add(row)
            self._state = row
        row.snapshot = saved.snapshot
        row.pending_updates = saved.pending_updates
        row.version_vector = saved.version_vector
        row.base_draft_hash = saved.base_draft_hash
        row.epoch = saved.epoch
        row.applied_seq = saved.applied_seq
        row.updated_by = saved.updated_by
        row.updated_at = now
        self._session.flush()

        purge = delete(WorkflowCrdtUpdate).where(
            WorkflowCrdtUpdate.app_id == self._draft.app_id,
            WorkflowCrdtUpdate.tenant_id == self._draft.tenant_id,
        )
        if saved.applied_seq:
            purge = purge.where(WorkflowCrdtUpdate.epoch == saved.epoch, WorkflowCrdtUpdate.seq <= saved.applied_seq)
        self._session.execute(purge)
        return saved
