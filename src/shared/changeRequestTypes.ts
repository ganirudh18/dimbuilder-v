import type { DimensionMemberRecord, DimensionRelationshipRecord, EntityApprovalStatus } from "./types";

/**
 * Maker-checker change requests.
 *
 * A developer's edits are collected into one draft change request per project. Each action the
 * developer takes ("Move X under Y", "Bulk update Text1") is a ChangeRequestItem; the member and
 * relationship rows it touched are ChangeRequestRow records holding the row as it was before the
 * request touched it, so an admin decline can restore it exactly.
 *
 * In-place items are applied to the live tables immediately and flagged with approval_status;
 * deferred items (project-wide replacements such as imports or version restores) are stored and
 * only executed when the admin approves.
 */

export type ChangeRequestStatus = "draft" | "submitted" | "approved" | "rejected" | "partially_approved";
export type ChangeRequestItemStatus = "pending" | "approved" | "rejected" | "withdrawn";
export type ChangeRequestItemMode = "in_place" | "deferred";
export type ChangeRequestRowKind = "member" | "relationship";
export type ChangeRequestRowOperation = "create" | "update" | "move" | "delete";

export interface ChangeRequestSummary {
  id: string;
  projectId: string;
  name: string;
  description: string;
  status: ChangeRequestStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionComment: string;
  itemCount: number;
  pendingItemCount: number;
}

export interface ChangeRequestItem {
  id: string;
  changeSetId: string;
  projectId: string;
  dimensionId: string;
  dimensionName: string;
  action: string;
  label: string;
  mode: ChangeRequestItemMode;
  status: ChangeRequestItemStatus;
  /** Deferred operations: the kind and inputs replayed on approval. */
  payload: Record<string, unknown>;
  /** Items that touch the same rows; they are always decided together. */
  linkedItemIds: string[];
  rowCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionComment: string;
}

export type ChangeRequestRowSnapshot = DimensionMemberRecord | DimensionRelationshipRecord;

export interface ChangeRequestRow {
  id: string;
  changeSetId: string;
  itemId: string;
  projectId: string;
  dimensionId: string;
  kind: ChangeRequestRowKind;
  entityId: string;
  operation: ChangeRequestRowOperation;
  label: string;
  /** Row as it was before this change request first touched it (null for creates). */
  before: ChangeRequestRowSnapshot | null;
  /** Row as it is now (null for deletes, which keep the live row flagged pending_delete). */
  after: ChangeRequestRowSnapshot | null;
  status: ChangeRequestItemStatus;
}

export interface ChangeRequestDetail {
  request: ChangeRequestSummary;
  items: ChangeRequestItem[];
  rows: ChangeRequestRow[];
}

/** Response body returned (HTTP 202) by an edit that was queued instead of applied. */
export interface QueuedForApprovalResponse {
  queuedForApproval: true;
  changeRequest: ChangeRequestRef;
}

/** Added to the normal response body when a developer's edit was saved into their change request. */
export interface ChangeRequestRef {
  id: string;
  itemId: string;
  status: string;
  message: string;
}

export function changeRequestRefOf(value: unknown): ChangeRequestRef | null {
  if (!value || typeof value !== "object") return null;
  const ref = (value as { changeRequest?: unknown }).changeRequest;
  if (!ref || typeof ref !== "object") return null;
  const candidate = ref as Partial<ChangeRequestRef>;
  return typeof candidate.id === "string" && typeof candidate.itemId === "string" ? candidate as ChangeRequestRef : null;
}

export function isQueuedForApproval(value: unknown): value is QueuedForApprovalResponse {
  return Boolean(value && typeof value === "object" && (value as { queuedForApproval?: unknown }).queuedForApproval === true);
}

export const PENDING_STATUS_LABELS: Record<string, string> = {
  pending_create: "Pending Add",
  pending_update: "Pending Edit",
  pending_move: "Pending Move",
  pending_delete: "Pending Delete"
};

export function approvalStatusForOperation(operation: ChangeRequestRowOperation): EntityApprovalStatus {
  switch (operation) {
    case "create": return "pending_create";
    case "delete": return "pending_delete";
    case "move": return "pending_move";
    default: return "pending_update";
  }
}
