
# Plan: RBAC + Approval Workflow for Member/Relationship Changes

## Context (from codebase research)

**Roles** (`src/shared/authTypes.ts`): 4 fixed roles already exist — `admin`, `author`, `reviewer`, `viewer` — with a full `Permission` union and `ROLE_PERMISSIONS` map. Per your answer, we keep these as-is. `author` will be **displayed** as "Developer" in the UI only (no DB/JWT rename, to avoid touching the existing `requireRole("author", "admin")` guards on `/api/sync-jobs`, `/api/sync-runs`).

**Auth plumbing already built and reusable:**
- `src/server/routes/users.ts` (mounted `/api/users`, `requireRole("admin")`) — full CRUD already implemented: list/create/update(role, isActive)/soft-delete. No client UI consumes it yet.
- `src/client/auth/AuthProvider.tsx` / `useAuth()` — client already has `user.role` and `authEnabled`, just unused for any gating today.
- [src/client/components/AppShell.tsx](src/client/components/AppShell.tsx) — zero role-based gating anywhere; every nav tab (including "Admin") renders for any logged-in user.

**Approval engine already built, currently orphaned:**
- Tables: `change_sets` / `change_set_items` / `change_set_approvals`, and a separate, more suitable `workflow_definitions` / `workflow_instances` / `workflow_step_actions` / `workflow_notifications` set.
- [src/server/workflow/workflowEngine.ts](src/server/workflow/workflowEngine.ts) — real logic: role-hierarchy per step, self-approval blocked, multi-approver counting, auto-advance, and on final approval it already flips the linked `change_sets.status` to `"approved"`. This is the hook point for task 3.
- A default `standard-review` workflow definition (step requires `reviewer`) is auto-seeded on every DB bootstrap (`src/server/db/database.ts` for SQLite, `src/server/db/bootstrapPostgresSchema.ts` for Postgres) — we add a second definition here rather than repurposing that one, since your flow needs `requiredRole: admin`, not `reviewer`.
- **Gap**: `workflow_instances.change_set_id` is a mandatory FK, and nothing today creates a change set/instance from a single edit — `change_sets` are built for whole-project diffs against a stored baseline. We bridge this by creating a minimal "synthetic" change set (one item) per structural edit, tagged with a new `is_edit_proposal` flag, rather than reusing the diff/baseline machinery.
- **Gap**: approving a change set/workflow today only flips a status column — it never actually writes to `dimension_members`/`dimension_relationships`. We add that missing "apply on approval" step (task 2-3).

**Mutation surface** ([src/client/components/EditableGrid.tsx](src/client/components/EditableGrid.tsx)): every member/relationship create/update/delete in the whole app funnels through exactly 4 functions here (`saveCell`, `addRow`, `duplicateRow`, `deleteSelected`), calling 8 API functions in `src/client/api/client.ts`. Per your answer, only the **create/delete** paths (`addRow`, `duplicateRow`, `deleteSelected`) need gating; `saveCell` (property edits) stays direct for everyone.

**Dimension-scoped tab**: [src/client/components/DimensionWorkspace.tsx](src/client/components/DimensionWorkspace.tsx) already renders a "Workflows" tab per-dimension (sibling of Members/Relationships), currently passing only `projectId` to the existing `WorkflowPanel`, which has no reachable "submit" button in the shipped UI. We replace this tab's content with a new, purpose-built panel.

## Implementation steps

