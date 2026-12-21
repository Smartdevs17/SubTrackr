"""Public API router for shared workspaces.

Exposes shared workspace CRUD and membership operations under /v1/workspaces.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, Field

from app.shared_workspace.service import (
    SharedWorkspaceService,
    shared_workspace_service,
    WORKSPACE_ROLES,
)

router = APIRouter(prefix="/v1/workspaces", tags=["workspaces"])


class CreateWorkspaceRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    owner_id: str = Field(min_length=1)


class AddMemberRequest(BaseModel):
    user_id: str = Field(min_length=1)
    role: str = Field(default="member")


class WorkspaceResponse(BaseModel):
    id: str
    name: str
    owner_id: str
    member_count: int
    created_at: str


class MemberResponse(BaseModel):
    user_id: str
    workspace_id: str
    role: str
    joined_at: str


def _workspace_response(workspace) -> WorkspaceResponse:
    return WorkspaceResponse(
        id=workspace.id,
        name=workspace.name,
        owner_id=workspace.owner_id,
        member_count=len(workspace.members),
        created_at=workspace.created_at,
    )


@router.post("", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED)
def create_workspace(req: CreateWorkspaceRequest):
    """Create a new shared workspace."""
    workspace = shared_workspace_service.create_workspace(req.name, req.owner_id)
    return _workspace_response(workspace)


@router.get("", response_model=list[WorkspaceResponse])
def list_workspaces(user_id: str = Query(..., description="User ID to list workspaces for")):
    """List all workspaces a user is a member of."""
    workspaces = shared_workspace_service.list_user_workspaces(user_id)
    return [_workspace_response(w) for w in workspaces]


@router.get("/{workspace_id}", response_model=WorkspaceResponse)
def get_workspace(workspace_id: str):
    """Get a single workspace by ID."""
    workspace = shared_workspace_service.get_workspace(workspace_id)
    if workspace is None:
        raise HTTPException(status_code=404, detail="Workspace not found")
    return _workspace_response(workspace)


@router.post("/{workspace_id}/members", response_model=MemberResponse)
def add_member(workspace_id: str, req: AddMemberRequest):
    """Add a member to a workspace."""
    if req.role not in WORKSPACE_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid role: {req.role}")
    member = shared_workspace_service.add_member(
        workspace_id, req.user_id, req.role
    )
    return MemberResponse(
        user_id=member.user_id,
        workspace_id=member.workspace_id,
        role=member.role,
        joined_at=member.joined_at,
    )


@router.delete("/{workspace_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_member(workspace_id: str, user_id: str):
    """Remove a member from a workspace."""
    shared_workspace_service.remove_member(workspace_id, user_id)
    return None


@router.get("/{workspace_id}/members/{user_id}/role", response_model=MemberResponse)
def get_member_role(workspace_id: str, user_id: str):
    """Get a member's role in a workspace."""
    role = shared_workspace_service.get_member_role(workspace_id, user_id)
    if role is None:
        raise HTTPException(status_code=404, detail="Member not found")
    return MemberResponse(
        user_id=user_id,
        workspace_id=workspace_id,
        role=role,
        joined_at="",
    )
