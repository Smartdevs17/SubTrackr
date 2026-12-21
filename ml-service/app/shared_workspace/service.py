"""Shared workspace service for the SubTrackr ML service.

Provides shared workspace membership, role, and permission management that
is exposed under the public API. Workspaces allow multiple tenants to
collaborate on shared subscription data with role-based access control.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional
from uuid import uuid4, UUID


WORKSPACE_ROLES = ("owner", "admin", "member", "viewer")


@dataclass
class WorkspaceMember:
    user_id: str
    workspace_id: str
    role: str = "member"
    joined_at: str = field(default_factory=lambda: __import__("datetime").datetime.utcnow().isoformat())


@dataclass
class Workspace:
    id: str
    name: str
    owner_id: str
    members: dict[str, WorkspaceMember] = field(default_factory=dict)
    created_at: str = field(default_factory=lambda: __import__("datetime").datetime.utcnow().isoformat())


class SharedWorkspaceService:
    """In-memory shared workspace service with observability hooks."""

    def __init__(self) -> None:
        self._workspaces: dict[str, Workspace] = {}
        self._user_workspaces: dict[str, set[str]] = {}

    def create_workspace(self, name: str, owner_id: str) -> Workspace:
        workspace_id = str(uuid4())
        workspace = Workspace(id=workspace_id, name=name, owner_id=owner_id)
        workspace.members[owner_id] = WorkspaceMember(
            user_id=owner_id, workspace_id=workspace_id, role="owner"
        )
        self._workspaces[workspace_id] = workspace
        self._user_workspaces.setdefault(owner_id, set()).add(workspace_id)
        return workspace

    def get_workspace(self, workspace_id: str) -> Optional[Workspace]:
        return self._workspaces.get(workspace_id)

    def list_user_workspaces(self, user_id: str) -> list[Workspace]:
        ids = self._user_workspaces.get(user_id, set())
        return [self._workspaces[wid] for wid in ids if wid in self._workspaces]

    def add_member(self, workspace_id: str, user_id: str, role: str = "member", actor_id: str = "") -> WorkspaceMember:
        workspace = self._workspaces.get(workspace_id)
        if workspace is None:
            raise ValueError(f"Workspace {workspace_id} not found")
        if role not in WORKSPACE_ROLES:
            raise ValueError(f"Invalid role: {role}")
        member = WorkspaceMember(user_id=user_id, workspace_id=workspace_id, role=role)
        workspace.members[user_id] = member
        self._user_workspaces.setdefault(user_id, set()).add(workspace_id)
        return member

    def remove_member(self, workspace_id: str, user_id: str, actor_id: str = "") -> None:
        workspace = self._workspaces.get(workspace_id)
        if workspace is None:
            raise ValueError(f"Workspace {workspace_id} not found")
        if user_id == workspace.owner_id:
            raise ValueError("Cannot remove workspace owner")
        workspace.members.pop(user_id, None)
        self._user_workspaces.get(user_id, set()).discard(workspace_id)

    def get_member_role(self, workspace_id: str, user_id: str) -> Optional[str]:
        workspace = self._workspaces.get(workspace_id)
        if workspace is None:
            return None
        member = workspace.members.get(user_id)
        return member.role if member else None

    def user_has_role(self, workspace_id: str, user_id: str, allowed_roles: tuple[str, ...]) -> bool:
        role = self.get_member_role(workspace_id, user_id)
        return role is not None and role in allowed_roles

    def workspace_count(self) -> int:
        return len(self._workspaces)


# Module-level singleton for use by the router.
shared_workspace_service = SharedWorkspaceService()
