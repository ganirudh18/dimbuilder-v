import type { AppConfig } from "../../shared/appConfigTypes";
import type { AuthUser } from "../../shared/authTypes";
import type { ChangeRequestDetail, ChangeRequestStatus } from "../../shared/changeRequestTypes";
import type { DimensionMemberRecord, DimensionRelationshipRecord } from "../../shared/types";
import type { ChangeRequestItemRecord, ChangeRequestRowRecord } from "../db/changeRequestRepository";
import type { Repositories } from "../db/repositories";
import { revalidateDimension } from "../helpers/runValidation";
import { logger } from "../logger";
import {
  CHANGE_REQUEST_WORKFLOW_DEFINITION_ID,
  ChangeRequestError,
  isChecker,
  linkedGroups,
  loadRequestDetail
} from "./changeRequestService";
import { executeDeferredOperation, deferredOperationReplacesProject } from "./deferredOperations";

/** Developer submit/withdraw and admin approve/decline of change requests. */

async function requireRequest(repos: Repositories, changeSetId: string): Promise<ChangeRequestDetail> {
  const detail = await loadRequestDetail(repos, changeSetId);
  if (!detail) throw new ChangeRequestError("Change request not found", 404, "NOT_FOUND");
  return detail;
}

function assertOwner(detail: ChangeRequestDetail, user: AuthUser): void {
  if (detail.request.createdBy !== user.id && !isChecker(user)) {
    throw new ChangeRequestError("Only the developer who made this change request can do that", 403, "NOT_OWNER");
  }
}

async function notify(repos: Repositories, instanceId: string | null, recipientIds: string[], subject: string, body: string): Promise<void> {
  if (!instanceId) return;
  for (const recipientId of new Set(recipientIds)) {
    try {
      await repos.workflows.notifications.create({ instanceId, recipientId, subject, body });
    } catch (error) {
      logger.warn({ err: error, recipientId }, "Could not record change request notification");
    }
  }
}

async function workflowInstanceFor(repos: Repositories, changeSetId: string) {
  return repos.workflows.instances.getByChangeSet(changeSetId);
}

/** Expands a selection so items sharing a row are always decided together. */
function expandSelection(
  detail: ChangeRequestDetail,
  links: Array<{ rowId: string; itemId: string }>,
  itemIds: string[] | undefined
): Set<string> {
  const pendingIds = detail.items.filter((item) => item.status === "pending").map((item) => item.id);
  const pendingSet = new Set(pendingIds);
  const selected = new Set(itemIds?.length ? itemIds.filter((id) => pendingSet.has(id)) : pendingIds);
  if (selected.size === 0) {
    throw new ChangeRequestError("None of the selected changes are pending", 409, "NOTHING_PENDING");
  }
  const groups = linkedGroups(pendingIds, links.filter((link) => pendingSet.has(link.itemId)));
  for (const id of [...selected]) for (const linked of groups.get(id) ?? []) selected.add(linked);
  return selected;
}

async function loadWithLinks(repos: Repositories, changeSetId: string): Promise<{ detail: ChangeRequestDetail; links: Array<{ rowId: string; itemId: string }> }> {
  const detail = await requireRequest(repos, changeSetId);
  const links = await repos.changeRequests.listRowItemLinks(changeSetId);
  return { detail, links };
}

function rowsForItems(links: Array<{ rowId: string; itemId: string }>, rows: ChangeRequestRowRecord[], itemIds: Set<string>): ChangeRequestRowRecord[] {
  const rowIds = new Set(links.filter((link) => itemIds.has(link.itemId)).map((link) => link.rowId));
  return rows.filter((row) => rowIds.has(row.id) && row.status === "pending");
}

// --- Applying / reverting rows ---------------------------------------------------------------

export async function applyRows(repos: Repositories, rows: ChangeRequestRowRecord[]): Promise<void> {
  const memberApprove: string[] = [];
  const memberDelete: string[] = [];
  const relationshipApprove: string[] = [];
  const relationshipDelete: string[] = [];
  for (const row of rows) {
    if (row.kind === "member") (row.operation === "delete" ? memberDelete : memberApprove).push(row.entityId);
    else (row.operation === "delete" ? relationshipDelete : relationshipApprove).push(row.entityId);
  }
  await repos.relationships.deleteMany(relationshipDelete);
  await repos.members.setApprovalStatusMany([...memberApprove, ...memberDelete], "approved");
  await repos.members.softDeleteMany(memberDelete);
  for (const id of relationshipApprove) await repos.relationships.setApprovalStatus(id, "approved", null);
}

