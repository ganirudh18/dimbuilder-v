# Plan: Dimension Pending Highlights, Batch Approvals & Config Load Fix

## Overview
This plan implements three key enhancements:
1. **Fix Public Configuration Load Error**: Allow unauthenticated `GET /api/config` requests so the client can retrieve branding and configuration without raising the "Authentication required (NO_TOKEN)" banner.
2. **Dimension Pending Highlights for Admin**: Add pending proposal count aggregation by dimension, and highlight dimensions with pending changes in orange (`has-pending` styling + orange badge/dot) in the sidebar dimension hierarchy tree so Admins immediately spot dimensions needing review.
3. **"Accept All" & "Reject All" Batch Actions**: Add batch approval and rejection endpoints and UI buttons in `MemberApprovalsPanel.tsx` allowing Admins to accept all or reject all pending proposals for a dimension with one click.

---

## Tasks

### 1. Fix Configuration Authentication Interception
- In `src/server/middleware/authenticate.ts`, permit public `GET /api/config` requests (with optional token verification if a Bearer token is provided).
- Ensure `PUT /api/config` remains strictly protected by `requireRole("admin")`.
- In `src/client/config/useAppConfig.ts`, ensure config loads without auth error and clears any transient error state.

### 2. Backend Pending Counts & Batch Approval Endpoints
- In `src/server/db/repositories.ts`, add `countPendingByDimension(projectId: string)` to aggregate `in_progress` workflow instances grouped by `change_sets.dimension_id`.
- In `src/server/routes/workflows.ts`, add:
  - `GET /api/workflows/pending-counts?projectId=...` returning `{ counts: Record<string, number> }`.
  - `POST /api/workflows/dimensions/:dimensionId/approve-all` (Admin only) to approve all pending proposals in the dimension.
  - `POST /api/workflows/dimensions/:dimensionId/reject-all` (Admin only) to reject all pending proposals in the dimension.

### 3. Client API Methods & Store Integration
- In `src/client/api/workflows.ts` (and `src/client/api/client.ts`), add:
  - `fetchPendingCountsByDimension(projectId: string): Promise<Record<string, number>>`
  - `approveAllDimensionWorkflows(projectId: string, dimensionId: string): Promise<{ ok: boolean; approvedCount: number }>`
  - `rejectAllDimensionWorkflows(projectId: string, dimensionId: string, comment?: string): Promise<{ ok: boolean; rejectedCount: number }>`
- In `src/client/components/AppShell.tsx`, track `pendingCountsByDimension` state and refresh it on project load, approval actions, and workflow updates.

### 4. Orange Dimension Navigation Highlights
- In `src/client/components/DimensionTreeNav.tsx`:
  - Accept `pendingCounts?: Record<string, number>` and pass down to `TreeNodeItem`.
  - If `pendingCounts[node.id] > 0`, apply `.has-pending` class and render `<span className="nav-pending-badge">{pendingCount}</span>`.
  - On category groups, show total pending count for that dimension type if > 0.
- In `src/client/styles.css`, add CSS for `.tree-node-item.has-pending`, `.nav-pending-badge`, and orange accent highlights.

### 5. "Accept All" and "Reject All" in MemberApprovalsPanel
- In `src/client/components/MemberApprovalsPanel.tsx`:
  - When `isAdmin && pending.length > 0`, display a top batch action bar with:
    - **"Accept All ({pending.length})"** button with green/primary accent.
    - **"Reject All ({pending.length})"** button with danger accent (with rejection reason input/confirmation).
  - Calling "Accept All" approves all pending changes for that dimension and reloads the dimension grid/tree.
  - Calling "Reject All" rejects all pending changes, rolls back staged creations, restores moves, and updates state.
  - Update `onRelationshipChanged` / `onRefresh` callbacks so the dimension and sidebar immediately reflect the cleared pending status.

### 6. End-to-End Verification
- Verify `GET /api/config` returns 200 without token and the top banner no longer shows the authentication error.
- Verify creating a member/relationship or moving hierarchy as Developer adds orange highlight to the dimension in sidebar.
- Verify clicking "Accept All" as Admin approves all pending changes and returns dimension styling to normal.
- Verify clicking "Reject All" as Admin reverts all pending changes cleanly.
- Verify full test suite and TypeScript compilation pass with 0 errors.
