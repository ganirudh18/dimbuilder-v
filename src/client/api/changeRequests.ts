import type { ChangeRequestDetail, ChangeRequestStatus, ChangeRequestSummary } from "../../shared/changeRequestTypes";
import { apiGet, apiPost } from "./core";

/** Maker-checker change requests (see src/server/routes/changeRequests.ts). */

export interface ChangeRequestOverview {
  role: "admin" | "developer";
  /** Submitted requests waiting for an admin decision (admins only). */
  awaitingReview: number;
  /** The caller's open draft, if any. */
  draft: ChangeRequestSummary | null;
  submitted: ChangeRequestSummary[];
}

export interface PendingRowInfo {
  changeRequestId: string;
  kind: "member" | "relationship";
  entityId: string;
  dimensionId: string;
  operation: "create" | "update" | "move" | "delete";
  label: string;
  requestedBy: string;
  before: Record<string, unknown> | null;
}

export function fetchChangeRequestOverview(projectId?: string) {
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  return apiGet<ChangeRequestOverview>(`/change-requests/summary?${params.toString()}`);
}

export function fetchChangeRequests(options: { projectId?: string; statuses?: ChangeRequestStatus[]; mine?: boolean } = {}) {
  const params = new URLSearchParams();
  if (options.projectId) params.set("projectId", options.projectId);
  if (options.statuses?.length) params.set("status", options.statuses.join(","));
  if (options.mine) params.set("mine", "1");
  return apiGet<ChangeRequestSummary[]>(`/change-requests?${params.toString()}`);
}

export function fetchChangeRequest(id: string) {
  return apiGet<ChangeRequestDetail>(`/change-requests/${encodeURIComponent(id)}`);
}

export function fetchPendingRows(options: { projectId?: string; dimensionId?: string }) {
  const params = new URLSearchParams();
  if (options.projectId) params.set("projectId", options.projectId);
  if (options.dimensionId) params.set("dimensionId", options.dimensionId);
  return apiGet<PendingRowInfo[]>(`/change-requests/pending-rows?${params.toString()}`);
}

export function submitChangeRequest(id: string, note?: string) {
  return apiPost<ChangeRequestDetail>(`/change-requests/${encodeURIComponent(id)}/submit`, { note });
}

export function recallChangeRequest(id: string) {
  return apiPost<ChangeRequestDetail>(`/change-requests/${encodeURIComponent(id)}/recall`, {});
}

/** Undo the given changes (or all of them) and remove them from the request. */
export function withdrawChangeRequestItems(id: string, itemIds?: string[]) {
  return apiPost<ChangeRequestDetail | { removed: true }>(`/change-requests/${encodeURIComponent(id)}/withdraw`, itemIds ? { itemIds } : {});
}

export function approveChangeRequest(id: string, body: { itemIds?: string[]; comment?: string } = {}) {
  return apiPost<ChangeRequestDetail>(`/change-requests/${encodeURIComponent(id)}/approve`, body);
}

export function rejectChangeRequest(id: string, body: { itemIds?: string[]; comment: string }) {
  return apiPost<ChangeRequestDetail>(`/change-requests/${encodeURIComponent(id)}/reject`, body);
}
