"""Recover draft projections whose websocket worker did not drain the WAL."""

import logging
from datetime import timedelta

from celery import shared_task

from configs import dify_config
from core.db.session_factory import session_factory
from libs.datetime_utils import naive_utc_now
from repositories.workflow.crdt_repository import SQLAlchemyWorkflowCrdtRepository
from services.workflow_crdt_service import flush_crdt_to_draft

logger = logging.getLogger(__name__)


@shared_task(queue="retention")
def flush_stale_workflow_crdt_updates() -> None:
    """Project active apps with WAL older than five seconds when v2 is enabled.

    Each app commits independently. Transaction failures leave that app's WAL for the next sweep.
    """
    if not dify_config.WORKFLOW_COLLABORATION_V2_ENABLED:
        return

    sessions = session_factory.get_session_maker()
    with sessions() as session:
        apps = SQLAlchemyWorkflowCrdtRepository(session).stale_app_ids(before=naive_utc_now() - timedelta(seconds=5))

    for app_id, tenant_id in apps:
        try:
            flush_crdt_to_draft(app_id, tenant_id=tenant_id, sessions=sessions)
        except Exception:
            logger.exception("Failed to recover workflow CRDT projection: app_id=%s tenant_id=%s", app_id, tenant_id)
