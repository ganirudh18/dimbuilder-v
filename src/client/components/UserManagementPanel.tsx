import { useEffect, useState } from "react";
import { CheckCircle2, PlusCircle, ShieldCheck, UserX } from "lucide-react";
import type { SystemRole } from "../../shared/authTypes";
import { ROLE_PERMISSIONS, SYSTEM_ROLES } from "../../shared/authTypes";
import { createUser, deactivateUser, fetchUsers, updateUser, type UserSummary } from "../api/client";
import { ActionButton, Panel, StatusBadge } from "./ui";
import { ConfirmDialog } from "./ConfirmDialog";

const ROLE_LABELS: Record<SystemRole, string> = {
  admin: "Admin",
  author: "Developer",
  reviewer: "Reviewer",
  viewer: "Viewer"
};

const ROLE_DESCRIPTIONS: Record<SystemRole, string> = {
  admin: "Full access - manages users, approves or rejects developer-submitted changes, and can edit everything directly.",
  author: "Can create and edit projects and edit members/relationships directly. Adding or deleting members/relationships is submitted for admin approval before it takes effect.",
  reviewer: "Can view projects, run validation, and approve or reject release change sets.",
  viewer: "Read-only access to projects and validation results."
};

const defaultForm = { email: "", displayName: "", password: "", role: "author" as SystemRole };

/**
 * Admin-only screen for managing users and viewing what each of the 4 fixed system roles
 * (admin/author/reviewer/viewer) can do. Roles themselves are not user-creatable - see
 * ROLE_PERMISSIONS in src/shared/authTypes.ts for the underlying permission catalog.
 */
export function UserManagementPanel() {
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [status, setStatus] = useState("Loading...");
  const [form, setForm] = useState(defaultForm);
  const [showForm, setShowForm] = useState(false);
  const [confirmDeactivateId, setConfirmDeactivateId] = useState<string | null>(null);

  async function load() {
    try {
      const list = await fetchUsers();
      setUsers(list);
      setStatus(list.length ? "" : "No users found");
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Failed to load users");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleCreate() {
    if (!form.email.trim() || !form.displayName.trim()) {
      setStatus("Email and display name are required.");
      return;
    }
    try {
      await createUser({
        email: form.email.trim(),
        displayName: form.displayName.trim(),
        password: form.password.trim() || undefined,
        role: form.role
      });
      setStatus("User created");
      setForm(defaultForm);
      setShowForm(false);
      await load();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Create failed");
    }
  }

  async function handleRoleChange(id: string, role: SystemRole) {
    try {
      await updateUser(id, { role });
      setStatus("Role updated");
      await load();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Update failed");
    }
  }

  async function handleReactivate(id: string) {
    try {
      await updateUser(id, { isActive: true });
      setStatus("User reactivated");
      await load();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Update failed");
    }
  }

  async function handleDeactivate(id: string) {
    try {
      await deactivateUser(id);
      setStatus("User deactivated");
      setConfirmDeactivateId(null);
      await load();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Deactivate failed");
    }
  }

  return (
    <Panel title="Users & Roles Management">
      <div className="admin-section-card">
        <div className="admin-section-header">
          <h4 className="admin-section-title">
            <ShieldCheck size={16} />
            <span>User Accounts</span>
          </h4>
          <ActionButton onClick={() => setShowForm((v) => !v)}>
            <PlusCircle size={14} /> {showForm ? "Cancel" : "Add User"}
          </ActionButton>
        </div>

        {status && <div className="modal-status" style={{ marginBottom: 12 }}>{status}</div>}

        {showForm && (
          <div className="admin-form-card">
            <h5 style={{ margin: "0 0 12px 0", fontSize: 13, fontWeight: 700 }}>Add New User Account</h5>
            <div className="admin-form-grid">
              <div className="admin-form-field">
                <label>Email Address</label>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
                  placeholder="user@dimbuilder.local"
                />
              </div>
              <div className="admin-form-field">
                <label>Display Name</label>
                <input
                  value={form.displayName}
                  onChange={(e) => setForm((p) => ({ ...p, displayName: e.target.value }))}
                  placeholder="e.g. John Doe"
                />
              </div>
              <div className="admin-form-field">
                <label>Password (optional)</label>
                <input
                  type="password"
                  value={form.password}
                  onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                  placeholder="Defaults to 1234567890"
                />
              </div>
              <div className="admin-form-field">
                <label>System Role</label>
                <select
                  value={form.role}
                  onChange={(e) => setForm((p) => ({ ...p, role: e.target.value as SystemRole }))}
                >
                  {SYSTEM_ROLES.map((role) => (
                    <option key={role} value={role}>{ROLE_LABELS[role]}</option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <ActionButton variant="primary" onClick={() => void handleCreate()}>
                Create User
              </ActionButton>
              <ActionButton onClick={() => setShowForm(false)}>
                Cancel
              </ActionButton>
            </div>
          </div>
        )}

        <div className="admin-table-container">
          <table className="admin-data-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Status</th>
                <th style={{ textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div style={{ fontWeight: 650, color: "var(--text)" }}>{u.display_name}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>{u.email}</div>
                  </td>
                  <td>
                    <select
                      value={u.role}
                      onChange={(e) => void handleRoleChange(u.id, e.target.value as SystemRole)}
                      style={{
                        padding: "4px 8px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border)",
                        background: "var(--surface)",
                        fontSize: 12,
                        color: "var(--text)"
                      }}
                    >
                      {SYSTEM_ROLES.map((role) => (
                        <option key={role} value={role}>{ROLE_LABELS[role]}</option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <StatusBadge tone={u.is_active ? "success" : "neutral"}>
                      {u.is_active ? "active" : "inactive"}
                    </StatusBadge>
                  </td>
                  <td style={{ textAlign: "right" }}>
                    {u.is_active ? (
                      <ActionButton onClick={() => setConfirmDeactivateId(u.id)}>
                        <UserX size={12} /> Deactivate
                      </ActionButton>
                    ) : (
                      <ActionButton onClick={() => void handleReactivate(u.id)}>
                        <CheckCircle2 size={12} /> Reactivate
                      </ActionButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="admin-section-card">
        <div className="admin-section-header">
          <h4 className="admin-section-title">
            <ShieldCheck size={16} />
            <span>System Role Definitions</span>
          </h4>
        </div>
        <p style={{ fontSize: 12, color: "var(--muted)", margin: "0 0 14px 0" }}>
          Roles define access scopes and governance boundaries across the platform.
        </p>

        <div className="admin-role-card-grid">
          {SYSTEM_ROLES.map((role) => (
            <div key={role} className="admin-role-card">
              <div className="admin-role-card-header">
                <ShieldCheck size={16} color="var(--primary)" />
                <strong>{ROLE_LABELS[role]}</strong>
              </div>
              <p className="admin-role-card-desc">{ROLE_DESCRIPTIONS[role]}</p>
              <div className="admin-role-permissions-list">
                {ROLE_PERMISSIONS[role].map((perm) => (
                  <span key={perm} className="admin-perm-tag">{perm}</span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <ConfirmDialog
        open={!!confirmDeactivateId}
        title="Deactivate User"
        message="This user will no longer be able to log in. You can reactivate them later."
        confirmLabel="Deactivate"
        onConfirm={() => { if (confirmDeactivateId) void handleDeactivate(confirmDeactivateId); }}
        onCancel={() => setConfirmDeactivateId(null)}
      />
    </Panel>
  );
}
