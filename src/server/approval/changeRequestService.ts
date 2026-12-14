import type { AuthUser } from "../../shared/authTypes";
import type {
  ChangeRequestDetail,
  ChangeRequestItem,
  ChangeRequestRow,
  ChangeRequestRowKind,
  ChangeRequestRowOperation,
  ChangeRequestRowSnapshot,
  ChangeRequestSummary
} from "../../shared/changeRequestTypes";
import { approvalStatusForOperation } from "../../shared/changeRequestTypes";
import type { DimensionMemberRecord, DimensionRelationshipRecord } from "../../shared/types";
import type { ChangeRequestItemRecord, ChangeRequestRowRecord } from "../db/changeRequestRepository";
import type { Repositories } from "../db/repositories";

/**
 * Maker-checker core: who must go through approval, how a developer's edit is captured as a
 * change-request item, and how an admin decision applies or reverts it.
 */

export const CHANGE_REQUEST_WORKFLOW_DEFINITION_ID = "admin-approval";

export class ChangeRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

/** Admins (checkers) apply changes directly; every other signed-in role is a maker. */
export function isChecker(user: AuthUser | undefined): boolean {
  return user?.role === "admin";
}

export function isMaker(user: AuthUser | undefined): boolean {
  return Boolean(user) && !isChecker(user);
}

export function canEdit(user: AuthUser | undefined): boolean {
  return user?.role === "admin" || user?.role === "author" || user?.role === "reviewer";
}

// --- Snapshots -----------------------------------------------------------------------------

export interface CaptureScope {
  projectId: string;
  /** Dimensions the action may touch; new rows created in these are picked up automatically. */
  dimensionIds: string[];
  /** Every member/relationship row of these dimensions is snapshotted (complex actions). */
  fullDimensionIds?: string[];
  memberIds?: string[];
  /** Members with these keys, and relationships whose parent or child has one of these keys. */
  memberKeys?: Array<{ dimensionId: string; keys: string[] }>;
  relationshipIds?: string[];
}

export interface RowSnapshot {
  members: Map<string, DimensionMemberRecord>;
  relationships: Map<string, DimensionRelationshipRecord>;
  takenAt: string;
}

export async function takeSnapshot(repos: Repositories, scope: CaptureScope): Promise<RowSnapshot> {
  const takenAt = new Date().toISOString();
  const members = new Map<string, DimensionMemberRecord>();
  const relationships = new Map<string, DimensionRelationshipRecord>();
  for (const dimensionId of scope.fullDimensionIds ?? []) {
    for (const member of await repos.members.listAnyByDimension(dimensionId)) members.set(member.id, member);
    for (const relationship of await repos.relationships.listAllByDimension(dimensionId)) relationships.set(relationship.id, relationship);
  }
  for (const member of await repos.members.listAnyByIds(scope.memberIds ?? [])) members.set(member.id, member);
  for (const relationship of await repos.relationships.listAnyByIds(scope.relationshipIds ?? [])) relationships.set(relationship.id, relationship);
  for (const { dimensionId, keys } of scope.memberKeys ?? []) {
    const cleanKeys = keys.filter(Boolean);
    if (cleanKeys.length === 0) continue;
    for (const member of await repos.members.listAnyByKeys(dimensionId, cleanKeys)) members.set(member.id, member);
    for (const relationship of await repos.relationships.listByMemberKeys(dimensionId, cleanKeys)) relationships.set(relationship.id, relationship);
  }
  return { members, relationships, takenAt };
}

