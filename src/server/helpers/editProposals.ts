import type { Repositories } from "../db/repositories";
import type { DimensionMemberRecord, DimensionRelationshipRecord, DimensionRecord } from "../../shared/types";
import { deleteMembersWithRelationships } from "./memberDelete";
import { deleteRelationshipsByIds } from "./relationshipDelete";

/**
 * Single-step "admin-approval" workflow definition seeded on every DB bootstrap
 * (see src/server/db/database.ts / bootstrapPostgresSchema.ts).
 */
export const EDIT_PROPOSAL_WORKFLOW_DEFINITION_ID = "admin-approval";

export type EditProposalPayload =
  | { entityType: "member"; operation: "create"; entityId?: string; member: Omit<DimensionMemberRecord, "id" | "createdAt" | "updatedAt">; label: string }
  | { entityType: "member"; operation: "delete"; memberIds: string[]; label: string }
  | { entityType: "relationship"; operation: "create"; entityId?: string; relationship: Omit<DimensionRelationshipRecord, "id" | "createdAt" | "updatedAt">; label: string }
  | { entityType: "relationship"; operation: "move"; entityId: string; oldParentKey: string; newParentKey: string; childKey: string; label: string }
  | { entityType: "relationship"; operation: "delete"; relationshipIds: string[]; label: string };

export interface CreateEditProposalInput {
  projectId: string;
  dimension: Pick<DimensionRecord, "id" | "dimensionType" | "dimensionName">;
  payload: EditProposalPayload;
  submittedBy: string;
}

export interface CreateEditProposalResult {
  status: "pending_approval";
  changeSetId: string;
  workflowInstanceId: string;
}

function describeProposal(payload: EditProposalPayload): string {
  if (payload.operation === "move") {
    return `Move: ${payload.label}`;
  }
  const verb = payload.operation === "create" ? "Add" : "Delete";
  const noun = payload.entityType === "member" ? "Member" : "Relationship";
  return `${verb} ${noun}: ${payload.label}`;
}

/**
 * Called when a non-admin proposes a structural member or relationship change.
 * Creates an entry in change_sets and triggers the admin-approval workflow instance.
 */
export async function createEditProposal(
  repos: Repositories,
  input: CreateEditProposalInput
): Promise<CreateEditProposalResult> {
  const { projectId, dimension, payload, submittedBy } = input;

  const definition = await repos.workflows.definitions.get(EDIT_PROPOSAL_WORKFLOW_DEFINITION_ID);
  if (!definition) {
    throw new Error(`Workflow definition "${EDIT_PROPOSAL_WORKFLOW_DEFINITION_ID}" was not found - has the database been bootstrapped?`);
  }

  const changeSet = await repos.changeSets.create({
    projectId,
    dimensionId: dimension.id,
    isEditProposal: true,
    name: describeProposal(payload),
    description: `Proposed ${payload.entityType} ${payload.operation} awaiting admin approval.`,
    status: "draft",
    createdBy: submittedBy,
    items: [
      {
        id: "",
        diffRunId: "",
        dimensionType: dimension.dimensionType,
        dimensionName: dimension.dimensionName,
        targetType: payload.entityType,
        changeType: payload.operation === "create" ? "add" : payload.operation === "move" ? "move" : "delete",
        severity: "info",
        objectKey: payload.label,
        parentKey: payload.operation === "move" ? payload.newParentKey : "",
        childKey: payload.operation === "move" ? payload.childKey : "",
        propertyName: "",
        oldValue: payload.operation === "move" ? payload.oldParentKey : "",
        newValue: payload.operation === "move" ? payload.newParentKey : "",
        details: { payload }
      }
    ]
  });

  const instance = await repos.workflows.instances.create({
    definitionId: definition.id,
    changeSetId: changeSet.id,
    projectId,
    submittedBy
  });

  return { status: "pending_approval", changeSetId: changeSet.id, workflowInstanceId: instance.id };
}

/**
 * Replays the payload stored on a proposal's single change_set_item into the real
 * dimension_members/dimension_relationships tables. Called from workflowEngine.approveStep
 * once the (single-step) admin-approval workflow reaches final approval.
 */
