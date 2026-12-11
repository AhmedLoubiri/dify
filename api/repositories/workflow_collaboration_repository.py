from __future__ import annotations

import json
from typing import NotRequired, TypedDict, override

from extensions.ext_redis import redis_client
from extensions.redis_names import serialize_redis_name

SESSION_STATE_TTL_SECONDS = 3600
SERVER_HEARTBEAT_TTL_SECONDS = 90

_REFRESH_EPOCH_LUA = """
local current = redis.call('GET', KEYS[1])
if not current or tonumber(current) == nil or tonumber(current) <= tonumber(ARGV[1]) then
    redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
end
"""


class WorkflowSessionInfo(TypedDict):
    user_id: str
    username: str
    avatar: str | None
    sid: str
    connected_at: int
    server_id: NotRequired[str]


class SidMapping(TypedDict):
    workflow_id: str
    user_id: str
    tenant_id: str
    last_auth_check_at: int
    server_id: NotRequired[str]


class WorkflowCollaborationRepository:
    def __init__(self) -> None:
        self._redis = redis_client

    @override
    def __repr__(self) -> str:
        return f"{self.__class__.__name__}(redis_client={self._redis})"

    @staticmethod
    def workflow_key(workflow_id: str) -> str:
        return f"wf_collab:online:{workflow_id}"

    @staticmethod
    def sid_key(sid: str) -> str:
        return f"wf_collab:sid:{sid}"

    @staticmethod
    def server_key(server_id: str) -> str:
        return f"wf_collab:hb:{server_id}"

    @staticmethod
    def epoch_key(workflow_id: str) -> str:
        """Key the cache by workflow app ID."""
        return f"wf_collab:epoch:{workflow_id}"

    def get_cached_epoch(self, workflow_id: str) -> int | None:
        """Return the cached epoch, with a cache miss for absent or invalid values."""
        raw = self._redis.get(self.epoch_key(workflow_id))
        try:
            return int(raw) if isinstance(raw, (str, bytes)) else None
        except ValueError:
            return None

    def refresh_cached_epoch(self, workflow_id: str, epoch: int) -> None:
        """Refresh the TTL while fencing delayed writes from earlier commits."""
        key = serialize_redis_name(self.epoch_key(workflow_id))
        self._redis.eval(_REFRESH_EPOCH_LUA, 1, key, epoch, SESSION_STATE_TTL_SECONDS)

    @staticmethod
    def _decode(value: str | bytes | None) -> str | None:
        if value is None:
            return None
        if isinstance(value, bytes):
            return value.decode("utf-8")
        return value

    def refresh_session_state(self, workflow_id: str, sid: str) -> None:
        workflow_key = self.workflow_key(workflow_id)
        sid_key = self.sid_key(sid)
        if self._redis.exists(workflow_key):
            self._redis.expire(workflow_key, SESSION_STATE_TTL_SECONDS)
        if self._redis.exists(sid_key):
            self._redis.expire(sid_key, SESSION_STATE_TTL_SECONDS)

    def set_session_info(
        self,
        workflow_id: str,
        session_info: WorkflowSessionInfo,
        *,
        tenant_id: str,
    ) -> None:
        """Register an admitted SID with its tenant and auth timestamp."""
        workflow_key = self.workflow_key(workflow_id)
        sid_mapping: SidMapping = {
            "workflow_id": workflow_id,
            "user_id": session_info["user_id"],
            "tenant_id": tenant_id,
            "last_auth_check_at": session_info["connected_at"],
        }
        if server_id := session_info.get("server_id"):
            sid_mapping["server_id"] = server_id

        self._redis.set(
            self.sid_key(session_info["sid"]),
            json.dumps(sid_mapping),
            ex=SESSION_STATE_TTL_SECONDS,
        )
        self._redis.hset(workflow_key, session_info["sid"], json.dumps(session_info))
        self.refresh_session_state(workflow_id, session_info["sid"])

    def mark_auth_checked(self, sid: str, mapping: SidMapping, *, checked_at: int) -> bool:
        """Refresh admission without recreating a SID removed during the permission check."""
        return bool(
            self._redis.set(
                self.sid_key(sid),
                json.dumps({**mapping, "last_auth_check_at": checked_at}),
                ex=SESSION_STATE_TTL_SECONDS,
                xx=True,
            )
        )

    def get_sid_mapping(self, sid: str) -> SidMapping | None:
        """Return the admission for a SID."""
        raw = self._redis.get(self.sid_key(sid))
        if not raw:
            return None
        value = self._decode(raw)
        if not value:
            return None
        try:
            return json.loads(value)
        except (TypeError, json.JSONDecodeError):
            return None

    def delete_session(self, workflow_id: str, sid: str) -> None:
        """Remove the room membership and SID mapping for the given workflow."""
        mapping = self.get_sid_mapping(sid)
        if mapping is not None and mapping["workflow_id"] == workflow_id:
            self._redis.delete(self.sid_key(sid))
        self._redis.hdel(self.workflow_key(workflow_id), sid)

    def session_exists(self, workflow_id: str, sid: str) -> bool:
        return self._redis.hexists(self.workflow_key(workflow_id), sid)

    def get_session_sids(self, workflow_id: str) -> list[str]:
        raw_sids = self._redis.hkeys(self.workflow_key(workflow_id))
        decoded_sids: list[str] = []
        for sid in raw_sids:
            decoded = self._decode(sid)
            if decoded:
                decoded_sids.append(decoded)
        return decoded_sids

    def list_sessions(self, workflow_id: str) -> list[WorkflowSessionInfo]:
        sessions_json = self._redis.hgetall(self.workflow_key(workflow_id))
        users: list[WorkflowSessionInfo] = []

        for session_info_json in sessions_json.values():
            value = self._decode(session_info_json)
            if not value:
                continue
            try:
                session_info = json.loads(value)
            except (TypeError, json.JSONDecodeError):
                continue

            if not isinstance(session_info, dict):
                continue
            if "user_id" not in session_info or "username" not in session_info or "sid" not in session_info:
                continue

            user: WorkflowSessionInfo = {
                "user_id": str(session_info["user_id"]),
                "username": str(session_info["username"]),
                "avatar": session_info.get("avatar"),
                "sid": str(session_info["sid"]),
                "connected_at": int(session_info.get("connected_at") or 0),
            }
            users.append(user)

        return users

    def get_session_info(self, workflow_id: str, sid: str) -> WorkflowSessionInfo | None:
        raw = self._redis.hget(self.workflow_key(workflow_id), sid)
        value = self._decode(raw)
        if not value:
            return None
        try:
            session_info = json.loads(value)
        except (TypeError, json.JSONDecodeError):
            return None

        if not isinstance(session_info, dict):
            return None
        if "user_id" not in session_info or "username" not in session_info or "sid" not in session_info:
            return None

        user: WorkflowSessionInfo = {
            "user_id": str(session_info["user_id"]),
            "username": str(session_info["username"]),
            "avatar": session_info.get("avatar"),
            "sid": str(session_info["sid"]),
            "connected_at": int(session_info.get("connected_at") or 0),
        }
        if isinstance(session_info.get("server_id"), str):
            user["server_id"] = session_info["server_id"]
        return user

    def refresh_server_heartbeat(self, server_id: str) -> None:
        self._redis.set(self.server_key(server_id), "1", ex=SERVER_HEARTBEAT_TTL_SECONDS)

    def server_heartbeat_exists(self, server_id: str) -> bool:
        return bool(self._redis.exists(self.server_key(server_id)))
