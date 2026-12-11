import json
from unittest.mock import Mock

import pytest

from repositories import workflow_collaboration_repository as repo_module
from repositories.workflow_collaboration_repository import WorkflowCollaborationRepository


class TestWorkflowCollaborationRepository:
    @pytest.fixture
    def mock_redis(self, monkeypatch: pytest.MonkeyPatch) -> Mock:
        mock_redis = Mock()
        monkeypatch.setattr(repo_module, "redis_client", mock_redis)
        return mock_redis

    def test_get_sid_mapping_returns_mapping(self, mock_redis: Mock) -> None:
        mock_redis.get.return_value = (
            b'{"workflow_id":"wf-1","user_id":"u-1","tenant_id":"t-1","last_auth_check_at":1,"server_id":"server-1"}'
        )
        repository = WorkflowCollaborationRepository()

        result = repository.get_sid_mapping("sid-1")

        assert result == {
            "workflow_id": "wf-1",
            "user_id": "u-1",
            "tenant_id": "t-1",
            "last_auth_check_at": 1,
            "server_id": "server-1",
        }
        mock_redis.get.assert_called_once_with("wf_collab:sid:sid-1")

    def test_list_sessions_filters_invalid_entries(self, mock_redis: Mock) -> None:
        mock_redis.hgetall.return_value = {
            b"sid-1": b'{"user_id":"u-1","username":"Jane","sid":"sid-1","connected_at":2}',
            b"sid-2": b'{"username":"Missing","sid":"sid-2"}',
            b"sid-3": b"not-json",
        }
        repository = WorkflowCollaborationRepository()

        result = repository.list_sessions("wf-1")

        assert result == [
            {
                "user_id": "u-1",
                "username": "Jane",
                "avatar": None,
                "sid": "sid-1",
                "connected_at": 2,
            }
        ]

    def test_get_session_info_returns_session_with_server_id(self, mock_redis: Mock) -> None:
        mock_redis.hget.return_value = (
            b'{"user_id":"u-1","username":"Jane","sid":"sid-1","connected_at":2,"server_id":"server-1"}'
        )
        repository = WorkflowCollaborationRepository()

        result = repository.get_session_info("wf-1", "sid-1")

        assert result == {
            "user_id": "u-1",
            "username": "Jane",
            "avatar": None,
            "sid": "sid-1",
            "connected_at": 2,
            "server_id": "server-1",
        }
        mock_redis.hget.assert_called_once_with("wf_collab:online:wf-1", "sid-1")

    def test_get_session_info_returns_none_on_missing_or_bad_json(self, mock_redis: Mock) -> None:
        repository = WorkflowCollaborationRepository()

        mock_redis.hget.return_value = None
        assert repository.get_session_info("wf-1", "sid-1") is None

        mock_redis.hget.return_value = b"not-json"
        assert repository.get_session_info("wf-1", "sid-1") is None

        mock_redis.hget.return_value = b'{"username":"missing-required-keys"}'
        assert repository.get_session_info("wf-1", "sid-1") is None

    def test_set_session_info_persists_payload(self, mock_redis: Mock) -> None:
        mock_redis.exists.return_value = True
        repository = WorkflowCollaborationRepository()
        payload = {
            "user_id": "u-1",
            "username": "Jane",
            "avatar": None,
            "sid": "sid-1",
            "connected_at": 1,
            "server_id": "server-1",
        }

        repository.set_session_info("wf-1", payload, tenant_id="t-1")

        workflow_key, sid, session_json = mock_redis.hset.call_args.args
        assert workflow_key == "wf_collab:online:wf-1"
        assert sid == "sid-1"
        assert json.loads(session_json)["user_id"] == "u-1"
        sid_key, sid_mapping_json = mock_redis.set.call_args.args
        assert sid_key == "wf_collab:sid:sid-1"
        assert json.loads(sid_mapping_json) == {
            "workflow_id": "wf-1",
            "user_id": "u-1",
            "tenant_id": "t-1",
            "last_auth_check_at": 1,
            "server_id": "server-1",
        }

    def test_delete_session_removes_room_and_sid_mapping(self, mock_redis: Mock) -> None:
        mock_redis.get.return_value = b'{"workflow_id":"wf-1","user_id":"u-1","tenant_id":"t-1","last_auth_check_at":1}'
        repository = WorkflowCollaborationRepository()

        repository.delete_session("wf-1", "sid-1")

        mock_redis.delete.assert_called_once_with("wf_collab:sid:sid-1")
        mock_redis.hdel.assert_called_once_with("wf_collab:online:wf-1", "sid-1")

    def test_refresh_session_state_expires_keys(self, mock_redis: Mock) -> None:
        mock_redis.exists.return_value = True
        repository = WorkflowCollaborationRepository()

        repository.refresh_session_state("wf-1", "sid-1")

        assert mock_redis.expire.call_count == 2

    def test_cached_epoch_read_and_monotonic_refresh(self, mock_redis: Mock, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(repo_module, "serialize_redis_name", lambda key: f"dify-prefix:{key}")
        repository = WorkflowCollaborationRepository()

        mock_redis.get.return_value = b"4"
        assert repository.get_cached_epoch("wf-1") == 4
        mock_redis.get.return_value = b"not-an-int"
        assert repository.get_cached_epoch("wf-1") is None

        repository.refresh_cached_epoch("wf-1", 5)
        script, key_count, key, epoch, ttl = mock_redis.eval.call_args.args
        assert script == repo_module._REFRESH_EPOCH_LUA
        assert (key_count, key, epoch, ttl) == (1, "dify-prefix:wf_collab:epoch:wf-1", 5, 3600)

    def test_get_session_sids_decodes(self, mock_redis: Mock) -> None:
        mock_redis.hkeys.return_value = [b"sid-1", "sid-2"]
        repository = WorkflowCollaborationRepository()

        assert repository.get_session_sids("wf-1") == ["sid-1", "sid-2"]

    def test_refresh_server_heartbeat_sets_ttl(self, mock_redis: Mock) -> None:
        repository = WorkflowCollaborationRepository()

        repository.refresh_server_heartbeat("server-1")

        mock_redis.set.assert_called_once()
        key, value = mock_redis.set.call_args.args
        assert key == "wf_collab:hb:server-1"
        assert value == "1"
        assert mock_redis.set.call_args.kwargs["ex"] > 0

    def test_server_heartbeat_exists(self, mock_redis: Mock) -> None:
        mock_redis.exists.return_value = 1
        repository = WorkflowCollaborationRepository()

        assert repository.server_heartbeat_exists("server-1") is True
        mock_redis.exists.assert_called_once_with("wf_collab:hb:server-1")