export async function revertRows(repos: Repositories, rows: ChangeRequestRowRecord[]): Promise<void> {
  const memberRestore: DimensionMemberRecord[] = [];
  const relationshipRestore: DimensionRelationshipRecord[] = [];
  const memberDrop: string[] = [];
  const relationshipDrop: string[] = [];
  for (const row of rows) {
    if (row.before) {
      if (row.kind === "member") memberRestore.push({ ...(row.before as DimensionMemberRecord), approvalStatus: "approved" });
      else relationshipRestore.push({ ...(row.before as DimensionRelationshipRecord), approvalStatus: "approved", originalParentKey: null });
    } else if (row.kind === "member") memberDrop.push(row.entityId);
    else relationshipDrop.push(row.entityId);
  }
  await repos.relationships.deleteMany(relationshipDrop);
  await repos.members.hardDeleteMany(memberDrop);
  await repos.members.replaceRows(memberRestore);
  await repos.relationships.replaceRows(relationshipRestore);
}

async function revalidate(repos: Repositories, config: AppConfig, projectId: string, rows: ChangeRequestRowRecord[]): Promise<void> {
  for (const dimensionId of new Set(rows.map((row) => row.dimensionId))) {
    try {
      if (await repos.dimensions.get(dimensionId)) await revalidateDimension(repos, config, projectId, dimensionId);
    } catch (error) {
      logger.warn({ err: error, dimensionId }, "Revalidation after change request decision failed");
    }
  }
}

async function finishIfDecided(repos: Repositories, changeSetId: string, actor: AuthUser, comment: string): Promise<ChangeRequestStatus | null> {
  const items = await repos.changeRequests.listItems(changeSetId);
  const live = items.filter((item) => item.status !== "withdrawn");
  if (live.some((item) => item.status === "pending")) return null;
  const approved = live.filter((item) => item.status === "approved").length;
  const rejected = live.filter((item) => item.status === "rejected").length;
  const status: ChangeRequestStatus = rejected === 0 ? "approved" : approved === 0 ? "rejected" : "partially_approved";
  await repos.changeRequests.updateRequest(changeSetId, {
    status,
    decidedBy: actor.id,
    decidedAt: new Date().toISOString(),
    decisionComment: comment
  });
  const instance = await workflowInstanceFor(repos, changeSetId);
  if (instance && instance.status === "in_progress") {
    await repos.workflows.instances.updateStatus(instance.id, status === "rejected" ? "rejected" : "approved", new Date().toISOString());
  }
  return status;
}

// --- Developer actions -----------------------------------------------------------------------

export async function submitChangeRequest(repos: Repositories, changeSetId: string, user: AuthUser, note?: string): Promise<ChangeRequestDetail> {
  const { detail } = await loadWithLinks(repos, changeSetId);
  assertOwner(detail, user);
  if (detail.request.status !== "draft") {
    throw new ChangeRequestError(`This change request is already ${detail.request.status}`, 409, "INVALID_STATUS");
  }
  const pending = detail.items.filter((item) => item.status === "pending");
  if (pending.length === 0) throw new ChangeRequestError("There are no changes to submit", 409, "EMPTY_REQUEST");

  const submittedAt = new Date().toISOString();
  await repos.changeRequests.updateRequest(changeSetId, {
    status: "submitted",
    submittedAt,
    ...(note !== undefined ? { description: note } : {})
  });

  let instanceId: string | null = null;
  const existing = await workflowInstanceFor(repos, changeSetId);
  if (existing && existing.status === "in_progress") {
    instanceId = existing.id;
  } else {
    const definition = await repos.workflows.definitions.get(CHANGE_REQUEST_WORKFLOW_DEFINITION_ID);
    if (definition) {
      const instance = await repos.workflows.instances.create({
        definitionId: definition.id,
        changeSetId,
        projectId: detail.request.projectId,
        submittedBy: user.id
      });
      instanceId = instance.id;
    }
  }
  const admins = await repos.workflows.getEligibleReviewers("admin");
  await notify(
    repos,
    instanceId,
    admins.filter((admin) => admin.id !== user.id).map((admin) => admin.id),
    `Approval needed: ${detail.request.name}`,
    `${user.displayName || user.id} submitted ${pending.length} change(s) for approval.${note ? ` Note: ${note}` : ""}`
  );
  return requireRequest(repos, changeSetId);
}

