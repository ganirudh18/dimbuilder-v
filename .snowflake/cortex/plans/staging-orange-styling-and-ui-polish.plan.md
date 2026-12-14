# Plan: Staging with Orange Status Styling, Hierarchy Approvals, Login Redesign & UI Polish

## Context & Objectives

1. **In-Place Creation with Orange Pending Styling (Grid):**
   - When a developer adds a member or relationship, the row **must be created in-place in the grid** with `approvalStatus = 'pending_create'`, allowing the developer to edit its name, description, and properties immediately.
   - Rows awaiting approval are rendered with an **orange background / orange border / orange badge** in `EditableGrid.tsx`.
   - Admin sees the pending change in the dimension's Workflows tab:
     - **Approve:** Turns the row normal (`approvalStatus = 'approved'`).
     - **Reject:** Removes the pending record from the database and grid.

2. **Hierarchy Drag-and-Drop Parent Change with Orange Styling & Rollback:**
   - In `HierarchyTree.tsx`, when a developer moves a child under a new parent:
     - The relationship is updated with `parent_key = newParentKey`, `original_parent_key = oldParentKey`, and `approvalStatus = 'pending_move'`.
     - The node in the hierarchy tree displays with an **orange badge: `(Pending Move)`**.
     - **Approve:** Sets `approvalStatus = 'approved'`, clears `original_parent_key`.
     - **Reject:** Reverts `parent_key` back to `original_parent_key` and clears pending status.

3. **Login Page Redesign:**
   - Complete redesign of `LoginPage.tsx` with a sleek, modern card layout, product branding ("SR OneStream DimBuilder"), clean input fields with icons, and **Quick Login Chips** for instant switching between **Naga (Admin)**, **Karthikeya (Developer)**, and **Anirudh (Developer)**.

4. **User Avatar Profile Dropdown Popover (Header):**
   - Replace the cramped inline user text and Sign Out button in `AppShell.tsx` with a single, clean circular **Avatar Button** with a role indicator ring.
   - Clicking it opens a polished dropdown popover showing:
     - User Avatar & Name
     - Email
     - Role Badge ("Admin" or "Developer")
     - Theme Toggle (Light / Dark)
     - Sign Out Button with icon

5. **UI Polish & Alignment across Admin, Environments, and Workflows:**
   - `UserManagementPanel.tsx`: Align table columns, form inputs, role cards, and action buttons.
   - `EnvironmentPanel.tsx`: Align 2-column grid inputs, test result badges, and deployment cards.
   - `MemberApprovalsPanel.tsx`: Modern card layout with clear diffs, requester metadata, and aligned Approve/Reject action bars.

---

## Implementation Steps

### Task 1: Schema & Migration for Pending Approval Status
- Add `approval_status` (TEXT DEFAULT 'approved') to `dimension_members`.
- Add `approval_status` (TEXT DEFAULT 'approved') and `original_parent_key` (TEXT) to `dimension_relationships`.
- Update `migrations.ts` (both async array and sync appliers for migration `012_entity_approval_status`) and `schema.ts`.
- Update TypeScript types in `src/shared/types.ts` (`DimensionMemberRecord` and `DimensionRelationshipRecord`) with `approvalStatus?: "pending_create" | "pending_move" | "pending_delete" | "approved"` and `originalParentKey?: string`.
- Update repository mappers and CRUD in `repositories.ts`.

### Task 2: Update Backend Member & Relationship Mutation Handlers
- In `dimensions.ts`:
  - When non-admin creates a member: insert into `dimension_members` with `approval_status = 'pending_create'`, record edit proposal, and return the member record (so the grid can render and edit it).
  - When non-admin creates a relationship: insert with `approval_status = 'pending_create'`.
  - When non-admin updates relationship parent (hierarchy move): set `parent_key = newParentKey`, `original_parent_key = oldParentKey`, `approval_status = 'pending_move'`.
  - When non-admin deletes: mark `approval_status = 'pending_delete'`.
