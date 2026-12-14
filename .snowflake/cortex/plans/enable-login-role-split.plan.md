---
name: "enable-login-role-split"
created: "2026-09-23T07:36:52.776Z"
status: pending
---

# Plan: Enable Login + Named Users + Full Admin/Developer Split

## Context (from codebase research)

**The login page and gate already exist and are fully wired — they're just switched off.**

- src/client/auth/LoginPage.tsx — real email/password form, calls `login()` from `useAuth()`.
- src/client/auth/ProtectedRoute.tsx — the actual gate:
  ```tsx
  if (!authEnabled && !isLoading) return <>{children}</>;   // currently always this branch
  if (!isAuthenticated) return <LoginPage />;
  return <>{children}</>;
  ```
- src/client/App.tsx already wraps `<AppShell>` in `<AuthProvider><ProtectedRoute>...</ProtectedRoute></AuthProvider>`.
- The only reason nobody sees a login screen today: `auth.enabled` defaults to `false` in src/shared/appConfigDefaults.ts, and `config/dimbuilder.yaml` has no `auth:` section overriding it.

**Login backend is real and already works** (src/server/routes/auth.ts): bcrypt password check, JWT access+refresh tokens, rate limiting, session storage. Nothing to build here.

**The one existing seeded account (`local-admin@example.local`) cannot actually log in** — its `password_hash` is `NULL`, so `auth.ts` rejects it before ever calling `verifyPassword`. It's a placeholder used only for `created_by` attribution and for the "auth disabled" fallback user, not a real credential.

**Existing seed pattern to follow**: `seedDefaultAdmin()` in src/server/index.ts already does exactly this shape of thing (gated on `config.auth.enabled`, calls `hashPassword()` then `repos.users.createUser()`) but only seeds one env-var-driven admin. I'll replace it with a version that seeds your 3 named accounts instead.

**Role model stays as the 4 fixed roles** (`admin`/`author`/`reviewer`/`viewer`, from the earlier RBAC work) — "author" continues to display as "Developer" in the UI (already labelled that way in `UserManagementPanel.tsx`). Naga = `admin`, Karthikeya and Anirudh = `author`.

**Per your answers:**

- Login emails: `naga@dimbuilder.local`, `karthikeya@dimbuilder.local`, `anirudh@dimbuilder.local`
- Default password for all 3: `1234567890`
- The existing "Admin" tab (validation-rule settings) and "Config" tab (app configuration) also become admin-only, matching the new "Users & Roles" tab — so a developer's view is: Dashboard, dimension workspaces (Members/Relationships/Workflows/etc.), Validation, Reports, Insights, Audit Log, Project Query, Environments. Admin's view is all of that plus Admin, Config, and Users & Roles.
- Turning `auth.enabled` on now, so every session requires logging in as one of the 3 people going forward.

**One thing worth flagging, not blocking**: this app has a built-in safety net (src/server/startupSafety.ts) that refuses to boot if it's ever bound to a non-localhost address without a real (non-placeholder) `JWT_SECRET`. That only matters if dimbuilder is later hosted somewhere Naga/Karthikeya/Anirudh reach over a network from separate machines rather than everyone using it on this one machine — if that happens, the app will tell you exactly which env var to set. No action needed for today's local setup.

## Implementation steps

1. **Turn on auth** in `config/dimbuilder.yaml`:

   ```yaml
   auth:
     enabled: true
     strategy: local
     allowSelfRegistration: false
   ```

2. **Replace the single env-driven `seedDefaultAdmin()` in `src/server/index.ts`** with a `seedDefaultUsers()` that seeds all 3 named accounts, idempotently (checks each email individually so it never overwrites a password/role someone changed later):

   ```ts
   const DEFAULT_USERS = [
     { id: "seeded-naga", email: "naga@dimbuilder.local", displayName: "Naga", role: "admin" as const },
     { id: "seeded-karthikeya", email: "karthikeya@dimbuilder.local", displayName: "Karthikeya", role: "author" as const },
     { id: "seeded-anirudh", email: "anirudh@dimbuilder.local", displayName: "Anirudh", role: "author" as const }
   ];
   // password: process.env.DEFAULT_USER_PASSWORD || "1234567890"
   ```

   For each: skip if `findUserByEmail` already finds it, otherwise `hashPassword()` + `repos.users.createUser()`. Gated on `config.auth.enabled`, same as today.

3. **Gate the "Admin" and "Config" nav items in `src/client/components/AppShell.tsx`** the same way "Users & Roles" already is:

   ```tsx
   {user?.role === "admin" && (
     <button onClick={() => setActiveWorkspace(ADMIN_VALUE)}>Admin</button>
   )}
   {user?.role === "admin" && (
     <button onClick={() => setActiveWorkspace(CONFIG_EDITOR_VALUE)}>Config</button>
   )}
   ```

   And add the matching `&& user?.role === "admin"` to their render branches, so a stale `activeWorkspace` value can't render them for a developer either — it'll fall through to the Dashboard instead.

4. **Add server-side `requireRole("admin")`** to the write endpoints backing those two screens (validation-rule config save, app-config save) — locating the exact route files during implementation. This matters because hiding a button doesn't stop someone from calling the API directly; every other admin-only screen already has this server-side backing.

5. **Verify**:

   - `tsc --noEmit` stays at the 30-error baseline.
   - Restart the dev server, confirm `GET /api/auth/status` now reports `{"enabled":true,"strategy":"local"}`.
   - `POST /api/auth/login` with each of the 3 seeded email/password pairs succeeds and returns the right role.
   - Log in as Karthikeya or Anirudh (developer) → confirm Admin/Config/Users & Roles tabs are not shown, but Members/Relationships/Workflows editing and proposal submission still work exactly as before.
   - Log in as Naga (admin) → confirm all tabs are visible, Naga can create a new user from Users & Roles, and can approve/reject a pending proposal from a dimension's Workflows tab.

## Critical Files

- config/dimbuilder.yaml - turns auth on
- src/server/index.ts - seeds the 3 named accounts
- src/client/components/AppShell.tsx - extends admin-only gating to Admin + Config tabs
- src/server/routes/auth.ts - already correct, no changes, just confirms login behavior during verification