export async function applyApprovedEditProposal(
  repos: Repositories,
  projectId: string,
  changeSetId: string
): Promise<void> {
  const changeSet = await repos.changeSets.get(projectId, changeSetId);
  if (!changeSet || !changeSet.isEditProposal) return;

  const items = await repos.changeSets.listItems(changeSetId);
  const item = items[0];
  if (!item) return;

  const payload = (item.details as { payload?: EditProposalPayload }).payload;
  if (!payload) return;

  let action = "";
  if (payload.entityType === "member") {
    if (payload.operation === "create") {
      if (payload.entityId) {
        await repos.members.setApprovalStatus(payload.entityId, "approved");
      } else {
        const found = await repos.members.findByProjectMemberKey(projectId, payload.member.memberKey);
        for (const m of found) {
          if (m.dimensionId === changeSet.dimensionId) {
            await repos.members.setApprovalStatus(m.id, "approved");
          }
        }
      }
      action = "member.approveCreate";
    } else {
      await deleteMembersWithRelationships(repos, changeSet.dimensionId, payload.memberIds);
      action = "member.delete";
    }
  } else {
    if (payload.operation === "create") {
      if (payload.entityId) {
        await repos.relationships.setApprovalStatus(payload.entityId, "approved");
      } else {
        const rels = await repos.relationships.listByDimension(changeSet.dimensionId);
        const match = rels.find(
          (r) => r.parentKey === payload.relationship.parentKey && r.childKey === payload.relationship.childKey
        );
        if (match) {
          await repos.relationships.setApprovalStatus(match.id, "approved");
        }
      }
      action = "relationship.approveCreate";
    } else if (payload.operation === "move") {
      await repos.relationships.setApprovalStatus(payload.entityId, "approved", null);
      action = "relationship.approveMove";
    } else {
      await deleteRelationshipsByIds(repos, changeSet.dimensionId, payload.relationshipIds);
      action = "relationship.delete";
    }
  }

  await repos.audit.record({
    projectId,
    action,
    entityType: payload.entityType,
    entityId: changeSetId,
    after: { appliedFromProposal: changeSetId, payload }
  });
}

/**
 * Reverts in-place staged changes when an admin rejects a proposed edit.
 * Called from workflowEngine.rejectWorkflow.
 */
export async function rollbackRejectedEditProposal(
  repos: Repositories,
  projectId: string,
  changeSetId: string
): Promise<void> {
  const changeSet = await repos.changeSets.get(projectId, changeSetId);
  if (!changeSet || !changeSet.isEditProposal) return;

  const items = await repos.changeSets.listItems(changeSetId);
  const item = items[0];
  if (!item) return;

  const payload = (item.details as { payload?: EditProposalPayload }).payload;
  if (!payload) return;

  let action = "";
  if (payload.entityType === "member") {
    if (payload.operation === "create") {
      if (payload.entityId) {
        await repos.members.hardDelete(payload.entityId);
      } else {
        const found = await repos.members.findByProjectMemberKey(projectId, payload.member.memberKey);
        for (const m of found) {
          if (m.dimensionId === changeSet.dimensionId && m.approvalStatus === "pending_create") {
            await repos.members.hardDelete(m.id);
          }
        }
      }
      action = "member.rejectCreate";
    } else {
      for (const id of payload.memberIds) {
        await repos.members.setApprovalStatus(id, "approved");
      }
      action = "member.rejectDelete";
    }
  } else {
    if (payload.operation === "create") {
      if (payload.entityId) {
        await repos.relationships.delete(payload.entityId);
      } else {
        const rels = await repos.relationships.listByDimension(changeSet.dimensionId);
        const match = rels.find(
          (r) =>
            r.parentKey === payload.relationship.parentKey &&
            r.childKey === payload.relationship.childKey &&
            r.approvalStatus === "pending_create"
        );
        if (match) {
          await repos.relationships.delete(match.id);
        }
      }
      action = "relationship.rejectCreate";
    } else if (payload.operation === "move") {
      const rel = await repos.relationships.getById(payload.entityId);
      if (rel) {
        await repos.relationships.update(payload.entityId, {
          parentKey: payload.oldParentKey,
          childKey: payload.childKey,
          properties: { ...rel.properties, Parent: payload.oldParentKey },
          approvalStatus: "approved",
          originalParentKey: null
        });
      }
      action = "relationship.rejectMove";
    } else {
      for (const id of payload.relationshipIds) {
        await repos.relationships.setApprovalStatus(id, "approved");
      }
      action = "relationship.rejectDelete";
    }
  }

  await repos.audit.record({
    projectId,
    action,
    entityType: payload.entityType,
    entityId: changeSetId,
    after: { rolledBackFromProposal: changeSetId, payload }
  });
}