1. **Migration** (`src/server/db/migrations.ts`, add to both the async `migrations` array AND the `syncMigrationAppliers` record — both are required per this codebase's dual migration system):
   - `ALTER TABLE change_sets ADD COLUMN dimension_id TEXT REFERENCES dimensions(id) ON DELETE CASCADE`
   - `ALTER TABLE change_sets ADD COLUMN is_edit_proposal INTEGER NOT NULL DEFAULT 0`
   - Mirror in `src/server/db/schema.ts` base `CREATE TABLE change_sets` for fresh databases.

2. **Seed a new workflow definition** in `src/server/db/database.ts` (`seedDefaultWorkflow`) and `src/server/db/bootstrapPostgresSchema.ts` (`seedDefaultWorkflowAsync`), following the exact existing idempotent pattern:
   ```
   id: "admin-approval", name: "Admin Approval"
   steps: [{ name: "Admin Approval", requiredRole: "admin", minApprovals: 1 }]
   dimension_types: "*"
   ```

3. **New `src/server/helpers/editProposals.ts`**:
   - `createEditProposal(repos, { projectId, dimensionId, entityType, operation, payload, submittedBy })` → creates a `change_sets` row (`is_edit_proposal=1`, `dimension_id` set, `status: 'draft'`), one `change_set_items` row (`details_json` = `{ operation, payload }`), then a `workflow_instances` row via the existing `repos.workflows.instances.create` against the `"admin-approval"` definition. Returns the instance + change set id.
   - `applyApprovedEditProposal(repos, changeSetId)` → reads the one `change_set_items.details_json`, and calls the same repo methods `dimensions.ts` already uses (`repos.members.create`, `deleteMembersWithRelationships`, `repos.relationships.create`, `repos.relationships.delete`) to actually perform the write, then records an audit entry.

4. **Hook into `workflowEngine.ts`**: at the exact point it currently sets `change_sets.status = "approved"` on final step approval, add: if that change set's `is_edit_proposal` is true, call `applyApprovedEditProposal()` right after. Rejection path needs no new code (nothing was ever written to live tables).

5. **Branch `src/server/routes/dimensions.ts`** — only the 4 structural handlers (member create, member delete + bulk-delete, relationship create, relationship delete + bulk-delete):
   ```
   if (req.user?.role !== "admin") {
     const instance = await createEditProposal(repos, {...});
     return res.status(202).json({ status: "pending_approval", workflowInstanceId: instance.id, changeSetId: instance.changeSetId });
   }
   // existing direct-apply code, unchanged, for admin
   ```
   PATCH/update handlers (`saveCell`'s backing routes) are left untouched.

6. **Dimension-filtered workflow query**: extend `repos.workflows.instances.listByProject` (or add a sibling method) to accept an optional `dimensionId` and join `change_sets.dimension_id`; expose it as a query param on the existing `GET /api/workflows/instances` (or equivalent) route.

7. **New `src/client/components/MemberApprovalsPanel.tsx`**, replacing the `WorkflowPanel` usage in `DimensionWorkspace.tsx`'s `"Workflows"` tab branch (passing `dimensionId` now too):
   - Fetches instances filtered to this project+dimension.
   - **Admin view** (`user.role === "admin"`): every pending (`in_progress`) instance with a plain-language description ("Add Member: Acct_1001 — submitted by Jane"), Approve/Reject buttons (reusing existing `/api/workflows` step-action endpoints), plus a short recent-decisions list.
   - **Developer/other view**: only instances where `submittedBy === user.id`, read-only status badge mapped from `in_progress → "Waiting for Approval"`, `approved → "Approved"`, `rejected → "Rejected"`.

8. **`EditableGrid.tsx`**: in `addRow`, `duplicateRow`, `deleteSelected`, detect a `202 { status: "pending_approval" }` response and show a "Submitted for admin approval" status message instead of the current optimistic insert/removal. (v1 scope: no special "pending" badge directly on the grid row — that status is visible in the Workflows tab.)

9. **New admin-only "Users & Roles" tab**:
   - `src/client/api/users.ts` — thin wrappers for the already-existing `/api/users` endpoints (none exist client-side yet).
   - `src/client/components/UserManagementPanel.tsx` — **Users** section: table + create form (email, display name, password, role dropdown showing `author` as "Developer") + edit role/active toggle + deactivate, all against the existing admin-gated API. **Roles** section: read-only cards listing the 4 fixed roles and their permissions (from `ROLE_PERMISSIONS` in `src/shared/authTypes.ts`) — explicitly not an "add new role" form, since custom dynamic roles were descoped by your answer.
   - `AppShell.tsx`: new `USERS_VALUE` sentinel + nav button, rendered only when `user?.role === "admin"` — the first real role-based gate added to this file.

## Verification

- `node "node_modules\typescript\lib\tsc.js" -p tsconfig.json --noEmit` stays at exactly 30 pre-existing errors, zero new ones in any touched file (same check used throughout this project).
- Manual pass:
  - Admin adds/deletes a member directly → unchanged, applies immediately (regression check).
  - A user with role `author` adds a member → grid does not show it yet; it appears in that dimension's Workflows tab as "Waiting for Approval"; it is NOT visible in another dimension's Workflows tab.
  - Admin opens that same dimension's Workflows tab → sees the pending item with Approve/Reject; Approve → member now exists in the Members grid; for a second item, Reject → member never created, developer's view shows "Rejected".
  - Non-admin user does not see the "Users & Roles" nav tab at all.
  - Admin creates a new user with role `author` via the new tab → confirm it shows up via `GET /api/users` and that user can log in.

## Critical Files

- [src/server/db/migrations.ts](src/server/db/migrations.ts) - new columns, both async + sync applier (known dual-system gotcha in this repo)
- [src/server/workflow/workflowEngine.ts](src/server/workflow/workflowEngine.ts) - final-approval hook to actually apply the proposed edit
- [src/server/routes/dimensions.ts](src/server/routes/dimensions.ts) - role branch on the 4 structural mutation handlers
- [src/client/components/DimensionWorkspace.tsx](src/client/components/DimensionWorkspace.tsx) / [src/client/components/EditableGrid.tsx](src/client/components/EditableGrid.tsx) - Workflows tab swap + pending-response handling
- [src/client/components/AppShell.tsx](src/client/components/AppShell.tsx) - first real role gate, new Users & Roles tab
