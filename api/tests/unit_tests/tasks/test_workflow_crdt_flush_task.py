"""Check the Celery fallback against real, timestamped CRDT WAL rows."""

from collections.abc import Callable
from datetime import timedelta

import pytest
from sqlalchemy.orm import Session, sessionmaker

from events.app_event import app_draft_workflow_was_synced
from extensions.ext_socketio import sio
from libs.datetime_utils import naive_utc_now
from models.workflow import WorkflowCrdtUpdate
from tasks.workflow_crdt_flush_task import flush_stale_workflow_crdt_updates
from tests.helpers.unit.services.workflow_crdt_fixtures import node_edit, seed_crdt_workflow, stored_draft


def test_periodic_recovery_flushes_only_stale_apps_when_enabled(
    sqlite_session_factory: sessionmaker[Session],
    config_overrides: Callable[..., None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale edit is projected and compacted once. Other apps wait for their debounce window."""
    monkeypatch.setattr(sio, "emit", lambda *_args, **_kwargs: None)
    old = seed_crdt_workflow(sqlite_session_factory)
    recent = seed_crdt_workflow(sqlite_session_factory)
    old_state = old.checkpoint()
    recent_state = recent.checkpoint()
    old_seq = old.append(old_state, node_edit(old_state.snapshot, "start", {"title": "Recovered"}))
    recent_seq = recent.append(recent_state, node_edit(recent_state.snapshot, "start", {"title": "Still pending"}))
    with sqlite_session_factory.begin() as session:
        session.get_one(WorkflowCrdtUpdate, old_seq).created_at = naive_utc_now() - timedelta(seconds=10)

    with app_draft_workflow_was_synced.muted():
        config_overrides(WORKFLOW_COLLABORATION_V2_ENABLED=False)
        flush_stale_workflow_crdt_updates.run()
        with sqlite_session_factory() as session:
            assert session.get(WorkflowCrdtUpdate, old_seq) is not None

        config_overrides(WORKFLOW_COLLABORATION_V2_ENABLED=True)
        flush_stale_workflow_crdt_updates.run()
        flush_stale_workflow_crdt_updates.run()
    with sqlite_session_factory() as session:
        assert session.get(WorkflowCrdtUpdate, old_seq) is None
        assert stored_draft(session, old).graph_dict["nodes"][0]["data"]["title"] == "Recovered"
        assert session.get(WorkflowCrdtUpdate, recent_seq) is not None
        assert stored_draft(session, recent).graph_dict["nodes"][0]["data"]["title"] == "Draft"
