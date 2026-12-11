import logging
from collections.abc import Callable
from typing import cast

from flask import Request as FlaskRequest
from pydantic import BaseModel, Field, ValidationError

from core.db.session_factory import session_factory
from extensions.ext_application_services import application_services
from extensions.ext_socketio import sio
from extensions.otel.workflow_collaboration import observe_workflow_event
from libs.passport import PassportService
from libs.token import extract_access_token
from repositories.workflow_collaboration_repository import WorkflowCollaborationRepository
from services.errors.billing import BillingUpstreamError
from services.workflow_collaboration_service import (
    WorkflowCollaborationNotEntitledError,
    WorkflowCollaborationService,
    decode_collaboration_binary,
)

repository = WorkflowCollaborationRepository()
collaboration_service = WorkflowCollaborationService(repository, sio)


class WorkflowV2JoinPayload(BaseModel):
    """An optional epoch and Loro version vector from a v2 editor's local document."""

    epoch: int | None = None
    client_version: bytes | str | None = Field(default=None, alias="clientVersion")


def _sio_on(event: str) -> Callable[[Callable[..., object]], Callable[..., object]]:
    return cast(Callable[[Callable[..., object]], Callable[..., object]], sio.on(event))


@_sio_on("connect")
@observe_workflow_event("connect", sio)
def socket_connect(sid, environ, auth=None):
    """
    Authenticate a connect with optional Socket.IO auth data; preserve token-based admission.
    """
    try:
        request_environ = FlaskRequest(environ)
        token = extract_access_token(request_environ)
    except Exception:
        logging.exception("Failed to extract token")
        token = None

    if not token:
        logging.warning("Socket connect rejected: missing token (sid=%s)", sid)
        return False

    try:
        decoded = PassportService().verify(token)
        user_id = decoded.get("user_id")
        if not user_id:
            logging.warning("Socket connect rejected: missing user_id (sid=%s)", sid)
            return False

        with sio.app.app_context():
            user = application_services().accounts.identity.load_user(user_id)
            if not user:
                logging.warning("Socket connect rejected: user not found (user_id=%s, sid=%s)", user_id, sid)
                return False
            if not user.has_edit_permission:
                logging.warning("Socket connect rejected: no edit permission (user_id=%s, sid=%s)", user_id, sid)
                return False

            collaboration_service.save_socket_identity(sid, user)
            return True

    except Exception:
        logging.exception("Socket authentication failed")
        return False


@_sio_on("user_connect")
@observe_workflow_event("user_connect", sio)
def handle_user_connect(sid: str, data: object) -> dict[str, object] | tuple[dict[str, str], int]:
    """Validate protocol version 2 and optional cursor before admitting an authenticated socket to a room."""
    if not isinstance(data, dict) or not isinstance(workflow_id := data.get("workflow_id"), str) or not workflow_id:
        return {"msg": "workflow_id is required"}, 400
    if type(data.get("protocol_version")) is not int or data["protocol_version"] != 2:
        return {"msg": "client_upgrade_required"}, 426
    return _join_v2_room(sid, workflow_id, data)


def _join_v2_room(sid: str, workflow_id: str, data: object) -> dict[str, object] | tuple[dict[str, str], int]:
    """Admit a v2 socket and send a checkpoint or delta based on its validated cursor."""
    try:
        payload = WorkflowV2JoinPayload.model_validate(data, strict=True)
    except ValidationError:
        return {"msg": "invalid client cursor"}, 400
    try:
        version = decode_collaboration_binary(payload.client_version) if payload.client_version is not None else None
    except ValueError:
        version = None
    try:
        with sio.app.app_context(), session_factory.create_session() as session:
            user_id = collaboration_service.join_v2_workflow_room(
                workflow_id, sid, session=session, client_epoch=payload.epoch, client_version=version
            )
    except BillingUpstreamError:
        logging.exception("Failed to check collaboration entitlement (workflow_id=%s)", workflow_id)
        return {"msg": "collaboration_unavailable"}, 503
    except WorkflowCollaborationNotEntitledError:
        return {"msg": "not_entitled"}, 403
    if user_id is None:
        return {"msg": "unauthorized"}, 401
    return {"msg": "connected", "user_id": user_id, "sid": sid}


@_sio_on("get_online_user_avatars")
def handle_get_online_user_avatars(sid: str, _data: object = None) -> dict[str, str]:
    """Return avatar URLs to the requesting socket using its server-side room membership."""
    with sio.app.app_context():
        return collaboration_service.get_online_user_avatars(sid, avatar_service=application_services().accounts.avatar)


@observe_workflow_event("disconnect", sio)
def _handle_disconnect(sid):
    """Remove the session from online users and observe the result."""
    collaboration_service.disconnect_session(sid)


@_sio_on("disconnect")
def handle_disconnect(sid):
    """Let Socket.IO discard its reason before starting observable cleanup.

    A cleanup TypeError must propagate without Socket.IO retrying the cleanup.
    """
    _handle_disconnect(sid)


@_sio_on("collaboration_event")
@observe_workflow_event("collaboration_event", sio)
def handle_collaboration_event(sid, data):
    """
    Handle general collaboration events, including:
    1. mouse_move
    2. vars_and_features_update
    3. workflow_update
    4. comments_update
    5. node_panel_presence
    """
    return collaboration_service.relay_collaboration_event(sid, data)


@_sio_on("graph_event")
@observe_workflow_event("graph_event", sio)
def handle_graph_event(sid, data):
    """Validate and persist a Loro graph update with application services available for rechecks."""
    with sio.app.app_context():
        return collaboration_service.relay_graph_event(sid, data)
