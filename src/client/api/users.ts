import type { SystemRole } from "../../shared/authTypes";
import { apiDeleteJson, apiGet, apiPatchJson, apiPost } from "./core";

/** Shape returned by /api/users - matches the server's UserRow (snake_case), minus password_hash. */
export interface UserSummary {
  id: string;
  email: string;
  display_name: string;
  auth_provider: string;
  auth_provider_id: string | null;
  avatar_url: string | null;
  role: SystemRole;
  is_active: number;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export function fetchUsers() {
  return apiGet<UserSummary[]>("/users");
}

export function createUser(body: { email: string; displayName: string; password?: string; role: SystemRole }) {
  return apiPost<UserSummary>("/users", body);
}

export function updateUser(id: string, body: { displayName?: string; role?: SystemRole; isActive?: boolean }) {
  return apiPatchJson<UserSummary>(`/users/${id}`, body);
}

export function deactivateUser(id: string) {
  return apiDeleteJson<Record<string, never>>(`/users/${id}`);
}