/** Pulls a submitted request back to draft so the developer can keep editing it. */
export async function recallChangeRequest(repos: Repositories, changeSetId: string, user: AuthUser): Promise<ChangeRequestDetail> {
  const { detail } = await loadWithLinks(repos, changeSetId);
  assertOwner(detail, user);
  if (detail.request.status !== "submitted") {
    throw new ChangeRequestError("Only a submitted change request can be recalled", 409, "INVALID_STATUS");
  }
  if (await repos.changeRequests.findDraft(detail.request.projectId, detail.request.createdBy)) {
    throw new ChangeRequestError("You already have an open draft for this project; submit or discard it first", 409, "DRAFT_EXISTS");
  }
  await repos.changeRequests.updateRequest(changeSetId, { status: "draft", submittedAt: null });
  const instance = await workflowInstanceFor(repos, changeSetId);
  if (instance && instance.status === "in_progress") {
    await repos.workflows.instances.updateStatus(instance.id, "cancelled", new Date().toISOString());
  }
  return requireRequest(repos, changeSetId);
}

/** Undoes selected changes (and anything linked to them) and removes them from the request. */
export async function withdrawItems(
  repos: Repositories,
  config: AppConfig,
  changeSetId: string,
  user: AuthUser,
  itemIds: string[] | undefined
): Promise<ChangeRequestDetail | null> {
  const { detail, links } = await loadWithLinks(repos, changeSetId);
  assertOwner(detail, user);
  if (detail.request.status !== "draft" && detail.request.status !== "submitted") {
    throw new ChangeRequestError("Decided change requests cannot be changed", 409, "INVALID_STATUS");
  }
  const selected = expandSelection(detail, links, itemIds);
  const rows = rowsForItems(links, await repos.changeRequests.listRows(changeSetId), selected);
  await revertRows(repos, rows);
  await repos.changeRequests.deleteRows(rows.map((row) => row.id));
  await repos.changeRequests.deleteItems([...selected]);
  await revalidate(repos, config, detail.request.projectId, rows);

  const remaining = await repos.changeRequests.listItems(changeSetId);
  if (remaining.length === 0) {
    const instance = await workflowInstanceFor(repos, changeSetId);
    if (instance) {
      // Keep the workflow history; the emptied request stays as a withdrawn record.
      if (instance.status === "in_progress") {
        await repos.workflows.instances.updateStatus(instance.id, "cancelled", new Date().toISOString());
      }
      await repos.changeRequests.updateRequest(changeSetId, { status: "rejected", decisionComment: "Withdrawn by developer" });
    } else {
      await repos.changeRequests.deleteRequest(changeSetId);
    }
    return null;
  }
  return requireRequest(repos, changeSetId);
}

// --- Admin decisions -------------------------------------------------------------------------