- In `editProposals.ts` and `workflowEngine.ts`:
  - On **Approve**: set `approval_status = 'approved'`, clear `original_parent_key`.
  - On **Reject**:
    - If `pending_create`: delete the record.
    - If `pending_move`: restore `parent_key = original_parent_key` and set `approval_status = 'approved'`.
    - If `pending_delete`: revert `approval_status = 'approved'`.

### Task 3: Orange Pending Styling in EditableGrid.tsx
- In `EditableGrid.tsx`:
  - Inspect `record.approvalStatus`.
  - If `pending_create`, `pending_move`, or `pending_delete`, apply an orange background tint, orange left border accent, and render an orange status pill (`Pending Approval`) next to the member key.
  - Cell editing on pending records continues to save in-place smoothly.

### Task 4: Hierarchy Drag-and-Drop Approval & Orange Node Styling in HierarchyTree.tsx
- In `HierarchyTree.tsx`:
  - Highlight moved nodes in orange when their backing relationship has `approvalStatus === 'pending_move'`.
  - Show a small orange badge: `(Pending Move)`.

### Task 5: Redesign LoginPage.tsx with Modern Glassmorphic UI & Quick Login Chips
- In `LoginPage.tsx` and `app.css`:
  - Modern card container with subtle shadow and border glow.
  - Header with icon and "SR OneStream DimBuilder" branding.
  - Clean floating/outlined input fields with Mail and Lock icons.
  - Add **1-Click Quick Login Chips** at the bottom:
    - 👑 **Naga (Admin)**
    - 💻 **Karthikeya (Developer)**
    - 💻 **Anirudh (Developer)**
    - Clicking a chip fills the credentials and logs in immediately!

### Task 6: Avatar Profile Dropdown Popover in AppShell.tsx
- Replace the cramped user menu in `AppShell.tsx` with a single circular avatar button showing user initials / icon.
- Add an interactive floating dropdown popover (opens on click, closes on click outside / Escape).
- Shows: Avatar, Display Name, Email, Role badge ("Admin" / "Developer"), Theme switch button, and Sign Out button.

### Task 7: UI Alignment & Visual Polish for Users, Environments, and Workflows
- Refactor `UserManagementPanel.tsx`: Consistent form padding, aligned table columns, clean role permission badges.
- Refactor `EnvironmentPanel.tsx`: Aligned 2-column input grids, clean environment cards, polished test connection results.
- Refactor `MemberApprovalsPanel.tsx`: Card-based approval queue with orange tags for pending, green for approved, red for rejected, and prominent Approve/Reject action buttons.

---

## Verification Plan

1. **Typecheck:** Run TypeScript check to ensure exactly 30 pre-existing errors (zero new errors).
2. **Login Page Test:**
   - Open login page: verify modern styling and responsive layout.
   - Click "Naga (Admin)" chip: logs in as admin, shows all tabs + avatar.
   - Click "Karthikeya (Developer)" chip: logs in as developer, hides admin tabs.
3. **Orange Member Creation & In-Place Editing:**
   - Log in as Karthikeya $\rightarrow$ Click `+ Add Row` in Members tab $\rightarrow$ Row appears **highlighted in orange** with `Pending Approval` badge $\rightarrow$ Edit member name to `Acct_New` and description $\rightarrow$ Value saves in place.
   - Log in as Naga $\rightarrow$ Open Workflows tab $\rightarrow$ See pending `Acct_New` $\rightarrow$ Click **Approve** $\rightarrow$ Check Members tab: row is now normal (not orange).
4. **Hierarchy Move & Rollback:**
   - Log in as Karthikeya $\rightarrow$ Drag node under a new parent $\rightarrow$ Node shows in **orange** `(Pending Move)`.
   - Log in as Naga $\rightarrow$ Open Workflows tab $\rightarrow$ Click **Reject** $\rightarrow$ Check Hierarchy tab: node is restored to its original parent.
5. **Profile Popover:**
   - Click avatar in header $\rightarrow$ popover opens with user details, role badge, theme toggle, and Sign Out $\rightarrow$ clicking outside closes it $\rightarrow$ clicking Sign Out logs out to the new login page.
