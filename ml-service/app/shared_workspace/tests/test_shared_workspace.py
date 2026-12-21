"""Tests for the shared workspace service."""

import pytest

from app.shared_workspace.service import (
    SharedWorkspaceService,
    Workspace,
    WorkspaceMember,
    WORKSPACE_ROLES,
)


@pytest.fixture
def service() -> SharedWorkspaceService:
    return SharedWorkspaceService()


def test_create_workspace(service: SharedWorkspaceService):
    workspace = service.create_workspace("My Workspace", "user-1")
    assert isinstance(workspace, Workspace)
    assert workspace.name == "My Workspace"
    assert workspace.owner_id == "user-1"
    assert workspace.id in service._workspaces
    assert "user-1" in workspace.members
    assert workspace.members["user-1"].role == "owner"


def test_get_workspace(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    fetched = service.get_workspace(workspace.id)
    assert fetched is not None
    assert fetched.id == workspace.id
    assert service.get_workspace("nonexistent") is None


def test_list_user_workspaces(service: SharedWorkspaceService):
    w1 = service.create_workspace("One", "user-1")
    w2 = service.create_workspace("Two", "user-1")
    service.create_workspace("Three", "user-2")

    user1_workspaces = service.list_user_workspaces("user-1")
    assert len(user1_workspaces) == 2
    ids = {w.id for w in user1_workspaces}
    assert ids == {w1.id, w2.id}

    user2_workspaces = service.list_user_workspaces("user-2")
    assert len(user2_workspaces) == 1


def test_add_member(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    member = service.add_member(workspace.id, "user-2", role="member")
    assert member.user_id == "user-2"
    assert member.role == "member"
    assert workspace.members["user-2"].role == "member"


def test_add_member_invalid_role(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    with pytest.raises(ValueError, match="Invalid role"):
        service.add_member(workspace.id, "user-2", role="invalid")


def test_remove_member(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    service.add_member(workspace.id, "user-2", role="member")
    service.remove_member(workspace.id, "user-2")
    assert "user-2" not in workspace.members


def test_remove_owner_fails(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    with pytest.raises(ValueError, match="Cannot remove workspace owner"):
        service.remove_member(workspace.id, "user-1")


def test_get_member_role(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    service.add_member(workspace.id, "user-2", role="admin")
    assert service.get_member_role(workspace.id, "user-1") == "owner"
    assert service.get_member_role(workspace.id, "user-2") == "admin"
    assert service.get_member_role(workspace.id, "user-3") is None


def test_user_has_role(service: SharedWorkspaceService):
    workspace = service.create_workspace("Test", "user-1")
    service.add_member(workspace.id, "user-2", role="member")
    assert service.user_has_role(workspace.id, "user-1", ("owner", "admin")) is True
    assert service.user_has_role(workspace.id, "user-2", ("owner", "admin")) is False
    assert service.user_has_role(workspace.id, "user-2", ("member",)) is True
    assert service.user_has_role(workspace.id, "user-3", ("member",)) is False


def test_workspace_roles_constant():
    assert "owner" in WORKSPACE_ROLES
    assert "admin" in WORKSPACE_ROLES
    assert "member" in WORKSPACE_ROLES
    assert "viewer" in WORKSPACE_ROLES


def test_workspace_count(service: SharedWorkspaceService):
    assert service.workspace_count() == 0
    service.create_workspace("One", "user-1")
    assert service.workspace_count() == 1
    service.create_workspace("Two", "user-2")
    assert service.workspace_count() == 2