async function takeAfterSnapshot(repos: Repositories, scope: CaptureScope, before: RowSnapshot): Promise<RowSnapshot> {
  const members = new Map<string, DimensionMemberRecord>();
  const relationships = new Map<string, DimensionRelationshipRecord>();
  for (const member of await repos.members.listAnyByIds([...before.members.keys()])) members.set(member.id, member);
  for (const relationship of await repos.relationships.listAnyByIds([...before.relationships.keys()])) relationships.set(relationship.id, relationship);
  const dimensionIds = [...new Set([...scope.dimensionIds, ...(scope.fullDimensionIds ?? [])])];
  for (const member of await repos.members.listCreatedSince(dimensionIds, before.takenAt)) members.set(member.id, member);
  for (const relationship of await repos.relationships.listCreatedSince(dimensionIds, before.takenAt)) relationships.set(relationship.id, relationship);
  return { members, relationships, takenAt: new Date().toISOString() };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function memberContent(member: DimensionMemberRecord): string {
  return stableJson([member.memberKey, member.description, member.properties, member.isActive]);
}

export function relationshipContent(relationship: DimensionRelationshipRecord): string {
  return stableJson([
    relationship.parentKey, relationship.childKey, relationship.aggregationWeight, relationship.percentConsol,
    relationship.percentOwnership, relationship.ownershipType, relationship.properties,
    relationship.operation || "", relationship.operationSource || "", relationship.operationNotes || ""
  ]);
}

export interface RowChange {
  kind: ChangeRequestRowKind;
  entityId: string;
  dimensionId: string;
  /** Operation of this single action (before merging with earlier actions in the request). */
  operation: ChangeRequestRowOperation;
  before: ChangeRequestRowSnapshot | null;
  after: ChangeRequestRowSnapshot | null;
  label: string;
}

function memberLabel(member: DimensionMemberRecord): string {
  return member.memberKey;
}

function relationshipLabel(relationship: DimensionRelationshipRecord): string {
  return `${relationship.parentKey || "(root)"} -> ${relationship.childKey}`;
}

/** Compares two snapshots; soft-deleted members and missing rows both count as deletes. */
export function diffSnapshots(before: RowSnapshot, after: RowSnapshot): RowChange[] {
  const changes: RowChange[] = [];
  const memberIds = new Set([...before.members.keys(), ...after.members.keys()]);
  for (const id of memberIds) {
    const was = before.members.get(id);
    const now = after.members.get(id);
    const wasLive = Boolean(was?.isActive);
    const isLive = Boolean(now?.isActive);
    if (!wasLive && !isLive) continue;
    if (!wasLive && isLive) {
      // A soft-deleted member brought back keeps its inactive original so a decline restores it.
      changes.push({ kind: "member", entityId: id, dimensionId: now!.dimensionId, operation: "create", before: was ?? null, after: now!, label: memberLabel(now!) });
    } else if (wasLive && !isLive) {
      changes.push({ kind: "member", entityId: id, dimensionId: was!.dimensionId, operation: "delete", before: was!, after: null, label: memberLabel(was!) });
    } else if (memberContent(was!) !== memberContent(now!)) {
      changes.push({ kind: "member", entityId: id, dimensionId: now!.dimensionId, operation: "update", before: was!, after: now!, label: memberLabel(now!) });
    }
  }
  const relationshipIds = new Set([...before.relationships.keys(), ...after.relationships.keys()]);
  for (const id of relationshipIds) {
    const was = before.relationships.get(id);
    const now = after.relationships.get(id);
    if (!was && now) {
      changes.push({ kind: "relationship", entityId: id, dimensionId: now.dimensionId, operation: "create", before: null, after: now, label: relationshipLabel(now) });
    } else if (was && !now) {
      changes.push({ kind: "relationship", entityId: id, dimensionId: was.dimensionId, operation: "delete", before: was, after: null, label: relationshipLabel(was) });
    } else if (was && now && relationshipContent(was) !== relationshipContent(now)) {
      const operation = was.parentKey !== now.parentKey ? "move" : "update";
      changes.push({ kind: "relationship", entityId: id, dimensionId: now.dimensionId, operation, before: was, after: now, label: relationshipLabel(now) });
    }
  }
  return changes;
}

/** Puts rows back exactly as they were in `before` (used to undo a rejected capture). */
export async function restoreSnapshotRows(repos: Repositories, before: RowSnapshot, changes: RowChange[]): Promise<void> {
  const memberRestores: DimensionMemberRecord[] = [];
  const relationshipRestores: DimensionRelationshipRecord[] = [];
  const createdMembers: string[] = [];
  const createdRelationships: string[] = [];
  for (const change of changes) {
    if (change.kind === "member") {
      const original = before.members.get(change.entityId);
      if (original) memberRestores.push(original);
      else createdMembers.push(change.entityId);
    } else {
      const original = before.relationships.get(change.entityId);
      if (original) relationshipRestores.push(original);
      else createdRelationships.push(change.entityId);
    }
  }
  await repos.relationships.deleteMany(createdRelationships);
  await repos.members.hardDeleteMany(createdMembers);
  await repos.members.replaceRows(memberRestores);
  await repos.relationships.replaceRows(relationshipRestores);
}

// --- Requests -------------------------------------------------------------------------------

export async function getOrCreateDraft(repos: Repositories, projectId: string, user: AuthUser): Promise<ChangeRequestSummary> {
  const draft = await repos.changeRequests.findDraft(projectId, user.id);
  if (draft) return draft;
  return repos.changeRequests.createRequest({
    projectId,
    name: `Change request by ${user.displayName || user.id}`,
    description: "",
    createdBy: user.id
  });
}

function lockMessage(row: ChangeRequestRowRecord): string {
  return `'${row.label}' has a pending change awaiting admin approval (requested by ${row.createdBy}). It can be edited again once that change is approved or declined.`;
}

/**
 * Rejects the action up front when it explicitly targets rows another request (or the admin's own
 * direct edit, for which ownChangeSetId is undefined) must not touch yet.
 */
export async function assertTargetsUnlocked(repos: Repositories, scope: CaptureScope, ownChangeSetId?: string): Promise<void> {
  const explicitIds = [...(scope.memberIds ?? []), ...(scope.relationshipIds ?? [])];
  for (const { dimensionId, keys } of scope.memberKeys ?? []) {
    const cleanKeys = keys.filter(Boolean);
    if (cleanKeys.length === 0) continue;
    explicitIds.push(...(await repos.members.listAnyByKeys(dimensionId, cleanKeys)).map((member) => member.id));
    explicitIds.push(...(await repos.relationships.listByMemberKeys(dimensionId, cleanKeys)).map((relationship) => relationship.id));
  }
  const pending = await repos.changeRequests.listPendingRowsForEntities(explicitIds);
  const blocking = pending.find((row) => row.changeSetId !== ownChangeSetId);
  if (blocking) throw new ChangeRequestError(lockMessage(blocking), 409, "PENDING_APPROVAL");
  const ownDelete = pending.find((row) => row.changeSetId === ownChangeSetId && row.operation === "delete");
  if (ownDelete) {
    throw new ChangeRequestError(`'${ownDelete.label}' is already marked for deletion in your change request. Withdraw that change first.`, 409, "PENDING_DELETE");
  }
}

/** For admin direct edits: any changed row with a pending request must be decided first. */
export async function assertNoPendingRows(repos: Repositories, changes: RowChange[]): Promise<ChangeRequestRowRecord | null> {
  const pending = await repos.changeRequests.listPendingRowsForEntities(changes.map((change) => change.entityId));
  return pending[0] ?? null;
}

export interface CaptureResult {
  request: ChangeRequestSummary;
  item: ChangeRequestItemRecord | null;
  flags: Map<string, ReturnType<typeof approvalStatusForOperation>>;
  changeCount: number;
}

/**
 * Turns the difference between `before` and the current rows into flagged, pending rows of the
 * developer's draft change request. If any changed row is pending in someone else's request, the
 * action is undone and a 409 is thrown.
 */
export async function recordCapturedChanges(
  repos: Repositories,
  input: { scope: CaptureScope; before: RowSnapshot; user: AuthUser; action: string; label: string; dimensionId?: string }
): Promise<CaptureResult> {
  const after = await takeAfterSnapshot(repos, input.scope, input.before);
  const changes = diffSnapshots(input.before, after);
  const request = await getOrCreateDraft(repos, input.scope.projectId, input.user);
  const flags = new Map<string, ReturnType<typeof approvalStatusForOperation>>();
  if (changes.length === 0) return { request, item: null, flags, changeCount: 0 };

  const pending = await repos.changeRequests.listPendingRowsForEntities(changes.map((change) => change.entityId));
  const foreign = pending.find((row) => row.changeSetId !== request.id);
  if (foreign) {
    await restoreSnapshotRows(repos, input.before, changes);
    throw new ChangeRequestError(lockMessage(foreign), 409, "PENDING_APPROVAL");
  }
  const ownByEntity = new Map(pending.map((row) => [`${row.kind}:${row.entityId}`, row]));

  const item = await repos.changeRequests.createItem({
    changeSetId: request.id,
    projectId: input.scope.projectId,
    dimensionId: input.dimensionId ?? (input.scope.dimensionIds.length === 1 ? input.scope.dimensionIds[0] : ""),
    action: input.action,
    label: input.label,
    mode: "in_place",
    createdBy: input.user.id
  });

  const memberRestores: DimensionMemberRecord[] = [];
  const relationshipRestores: DimensionRelationshipRecord[] = [];
  const memberFlags = new Map<string, ChangeRequestRowOperation>();
  const relationshipFlags = new Map<string, ChangeRequestRowOperation>();
  const relationshipOriginalParents = new Map<string, string>();
  const dropMembers: string[] = [];
  const dropRelationships: string[] = [];

  for (const change of changes) {
    const existing = ownByEntity.get(`${change.kind}:${change.entityId}`);
    const earliestBefore = existing ? existing.before : change.before;
    let operation: ChangeRequestRowOperation;
    if (existing?.operation === "create") {
      operation = change.operation === "delete" ? "delete" : "create";
    } else {
      operation = change.operation;
      if (operation !== "delete" && operation !== "create" && change.kind === "relationship" && earliestBefore) {
        operation = (earliestBefore as DimensionRelationshipRecord).parentKey !== (change.after as DimensionRelationshipRecord).parentKey ? "move" : "update";
      }
    }

    // Created and then deleted inside the same request: nothing is left to approve.
    if (existing?.operation === "create" && change.operation === "delete") {
      await repos.changeRequests.deleteRows([existing.id]);
      if (existing.before) {
        if (change.kind === "member") memberRestores.push(existing.before as DimensionMemberRecord);
        else relationshipRestores.push(existing.before as DimensionRelationshipRecord);
      } else if (change.kind === "member") dropMembers.push(change.entityId);
      else dropRelationships.push(change.entityId);
      continue;
    }

    // Edited back to exactly what it was before the request: drop it from the request.
    if (existing && earliestBefore && change.after && operation !== "delete") {
      const same = change.kind === "member"
        ? memberContent(earliestBefore as DimensionMemberRecord) === memberContent(change.after as DimensionMemberRecord)
        : relationshipContent(earliestBefore as DimensionRelationshipRecord) === relationshipContent(change.after as DimensionRelationshipRecord);
      if (same) {
        await repos.changeRequests.deleteRows([existing.id]);
        if (change.kind === "member") await repos.members.setApprovalStatusMany([change.entityId], "approved");
        else {
          await repos.relationships.setApprovalStatusMany([change.entityId], "approved");
          await repos.relationships.setApprovalStatus(change.entityId, "approved", null);
        }
        flags.set(change.entityId, "approved");
        continue;
      }
    }

    let rowId: string;
    if (existing) {
      rowId = existing.id;
      if (existing.operation !== operation || existing.label !== change.label) {
        await repos.changeRequests.updateRow(existing.id, { operation, label: change.label });
      }
    } else {
      rowId = await repos.changeRequests.createRow({
        changeSetId: request.id,
        projectId: input.scope.projectId,
        dimensionId: change.dimensionId,
        kind: change.kind,
        entityId: change.entityId,
        operation,
        label: change.label,
        before: earliestBefore,
        createdBy: input.user.id
      });
    }
    await repos.changeRequests.linkRow(rowId, item.id);

    if (operation === "delete") {
      // Keep the row visible (flagged) until the admin decides; it is removed only on approval.
      const keep = change.before ?? earliestBefore;
      if (keep) {
        if (change.kind === "member") memberRestores.push({ ...(keep as DimensionMemberRecord), isActive: true });
        else relationshipRestores.push(keep as DimensionRelationshipRecord);
      }
    }
    if (change.kind === "member") memberFlags.set(change.entityId, operation);
    else {
      relationshipFlags.set(change.entityId, operation);
      if (operation === "move" && earliestBefore) {
        relationshipOriginalParents.set(change.entityId, (earliestBefore as DimensionRelationshipRecord).parentKey);
      }
    }
  }

  await repos.relationships.deleteMany(dropRelationships);
  await repos.members.hardDeleteMany(dropMembers);
  await repos.members.replaceRows(memberRestores);
  await repos.relationships.replaceRows(relationshipRestores);
  for (const [id, operation] of memberFlags) {
    const status = approvalStatusForOperation(operation);
    await repos.members.setApprovalStatusMany([id], status);
    flags.set(id, status);
  }
  for (const [id, operation] of relationshipFlags) {
    const status = approvalStatusForOperation(operation);
    await repos.relationships.setApprovalStatus(id, status, operation === "move" ? relationshipOriginalParents.get(id) ?? null : null);
    flags.set(id, status);
  }

  const links = await repos.changeRequests.listRowItemLinks(request.id);
  if (!links.some((link) => link.itemId === item.id)) {
    // Everything this action did cancelled out earlier changes; nothing to approve.
    await repos.changeRequests.deleteItems([item.id]);
    await cleanupEmptyItems(repos, request.id);
    return { request, item: null, flags, changeCount: 0 };
  }
  await cleanupEmptyItems(repos, request.id);
  return { request, item, flags, changeCount: changes.length };
}

/** In-place items whose rows all cancelled out are removed so the request only lists real changes. */
async function cleanupEmptyItems(repos: Repositories, changeSetId: string): Promise<void> {
  const items = await repos.changeRequests.listItems(changeSetId);
  const links = await repos.changeRequests.listRowItemLinks(changeSetId);
  const linked = new Set(links.map((link) => link.itemId));
  const empty = items.filter((item) => item.mode === "in_place" && item.status === "pending" && !linked.has(item.id));
  if (empty.length) await repos.changeRequests.deleteItems(empty.map((item) => item.id));
}

export async function recordDeferredOperation(
  repos: Repositories,
  input: {
    projectId: string;
    user: AuthUser;
    kind: string;
    label: string;
    dimensionId?: string;
    payload: Record<string, unknown>;
    blob?: string;
  }
): Promise<{ request: ChangeRequestSummary; item: ChangeRequestItemRecord }> {
  const request = await getOrCreateDraft(repos, input.projectId, input.user);
  const item = await repos.changeRequests.createItem({
    changeSetId: request.id,
    projectId: input.projectId,
    dimensionId: input.dimensionId,
    action: input.kind,
    label: input.label,
    mode: "deferred",
    payload: { ...input.payload, kind: input.kind },
    createdBy: input.user.id
  });
  if (input.blob !== undefined) {
    const payloadId = await repos.changeRequests.savePayload(item.id, input.blob);
    await repos.changeRequests.setItemPayload(item.id, { ...item.payload, payloadId });
  }
  return { request, item: (await repos.changeRequests.getItem(item.id))! };
}

// --- Detail ---------------------------------------------------------------------------------

export async function loadRequestDetail(repos: Repositories, changeSetId: string): Promise<ChangeRequestDetail | null> {
  const request = await repos.changeRequests.getRequest(changeSetId);
  if (!request) return null;
  const [items, rows, links] = await Promise.all([
    repos.changeRequests.listItems(changeSetId),
    repos.changeRequests.listRows(changeSetId),
    repos.changeRequests.listRowItemLinks(changeSetId)
  ]);
  const dimensions = await repos.dimensions.listByProject(request.projectId);
  const dimensionNames = new Map(dimensions.map((dimension) => [dimension.id, dimension.dimensionName]));
  const itemsByRow = new Map<string, string[]>();
  const rowsByItem = new Map<string, string[]>();
  for (const link of links) {
    itemsByRow.set(link.rowId, [...(itemsByRow.get(link.rowId) ?? []), link.itemId]);
    rowsByItem.set(link.itemId, [...(rowsByItem.get(link.itemId) ?? []), link.rowId]);
  }
  const groups = linkedGroups(items.map((item) => item.id), links);

  const liveMembers = new Map((await repos.members.listAnyByIds(rows.filter((row) => row.kind === "member").map((row) => row.entityId))).map((member) => [member.id, member]));
  const liveRelationships = new Map((await repos.relationships.listAnyByIds(rows.filter((row) => row.kind === "relationship").map((row) => row.entityId))).map((rel) => [rel.id, rel]));

  const detailItems: ChangeRequestItem[] = items.map((item) => ({
    ...item,
    dimensionName: dimensionNames.get(item.dimensionId) ?? "",
    linkedItemIds: [...(groups.get(item.id) ?? [item.id])].filter((id) => id !== item.id),
    rowCount: rowsByItem.get(item.id)?.length ?? 0
  }));
  const detailRows: ChangeRequestRow[] = rows.map((row) => {
    const live = row.kind === "member" ? liveMembers.get(row.entityId) : liveRelationships.get(row.entityId);
    return {
      ...row,
      itemId: (itemsByRow.get(row.id) ?? [])[0] ?? "",
      after: row.operation === "delete" ? null : live ?? null
    };
  });
  return { request, items: detailItems, rows: detailRows };
}

/** Items that share a row must be decided together; returns item id -> its whole group. */
export function linkedGroups(itemIds: string[], links: Array<{ rowId: string; itemId: string }>): Map<string, Set<string>> {
  const parent = new Map(itemIds.map((id) => [id, id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    parent.set(id, root);
    return root;
  };
  const firstItemForRow = new Map<string, string>();
  for (const link of links) {
    if (!parent.has(link.itemId)) parent.set(link.itemId, link.itemId);
    const first = firstItemForRow.get(link.rowId);
    if (!first) firstItemForRow.set(link.rowId, link.itemId);
    else parent.set(find(link.itemId), find(first));
  }
  const groups = new Map<string, Set<string>>();
  for (const id of parent.keys()) {
    const root = find(id);
    const set = groups.get(root) ?? new Set<string>();
    set.add(id);
    groups.set(root, set);
  }
  const byItem = new Map<string, Set<string>>();
  for (const set of groups.values()) for (const id of set) byItem.set(id, set);
  return byItem;
}

// --- Approved-only view (what may be exported to OneStream) ----------------------------------

/**
 * Replaces every row that has a pending change with the version from before the request:
 * pending creates disappear, pending updates/moves/deletes show their original content.
 */
export function buildApprovedView(
  members: DimensionMemberRecord[],
  relationships: DimensionRelationshipRecord[],
  pendingRows: Array<Pick<ChangeRequestRowRecord, "kind" | "entityId" | "before">>
): { members: DimensionMemberRecord[]; relationships: DimensionRelationshipRecord[]; pendingCount: number } {
  const pending = new Map(pendingRows.map((row) => [`${row.kind}:${row.entityId}`, row]));
  const approvedMembers: DimensionMemberRecord[] = [];
  for (const member of members) {
    const row = pending.get(`member:${member.id}`);
    if (!row) {
      if (!member.approvalStatus || member.approvalStatus === "approved") approvedMembers.push(member);
      else if (member.approvalStatus !== "pending_create") approvedMembers.push({ ...member, approvalStatus: "approved" });
      continue;
    }
    const original = row.before as DimensionMemberRecord | null;
    if (original && original.isActive !== false) approvedMembers.push({ ...original, approvalStatus: "approved" });
  }
  const approvedRelationships: DimensionRelationshipRecord[] = [];
  for (const relationship of relationships) {
    const row = pending.get(`relationship:${relationship.id}`);
    if (!row) {
      if (relationship.approvalStatus === "pending_create") continue;
      if (relationship.approvalStatus === "pending_move" && relationship.originalParentKey) {
        // Legacy single-edit proposals: the original parent is kept on the row itself.
        approvedRelationships.push({
          ...relationship,
          parentKey: relationship.originalParentKey,
          properties: { ...relationship.properties, Parent: relationship.originalParentKey },
          approvalStatus: "approved",
          originalParentKey: null
        });
        continue;
      }
      approvedRelationships.push(relationship.approvalStatus && relationship.approvalStatus !== "approved"
        ? { ...relationship, approvalStatus: "approved" }
        : relationship);
      continue;
    }
    const original = row.before as DimensionRelationshipRecord | null;
    if (original) approvedRelationships.push({ ...original, approvalStatus: "approved", originalParentKey: null });
  }
  return { members: approvedMembers, relationships: approvedRelationships, pendingCount: pending.size };
}

export async function loadApprovedProjectRows(repos: Repositories, projectId: string): Promise<{
  members: DimensionMemberRecord[];
  relationships: DimensionRelationshipRecord[];
  pendingCount: number;
}> {
  const [members, relationships] = await Promise.all([
    repos.members.listByProject(projectId),
    repos.relationships.listByProject(projectId)
  ]);
  return toApprovedRows(repos, { projectId }, members, relationships);
}

/** Applies buildApprovedView to rows already loaded for a project or a set of dimensions. */
export async function toApprovedRows(
  repos: Repositories,
  scope: { projectId: string } | { dimensionIds: string[] },
  members: DimensionMemberRecord[],
  relationships: DimensionRelationshipRecord[]
): Promise<{ members: DimensionMemberRecord[]; relationships: DimensionRelationshipRecord[]; pendingCount: number }> {
  const pendingRows = "projectId" in scope
    ? await repos.changeRequests.listPendingRowsForProject(scope.projectId)
    : await repos.changeRequests.listPendingRowsForDimensions(scope.dimensionIds);
  const legacyPending = members.filter((m) => m.approvalStatus && m.approvalStatus !== "approved").length
    + relationships.filter((r) => r.approvalStatus && r.approvalStatus !== "approved").length;
  const view = buildApprovedView(members, relationships, pendingRows);
  return { ...view, pendingCount: Math.max(view.pendingCount, legacyPending) };
}
