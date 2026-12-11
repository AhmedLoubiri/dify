from __future__ import annotations

import base64
import logging
import os
import socket
import time
import uuid
from collections.abc import Mapping
from operator import itemgetter
from typing import Any, override

import gevent
from pydantic import BaseModel, ConfigDict, ValidationError
from redis.exceptions import RedisError
from sqlalchemy import exists, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from configs import dify_config
from core.db.session_factory import session_factory
from core.rbac import RBACPermission, RBACResourceScope
from enums.account import TenantAccountRole
from extensions.ext_socketio import sio
from models.account import Account, AccountStatus, TenantAccountJoin
from models.model import App
from repositories.workflow.crdt_repository import SQLAlchemyWorkflowCrdtRepository
from repositories.workflow_collaboration_repository import (
    SidMapping,
    WorkflowCollaborationRepository,
    WorkflowSessionInfo,
)
from services.account_avatar_service import AccountAvatarService
from services.enterprise.rbac_service import RBACService
from services.errors.billing import BillingUpstreamError
from services.feature_service import FeatureService
from services.workflow_crdt_service import (
    WORKFLOW_COLLABORATION_APP_MODES,
    build_crdt_store,
    flush_crdt_to_draft,
    refresh_collaboration_epoch,
)
from services.workflow_crdt_store import (
    DraftNotFoundError,
    EpochMismatchError,
    InvalidUpdateError,
    compute_sync_payload,
)

logger = logging.getLogger(__name__)

SERVER_HEARTBEAT_INTERVAL_SECONDS = 30
_PROCESS_SERVER_ID: str | None = None
_PROCESS_SERVER_ID_PID: int | None = None


class WorkflowCollaborationNotEntitledError(Exception):
    """The workspace cannot use workflow collaboration."""


class WorkflowGraphUpdate(BaseModel):
    """An incremental v2 socket packet carrying binary or standard base64 Loro bytes."""

    model_config = ConfigDict(strict=True)

    epoch: int
    delta: bytes | str


def decode_collaboration_binary(value: bytes | str) -> bytes:
    """Normalize a Socket.IO binary attachment or a standard base64 string."""
    return value if isinstance(value, bytes) else base64.b64decode(value, validate=True)


def _get_process_server_id() -> str:
    global _PROCESS_SERVER_ID, _PROCESS_SERVER_ID_PID  # pylint: disable=global-statement

    pid = os.getpid()
    if _PROCESS_SERVER_ID is None or pid != _PROCESS_SERVER_ID_PID:
        _PROCESS_SERVER_ID_PID = pid
        _PROCESS_SERVER_ID = f"{socket.gethostname()}:{pid}:{uuid.uuid4().hex}"
    return _PROCESS_SERVER_ID