export async function approveChangeRequest(
  repos: Repositories,
  config: AppConfig,
  changeSetId: string,
  admin: AuthUser,
  input: { itemIds?: string[]; comment?: string } = {}
): Promise<ChangeRequestDetail> {
  if (!isChecker(admin)) throw new ChangeRequestError("Only an admin can approve changes", 403, "ADMIN_ONLY");
  const { detail, links } = await loadWithLinks(repos, changeSetId);
  if (detail.request.status !== "submitted") {
    throw new ChangeRequestError("Only submitted change requests can be approved", 409, "INVALID_STATUS");
  }
  if (detail.request.createdBy === admin.id) {
    throw new ChangeRequestError("You cannot approve your own change request", 403, "SELF_APPROVAL");
  }
  const selected = expandSelection(detail, links, input.itemIds);
  const items = (await repos.changeRequests.listItems(changeSetId)).filter((item) => selected.has(item.id));
  const allRows = await repos.changeRequests.listRows(changeSetId);
  const rows = rowsForItems(links, allRows, selected);

  const deferred = items.filter((item) => item.mode === "deferred").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (deferred.some((item) => deferredOperationReplacesProject(item))) {
    const otherPending = (await repos.changeRequests.listPendingRowsForProject(detail.request.projectId))
      .filter((row) => !rows.some((own) => own.id === row.id));
    if (otherPending.length > 0) {
      throw new ChangeRequestError(
        `This change replaces the whole project, but ${otherPending.length} other pending change(s) exist in it. Approve or decline those first.`,
        409,
        "OTHER_PENDING_CHANGES"
      );
    }
  }

  await applyRows(repos, rows);
  await repos.changeRequests.setRowStatus(rows.map((row) => row.id), "approved");
  const inPlaceIds = items.filter((item) => item.mode === "in_place").map((item) => item.id);
  await repos.changeRequests.setItemStatus(inPlaceIds, "approved", { decidedBy: admin.id, comment: input.comment });

  for (const item of deferred) {
    try {
      await executeDeferredOperation(repos, config, item, admin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Deferred change failed";
      throw new ChangeRequestError(`Could not apply '${item.label}': ${message}`, 500, "DEFERRED_FAILED");
    }
    await repos.changeRequests.setItemStatus([item.id], "approved", { decidedBy: admin.id, comment: input.comment });
  }
  await revalidate(repos, config, detail.request.projectId, rows);

  await repos.audit.record({
    projectId: detail.request.projectId,
    action: "changeRequest.approve",
    entityType: "changeRequest",
    entityId: changeSetId,
    userId: admin.id,
    after: { items: items.map((item) => ({ id: item.id, action: item.action, label: item.label })), comment: input.comment ?? "" }
  });
  const status = await finishIfDecided(repos, changeSetId, admin, input.comment ?? "");
  const instance = await workflowInstanceFor(repos, changeSetId);
  if (instance) {
    await repos.workflows.stepActions.record({ instanceId: instance.id, stepIndex: 0, action: "approve", actorId: admin.id, comment: input.comment });
  }
  await notify(repos, instance?.id ?? null, [detail.request.createdBy],
    status ? `Change request ${status.replace("_", " ")}: ${detail.request.name}` : `Changes approved: ${detail.request.name}`,
    `${admin.displayName || admin.id} approved ${items.length} change(s).${input.comment ? ` Comment: ${input.comment}` : ""}`);
  return requireRequest(repos, changeSetId);
}

export async function rejectChangeRequest(
  repos: Repositories,
  config: AppConfig,
  changeSetId: string,
  admin: AuthUser,
  input: { itemIds?: string[]; comment: string }
): Promise<ChangeRequestDetail> {
  if (!isChecker(admin)) throw new ChangeRequestError("Only an admin can decline changes", 403, "ADMIN_ONLY");
  if (!input.comment?.trim()) throw new ChangeRequestError("A reason is required when declining changes", 400, "REASON_REQUIRED");
  const { detail, links } = await loadWithLinks(repos, changeSetId);
  if (detail.request.status !== "submitted") {
    throw new ChangeRequestError("Only submitted change requests can be declined", 409, "INVALID_STATUS");
  }
  const selected = expandSelection(detail, links, input.itemIds);
  const items = (await repos.changeRequests.listItems(changeSetId)).filter((item) => selected.has(item.id));
  const rows = rowsForItems(links, await repos.changeRequests.listRows(changeSetId), selected);

  await revertRows(repos, rows);
  await repos.changeRequests.setRowStatus(rows.map((row) => row.id), "rejected");
  await repos.changeRequests.setItemStatus([...selected], "rejected", { decidedBy: admin.id, comment: input.comment });
  await revalidate(repos, config, detail.request.projectId, rows);

  await repos.audit.record({
    projectId: detail.request.projectId,
    action: "changeRequest.reject",
    entityType: "changeRequest",
    entityId: changeSetId,
    userId: admin.id,
    after: { items: items.map((item) => ({ id: item.id, action: item.action, label: item.label })), comment: input.comment }
  });
  const status = await finishIfDecided(repos, changeSetId, admin, input.comment);
  const instance = await workflowInstanceFor(repos, changeSetId);
  if (instance) {
    await repos.workflows.stepActions.record({ instanceId: instance.id, stepIndex: 0, action: "reject", actorId: admin.id, comment: input.comment });
  }
  await notify(repos, instance?.id ?? null, [detail.request.createdBy],
    status ? `Change request ${status.replace("_", " ")}: ${detail.request.name}` : `Changes declined: ${detail.request.name}`,
    `${admin.displayName || admin.id} declined ${items.length} change(s). Reason: ${input.comment}`);
  return requireRequest(repos, changeSetId);
}