class WorkflowCollaborationService:
    """
    Coordinate workflow collaboration state across Socket.IO workers.

    Socket.IO rooms are process-local unless backed by a message queue, while presence and epoch caching live in Redis
    and graph history is persisted in PostgreSQL. Each websocket worker writes a small heartbeat keyed by `server_id`;
    session rows store their owner so a worker can distinguish a live remote sid from a stale sid left behind by a dead
    worker.
    """

    _heartbeat_started: bool
    _repository: WorkflowCollaborationRepository
    _server_id_override: str | None
    _socketio: Any

    def __init__(
        self, repository: WorkflowCollaborationRepository, socketio: Any, server_id: str | None = None
    ) -> None:
        self._repository = repository
        self._socketio = socketio
        self._server_id_override = server_id
        self._heartbeat_started = False
        self._local_sessions: dict[str, str] = {}
        self._flush_timers: dict[str, gevent.Greenlet] = {}

    @override
    def __repr__(self) -> str:
        return f"{self.__class__.__name__}(repository={self._repository})"

    @property
    def server_id(self) -> str:
        return self._server_id_override or _get_process_server_id()

    def _refresh_server_heartbeat(self) -> None:
        self._repository.refresh_server_heartbeat(self.server_id)

    def _server_heartbeat_loop(self) -> None:
        while True:
            try:
                self._refresh_server_heartbeat()
                self._refresh_v2_sessions()
            except Exception:
                logger.exception("Failed to refresh workflow collaboration server heartbeat")
            self._socketio.sleep(SERVER_HEARTBEAT_INTERVAL_SECONDS)

    def _ensure_server_heartbeat_started(self) -> None:
        if self._heartbeat_started:
            return

        self._heartbeat_started = True
        self._refresh_server_heartbeat()
        self._socketio.start_background_task(self._server_heartbeat_loop)

    def save_socket_identity(self, sid: str, user: Account) -> None:
        """Persist the authenticated console user on the raw socket session."""
        self._socketio.save_session(
            sid,
            {
                "user_id": user.id,
                "username": user.name,
                "avatar": user.avatar,
                "tenant_id": user.current_tenant_id,
            },
        )

    def _admit_room(self, workflow_id: str, sid: str, *, session: Session) -> tuple[str, WorkflowSessionInfo] | None:
        """Resolve authenticated identity and check app access and entitlement before joining."""
        try:
            socket_session = self._socketio.get_session(sid)
        except KeyError:
            return None
        user_id = socket_session.get("user_id")
        tenant_id = socket_session.get("tenant_id")
        if not user_id or not tenant_id:
            return None
        if not self._can_access_workflow(workflow_id, str(tenant_id), str(user_id), session=session):
            logger.warning(
                "Workflow collaboration join rejected: workflow_id=%s tenant_id=%s user_id=%s sid=%s",
                workflow_id,
                tenant_id,
                user_id,
                sid,
            )
            return None
        if not FeatureService.can_use_workflow_collaboration(str(tenant_id)):
            raise WorkflowCollaborationNotEntitledError
        return str(tenant_id), {
            "user_id": str(user_id),
            "username": str(socket_session.get("username", "Unknown")),
            "avatar": socket_session.get("avatar"),
            "sid": sid,
            "connected_at": int(time.time()),
            "server_id": self.server_id,
        }

    def join_v2_workflow_room(
        self,
        workflow_id: str,
        sid: str,
        *,
        session: Session,
        client_epoch: int | None,
        client_version: bytes | None,
    ) -> str | None:
        """Admit a v2 editor and synchronize it from the committed checkpoint and WAL.

        Subscribe before reading the document so edits arriving during the handshake are covered
        by the sync payload or room delivery. Clients can apply both using epoch and Loro causality.
        """
        admitted = self._admit_room(workflow_id, sid, session=session)
        if admitted is None or not self._is_socket_connected_locally(sid):
            return None
        if (mapping := self._repository.get_sid_mapping(sid)) is not None and mapping["workflow_id"] != workflow_id:
            return None

        tenant_id, session_info = admitted
        self._ensure_server_heartbeat_started()
        self._socketio.enter_room(sid, workflow_id)
        try:
            self._repository.set_session_info(workflow_id, session_info, tenant_id=tenant_id)
            self._local_sessions[sid] = workflow_id
            with session.begin():
                epoch, seq, doc = build_crdt_store(SQLAlchemyWorkflowCrdtRepository(session)).load_current_doc(
                    workflow_id, tenant_id=tenant_id
                )
        except DraftNotFoundError:
            self._remove_v2_session(sid, workflow_id)
            self._socketio.leave_room(sid, workflow_id)
            return None
        except Exception:
            self._remove_v2_session(sid, workflow_id)
            self._socketio.leave_room(sid, workflow_id)
            raise

        if self._repository.get_sid_mapping(sid) is None:
            return None
        payload = compute_sync_payload(doc, epoch, client_epoch=client_epoch, client_version_bytes=client_version)
        sync: dict[str, object] = {
            "resetRequired": payload["reset_required"],
            "epoch": epoch,
            "seq": seq,
            "serverVersion": payload["server_version"],
        }
        if payload["reset_required"] is True:
            sync["snapshot"] = payload["snapshot"]
        else:
            sync["serverDelta"] = payload["server_delta"]
        refresh_collaboration_epoch(workflow_id, epoch)
        self._broadcast_v2_online_users(workflow_id)
        self._socketio.emit("graph_sync", sync, room=sid)
        self._socketio.emit("status", {"protocolVersion": 2}, room=sid)
        return session_info["user_id"]

    def _can_access_workflow(self, workflow_id: str, tenant_id: str, user_id: str, *, session: Session) -> bool:
        """Check tenant, membership role, and app permission without relying on Flask's scoped session."""
        stmt = select(App.id, App.maintainer).where(
            App.id == workflow_id,
            App.tenant_id == tenant_id,
            App.status == "normal",
            App.mode.in_(WORKFLOW_COLLABORATION_APP_MODES),
            exists(
                select(TenantAccountJoin.id)
                .join(Account, Account.id == TenantAccountJoin.account_id)
                .where(
                    TenantAccountJoin.tenant_id == tenant_id,
                    TenantAccountJoin.account_id == user_id,
                    TenantAccountJoin.role.in_(
                        (TenantAccountRole.OWNER, TenantAccountRole.ADMIN, TenantAccountRole.EDITOR)
                    ),
                    Account.status == AccountStatus.ACTIVE,
                )
            ),
        )
        with session.begin():
            app = session.execute(stmt).one_or_none()
        if app is None:
            return False

        app_id, maintainer = app
        if not dify_config.RBAC_ENABLED or maintainer == user_id:
            return True
        return RBACService.CheckAccess.check(
            tenant_id,
            user_id,
            scene=RBACPermission.APP_EDIT,
            resource_type=RBACResourceScope.APP,
            resource_id=app_id,
        )

    def disconnect_session(self, sid: str) -> None:
        """Remove an admitted socket, update presence, and flush immediately when the room empties."""
        self._local_sessions.pop(sid, None)
        mapping = self._repository.get_sid_mapping(sid)
        if not mapping:
            return

        workflow_id = mapping["workflow_id"]
        tenant_id = mapping["tenant_id"]
        self._remove_v2_session(sid, workflow_id)
        if not self._broadcast_v2_online_users(workflow_id):
            self._schedule_flush(workflow_id, tenant_id, delay=0)

    def relay_collaboration_event(self, sid: str, data: Mapping[str, object]) -> tuple[dict[str, object], int]:
        """Require current room admission to relay non-graph collaboration events."""
        mapping = self._repository.get_sid_mapping(sid)
        if not mapping:
            return {"msg": "unauthorized"}, 401

        workflow_id = mapping["workflow_id"]
        user_id = mapping["user_id"]
        self.refresh_session_state(workflow_id, sid)

        event_type = data.get("type")
        event_data = data.get("data")
        timestamp = data.get("timestamp", int(time.time()))

        if not event_type:
            return {"msg": "invalid event type"}, 400

        if event_type in ("graph_view_state", "sync_request", "graph_resync_request"):
            return {"msg": "unsupported_event"}, 400

        self._socketio.emit(
            "collaboration_update",
            {"type": event_type, "userId": user_id, "data": event_data, "timestamp": timestamp},
            room=workflow_id,
            skip_sid=sid,
        )

        return {"msg": "event_broadcasted"}, 200

    def relay_graph_event(self, sid: str, data: object) -> tuple[dict[str, object], int]:
        """Validate one admitted Loro update and broadcast it only after a durable WAL commit."""
        mapping = self._repository.get_sid_mapping(sid)
        if not mapping:
            return {"msg": "unauthorized"}, 401
        return self._append_v2_update(sid, mapping, data)

    def _append_v2_update(self, sid: str, mapping: SidMapping, data: object) -> tuple[dict[str, object], int]:
        """Validate one admitted packet and publish it only after a successful WAL commit."""
        workflow_id = mapping["workflow_id"]
        tenant_id = mapping["tenant_id"]
        with session_factory.create_session() as session:
            try:
                if not self._recheck_v2_access(sid, mapping, session=session):
                    return {"msg": "access_revoked"}, 403
            except BillingUpstreamError:
                logger.exception("Failed to recheck collaboration entitlement: app_id=%s", workflow_id)
                return {"msg": "collaboration_unavailable"}, 503

            try:
                packet = WorkflowGraphUpdate.model_validate(data)
            except ValidationError:
                return {"msg": "invalid_update"}, 400
            self.refresh_session_state(workflow_id, sid)
            try:
                cached_epoch = self._repository.get_cached_epoch(workflow_id)
            except RedisError:
                cached_epoch = None
            if cached_epoch is not None and cached_epoch != packet.epoch:
                return {"msg": "epoch_mismatch", "currentEpoch": cached_epoch}, 409

            repository = SQLAlchemyWorkflowCrdtRepository(session)
            try:
                delta = decode_collaboration_binary(packet.delta)
            except ValueError:
                return {"msg": "invalid_update"}, 400
            try:
                with session.begin():
                    epoch, seq = build_crdt_store(repository).append_update(
                        workflow_id,
                        tenant_id=tenant_id,
                        epoch=packet.epoch,
                        update_bytes=delta,
                        user_id=mapping["user_id"],
                    )
            except InvalidUpdateError:
                return {"msg": "invalid_update"}, 400
            except EpochMismatchError as error:
                if error.current_epoch is not None:
                    refresh_collaboration_epoch(workflow_id, error.current_epoch)
                return {"msg": "epoch_mismatch", "currentEpoch": error.current_epoch}, 409

            try:
                self._socketio.emit(
                    "graph_update", {"epoch": epoch, "seq": seq, "delta": delta}, room=workflow_id, skip_sid=sid
                )
            except Exception:
                logger.exception("Failed to relay committed workflow update: app_id=%s seq=%s", workflow_id, seq)

            delay = dify_config.WORKFLOW_COLLABORATION_CRDT_FLUSH_DEBOUNCE_SECONDS
            try:
                if repository.has_flush_batch(
                    workflow_id,
                    tenant_id=tenant_id,
                    epoch=epoch,
                    threshold=dify_config.WORKFLOW_COLLABORATION_CRDT_FLUSH_BATCH_THRESHOLD,
                ):
                    delay = 0
            except SQLAlchemyError:
                logger.exception("Failed to check pending workflow update count: app_id=%s", workflow_id)
        self._schedule_flush(workflow_id, tenant_id, delay=delay)
        return {"ok": True, "epoch": epoch, "seq": seq}, 200

    def _recheck_v2_access(self, sid: str, mapping: SidMapping, *, session: Session) -> bool:
        """Reuse a recent admission or recheck it and close any socket whose access has been revoked."""
        now = int(time.time())
        if now - mapping["last_auth_check_at"] < dify_config.WORKFLOW_COLLABORATION_AUTH_RECHECK_SECONDS:
            return True
        workflow_id = mapping["workflow_id"]
        tenant_id = mapping["tenant_id"]
        if self._can_access_workflow(workflow_id, tenant_id, mapping["user_id"], session=session) and (
            FeatureService.can_use_workflow_collaboration(tenant_id)
        ):
            return self._repository.mark_auth_checked(sid, mapping, checked_at=now)
        self._close_v2_session(sid, workflow_id, "access_revoked")
        if not self._broadcast_v2_online_users(workflow_id):
            self._schedule_flush(workflow_id, tenant_id, delay=0)
        return False

    def _refresh_v2_sessions(self) -> None:
        """Keep local idle editors admitted while their worker and permissions are current."""
        with self._socketio.app.app_context():
            for sid, app_id in tuple(self._local_sessions.items()):
                mapping = self._repository.get_sid_mapping(sid)
                if mapping is None:
                    self._local_sessions.pop(sid, None)
                else:
                    self._repository.refresh_session_state(app_id, sid)
                    with session_factory.create_session() as session:
                        self._recheck_v2_access(sid, mapping, session=session)

    def _remove_v2_session(self, sid: str, workflow_id: str) -> None:
        """Fence the SID from new graph edits and remove its local heartbeat registration."""
        self._repository.delete_session(workflow_id, sid)
        self._local_sessions.pop(sid, None)

    def _broadcast_v2_online_users(self, workflow_id: str) -> list[WorkflowSessionInfo]:
        """Prune stale sessions and broadcast the current room presence."""
        users = self._prune_inactive_sessions(workflow_id)
        users.sort(key=itemgetter("connected_at"))
        self._socketio.emit("online_users", {"workflow_id": workflow_id, "users": users}, room=workflow_id)
        return users

    def _schedule_flush(self, workflow_id: str, tenant_id: str, *, delay: float) -> None:
        """Coalesce pending flushes for an admitted app. A zero delay starts on the next gevent turn."""
        if (pending := self._flush_timers.pop(workflow_id, None)) is not None:
            pending.kill(block=False)
        self._flush_timers[workflow_id] = gevent.spawn_later(delay, self._flush_room, workflow_id, tenant_id)

    def _flush_room(self, workflow_id: str, tenant_id: str) -> None:
        """Project the admitted room's WAL in a background transaction with Flask event handlers available."""
        self._flush_timers.pop(workflow_id, None)
        try:
            with self._socketio.app.app_context():
                flush_crdt_to_draft(workflow_id, tenant_id=tenant_id, sessions=session_factory.get_session_maker())
        except Exception:
            logger.exception(
                "Failed to flush workflow collaboration edits: app_id=%s tenant_id=%s", workflow_id, tenant_id
            )

    def _close_v2_session(self, sid: str, workflow_id: str, event: str) -> None:
        """Remove an admitted SID and ask its Socket.IO worker to close the connection."""
        self._remove_v2_session(sid, workflow_id)
        try:
            self._socketio.leave_room(sid, workflow_id)
            self._socketio.emit(event, {"workflow_id": workflow_id}, room=sid)
        finally:
            self._socketio.disconnect(sid)

    def notify_app_deleted(self, app_id: str) -> None:
        """Close all sockets for a committed app deletion."""
        for sid in self._repository.get_session_sids(app_id):
            self._close_v2_session(sid, app_id, "app_deleted")

    def notify_access_revoked(self, app_id: str, user_id: str) -> None:
        """Close the named editor's sockets after an app permission revocation."""
        tenant_id = None
        for user in self._repository.list_sessions(app_id):
            if user["user_id"] == user_id and (mapping := self._repository.get_sid_mapping(user["sid"])) is not None:
                tenant_id = mapping["tenant_id"]
                self._close_v2_session(user["sid"], app_id, "access_revoked")
        if tenant_id is not None and not self._broadcast_v2_online_users(app_id):
            self._schedule_flush(app_id, tenant_id, delay=0)

    def _prune_inactive_sessions(self, workflow_id: str) -> list[WorkflowSessionInfo]:
        """Remove inactive sessions from storage and return active sessions only."""
        sessions = self._repository.list_sessions(workflow_id)
        if not sessions:
            return []

        active_sessions: list[WorkflowSessionInfo] = []
        stale_sids: list[str] = []
        for session in sessions:
            sid = session["sid"]
            if self.is_session_active(workflow_id, sid):
                active_sessions.append(session)
            else:
                stale_sids.append(sid)

        for sid in stale_sids:
            self._repository.delete_session(workflow_id, sid)

        return active_sessions

    def get_online_user_avatars(self, sid: str, *, avatar_service: AccountAvatarService) -> dict[str, str]:
        """Resolve current profiles for active room sessions; an unjoined socket receives no URLs.

        The room and account IDs come from server-managed sessions; profile avatars are read in one batch.
        Missing or unowned uploads are omitted so clients can show initials. Redis avatar snapshots are ignored.
        """
        mapping = self._repository.get_sid_mapping(sid)
        if not mapping:
            return {}
        workflow_id = mapping["workflow_id"]
        if not self.is_session_active(workflow_id, sid):
            return {}

        active_users = [
            user
            for user in self._repository.list_sessions(workflow_id)
            if self.is_session_active(workflow_id, user["sid"])
        ]
        urls_by_account = avatar_service.resolve_current_for_accounts(
            account_ids=tuple(dict.fromkeys(user["user_id"] for user in active_users))
        )
        return {user["sid"]: url for user in active_users if (url := urls_by_account.get(user["user_id"])) is not None}

    def refresh_session_state(self, workflow_id: str, sid: str) -> None:
        self._refresh_server_heartbeat()
        self._repository.refresh_session_state(workflow_id, sid)

    def is_session_active(self, workflow_id: str, sid: str) -> bool:
        """Check that the SID still owns its workflow membership and its worker is live."""
        if not sid:
            return False

        mapping = self._repository.get_sid_mapping(sid)
        if not mapping or mapping["workflow_id"] != workflow_id:
            return False

        if not self._repository.session_exists(workflow_id, sid):
            return False

        server_id = mapping.get("server_id")
        if not server_id:
            return self._is_socket_connected_locally(sid)

        if server_id == self.server_id:
            return self._is_socket_connected_locally(sid)

        return self._repository.server_heartbeat_exists(server_id)

    def _is_socket_connected_locally(self, sid: str) -> bool:
        try:
            return bool(self._socketio.manager.is_connected(sid, "/"))
        except AttributeError:
            return False


def notify_workflow_app_deleted(app_id: str) -> None:
    """Notify editors after a workflow app deletion has committed."""
    try:
        WorkflowCollaborationService(WorkflowCollaborationRepository(), sio).notify_app_deleted(app_id)
    except Exception:
        logger.exception("Failed to close deleted workflow collaboration room: app_id=%s", app_id)
