import { Router } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import { getDimensionSchema } from "../../shared/dimensionSchemas";
import { parseExportLoadMode, planRelationshipLoadMode } from "../../shared/relationshipOperations";
import { relationshipDefaultsToProperties, relationshipPropertiesToDefaults } from "../../shared/relationshipDefaults";
import type { ProjectMetadataState } from "../../shared/types";
import type { FilterCondition } from "../../shared/structuredSearch";
import type { Repositories } from "../db/repositories";
import { deleteDimension } from "../helpers/dimensionDelete";
import { deleteMembersWithRelationships } from "../helpers/memberDelete";
import { deleteRelationshipsByIds } from "../helpers/relationshipDelete";
import { deleteLeafNode, deleteParentKeepChildren, deleteParentWithChildren, undoHierarchyNodeDelete } from "../helpers/hierarchyNodeDelete";
import { loadProjectState } from "../helpers/projectState";
import { validateMemberKey } from "../../shared/memberKeyValidation";
import { nextSortOrderForDimensionType } from "../../shared/dimensionTypeOrder";
import { createDimensionWithBlueprint } from "../projectBlueprints";
import type { DimensionType } from "../../shared/types";
import { revalidateDimension } from "../helpers/runValidation";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { ChangeRequestError, isMaker, type CaptureScope } from "../approval/changeRequestService";
import { withdrawItems } from "../approval/changeRequestDecisions";
import { registerDeferredOperation } from "../approval/deferredOperations";
import type { Request } from "express";

type RouterDeps = { repos: Repositories; config: AppConfig; getAI?: unknown };

const DIMENSION_UPDATE_FIELDS = ["dimensionName", "description", "accessGroup", "maintenanceGroup", "inheritedDimension", "metadata"] as const;

function pickDimensionChanges(body: unknown): Record<string, unknown> {
  const source = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const changes: Record<string, unknown> = {};
  for (const field of DIMENSION_UPDATE_FIELDS) {
    if (source[field] !== undefined) changes[field] = source[field];
  }
  return changes;
}

export async function updateDimensionRecord(repos: Repositories, projectId: string, dimensionId: string, changes: Record<string, unknown>): Promise<void> {
  await repos.dimensions.update(dimensionId, changes);
  await repos.audit.record({ projectId, action: "dimension.update", entityType: "dimension", entityId: dimensionId, after: changes });
}

export async function createDimensionRecord(repos: Repositories, config: AppConfig, projectId: string, dimensionType: DimensionType, dimensionName?: string) {
  const existingDimensions = await repos.dimensions.listByProject(projectId);
  const sortOrder = nextSortOrderForDimensionType(dimensionType, existingDimensions);
  const dimension = await createDimensionWithBlueprint(repos, config, projectId, dimensionType, sortOrder, { dimensionName });
  await repos.audit.record({
    projectId,
    action: "dimension.create",
    entityType: "dimension",
    entityId: dimension.id,
    after: { dimensionType: dimension.dimensionType, dimensionName: dimension.dimensionName, source: "blueprint" }
  });
  return dimension;
}

export async function deleteDimensionRecord(repos: Repositories, projectId: string, dimensionId: string) {
  const result = await deleteDimension(repos, dimensionId);
  if (!result) return null;
  await repos.audit.record({
    projectId,
    action: "dimension.delete",
    entityType: "dimension",
    entityId: dimensionId,
    before: {
      dimensionType: result.dimensionType,
      dimensionName: result.dimensionName,
      membersRemoved: result.membersRemoved,
      relationshipsRemoved: result.relationshipsRemoved
    }
  });
  return result;
}

registerDeferredOperation("dimension.update", async ({ repos, item, payload }) => {
  const dimensionId = String(payload.dimensionId ?? "");
  if (!(await repos.dimensions.get(dimensionId))) throw new Error("The dimension no longer exists");
  await updateDimensionRecord(repos, item.projectId, dimensionId, (payload.changes ?? {}) as Record<string, unknown>);
});

registerDeferredOperation("dimension.create", async ({ repos, config, item, payload }) => {
  await createDimensionRecord(repos, config, item.projectId, String(payload.dimensionType) as DimensionType, payload.dimensionName ? String(payload.dimensionName) : undefined);
});

registerDeferredOperation("dimension.delete", async ({ repos, item, payload }) => {
  const dimensionId = String(payload.dimensionId ?? "");
  const others = (await repos.changeRequests.listPendingRowsForDimensions([dimensionId])).filter((row) => row.changeSetId !== item.changeSetId);
  if (others.length > 0) throw new Error(`${others.length} other pending change(s) exist in this dimension; decide those first`);
  if (!(await deleteDimensionRecord(repos, item.projectId, dimensionId))) throw new Error("The dimension no longer exists");
});

function params(req: Request): Record<string, string> {
  return req.params as Record<string, string>;
}

export function createDimensionsRouter({ repos, config }: RouterDeps): Router {
  const router = Router({ mergeParams: true });
  const approval = createApprovalMiddleware(repos, config);

  async function memberScope(req: Request, memberIds: string[], dimensionId?: string): Promise<CaptureScope | null> {
    const members = await repos.members.listAnyByIds(memberIds);
    const dimension = dimensionId ?? members[0]?.dimensionId;
    if (!dimension) return null;
    return {
      projectId: params(req).projectId,
      dimensionIds: [dimension],
      memberIds,
      memberKeys: [{ dimensionId: dimension, keys: members.map((member) => member.memberKey) }]
    };
  }

  async function relationshipScope(req: Request, relationshipIds: string[], dimensionId?: string): Promise<CaptureScope | null> {
    const relationships = await repos.relationships.listAnyByIds(relationshipIds);
    const dimension = dimensionId ?? relationships[0]?.dimensionId;
    if (!dimension) return null;
    return { projectId: params(req).projectId, dimensionIds: [dimension], relationshipIds };
  }

  function dimensionScope(req: Request, full: boolean): CaptureScope {
    const dimensionId = params(req).dimensionId;
    return { projectId: params(req).projectId, dimensionIds: [dimensionId], ...(full ? { fullDimensionIds: [dimensionId] } : {}) };
  }

  async function dimensionLabel(dimensionId: string): Promise<string> {
    return (await repos.dimensions.get(dimensionId))?.dimensionName ?? dimensionId;
  }

  router.get("/dimensions", async (req, res) => {
    res.json(await repos.dimensions.listByProject((req.params as Record<string, string>).projectId));
  });

  router.get("/members/search", async (req, res) => {
    const projectId = (req.params as Record<string, string>).projectId;
    const q = String((req.query.q as string) ?? "").trim();
    if (q.length < 2) {
      return res.json({ results: [], hasMore: false });
    }
    const rawLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
    const rows = await repos.members.searchMembers(projectId, q, limit + 1);
    const hasMore = rows.length > limit;
    res.json({ results: hasMore ? rows.slice(0, limit) : rows, hasMore });
  });

  router.post("/structured-search", async (req, res) => {
    const projectId = (req.params as Record<string, string>).projectId;
    const rawConditions = Array.isArray(req.body?.conditions) ? req.body.conditions : [];
    const conditions: FilterCondition[] = rawConditions
      .filter((c: unknown): c is FilterCondition =>
        !!c && typeof c === "object" &&
        typeof (c as FilterCondition).fieldKey === "string" &&
        typeof (c as FilterCondition).op === "string" &&
        ((c as FilterCondition).target === "member" || (c as FilterCondition).target === "relationship"))
      .map((c: FilterCondition) => ({ target: c.target, fieldKey: c.fieldKey, op: c.op, value: String(c.value ?? "") }));
    if (conditions.length === 0) {
      return res.json({ members: [], membersHasMore: false, relationships: [], relationshipsHasMore: false });
    }
    const rawLimit = Number.parseInt(String(req.body?.limit ?? "50"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;

    const memberConditions = conditions.filter((c) => c.target === "member");
    const relationshipConditions = conditions.filter((c) => c.target === "relationship");

    const members = memberConditions.length
      ? await repos.members.structuredSearch(projectId, memberConditions, limit + 1)
      : [];
    const relationships = relationshipConditions.length
      ? await repos.relationships.structuredSearch(projectId, relationshipConditions, limit + 1)
      : [];

    const membersHasMore = members.length > limit;
    const relationshipsHasMore = relationships.length > limit;
    res.json({
      members: membersHasMore ? members.slice(0, limit) : members,
      membersHasMore,
      relationships: relationshipsHasMore ? relationships.slice(0, limit) : relationships,
      relationshipsHasMore,
    });
  });

  router.get("/field-values", async (req, res) => {
    const projectId = (req.params as Record<string, string>).projectId;
    const target = String(req.query.target ?? "member");
    const field = String(req.query.field ?? "");
    const prefix = String(req.query.q ?? "");
    if (!field || (target !== "member" && target !== "relationship")) {
      return res.json({ values: [] });
    }
    const rawLimit = Number.parseInt(String(req.query.limit ?? "20"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 20;
    const values = target === "member"
      ? await repos.members.distinctFieldValues(projectId, field, prefix, limit)
      : await repos.relationships.distinctFieldValues(projectId, field, prefix, limit);
    res.json({ values });
  });

  router.patch("/dimensions/:dimensionId", approval.defer({
    kind: "dimension.update",
    projectId: (req) => params(req).projectId,
    dimensionId: (req) => params(req).dimensionId,
    label: async (req) => `Update dimension ${await dimensionLabel(params(req).dimensionId)}`,
    payload: (req) => ({ dimensionId: params(req).dimensionId, changes: pickDimensionChanges(req.body) })
  }), async (req, res) => {
    await updateDimensionRecord(repos, params(req).projectId, params(req).dimensionId, pickDimensionChanges(req.body));
    res.json({ ok: true });
  });

  router.post("/dimensions", approval.defer({
    kind: "dimension.create",
    projectId: (req) => params(req).projectId,
    label: (req) => `Add dimension ${String(req.body?.dimensionName ?? "").trim() || String(req.body?.dimensionType ?? "")}`,
    payload: (req) => {
      const dimensionType = String(req.body?.dimensionType ?? "") as DimensionType;
      if (!config.dimensions.enabledTypes.includes(dimensionType)) {
        throw new ChangeRequestError(`Unsupported dimension type '${dimensionType}'.`, 400, "INVALID_INPUT");
      }
      const dimensionName = typeof req.body?.dimensionName === "string" && req.body.dimensionName.trim() ? req.body.dimensionName.trim() : undefined;
      return { dimensionType, dimensionName };
    }
  }), async (req, res) => {
    const projectId = params(req).projectId;
    const project = await repos.projects.get(projectId);
    if (!project) return res.status(404).json({ error: "project not found" });

    const dimensionType = String(req.body.dimensionType ?? "") as DimensionType;
    if (!config.dimensions.enabledTypes.includes(dimensionType)) {
      return res.status(400).json({ error: `Unsupported dimension type '${dimensionType}'.` });
    }

    const dimensionName =
      typeof req.body.dimensionName === "string" && req.body.dimensionName.trim()
        ? req.body.dimensionName.trim()
        : undefined;
    const dimension = await createDimensionRecord(repos, config, projectId, dimensionType, dimensionName);
    res.status(201).json(dimension);
  });

  router.delete("/dimensions/:dimensionId", approval.defer({
    kind: "dimension.delete",
    projectId: (req) => params(req).projectId,
    dimensionId: (req) => params(req).dimensionId,
    label: async (req) => `Delete dimension ${await dimensionLabel(params(req).dimensionId)}`,
    payload: (req) => ({ dimensionId: params(req).dimensionId })
  }), async (req, res) => {
    const projectId = params(req).projectId;
    const dimensionId = params(req).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension || dimension.projectId !== projectId) {
      return res.status(404).json({ error: "dimension not found" });
    }
    const pending = await repos.changeRequests.listPendingRowsForDimensions([dimensionId]);
    if (pending.length > 0) {
      return res.status(409).json({ error: `This dimension has ${pending.length} pending change(s) awaiting approval. Decide those first.`, code: "PENDING_APPROVAL" });
    }

    const result = await deleteDimensionRecord(repos, projectId, dimensionId);
    if (!result) return res.status(404).json({ error: "dimension not found" });
    res.json(result);
  });

  router.get("/dimensions/:dimensionId/members", async (req, res) => {
    const idsParam = typeof req.query.ids === "string" ? req.query.ids.trim() : "";
    if (idsParam) {
      const ids = idsParam.split(",").map(id => id.trim()).filter(Boolean);
      const rows = await repos.members.listByIds((req.params as Record<string, string>).dimensionId, ids);
      return res.json({ rows, total: rows.length });
    }
    const offset = Math.max(0, Number(req.query.offset ?? 0));
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 200)));
    res.json({
      rows: await repos.members.listByDimension((req.params as Record<string, string>).dimensionId, { offset, limit }),
      total: await repos.members.countByDimension((req.params as Record<string, string>).dimensionId)
    });
  });

  router.post("/dimensions/:dimensionId/members", approval.capture({
    action: "member.create",
    label: (req) => `Add member ${String(req.body?.memberKey ?? "").trim() || "(new member)"}`,
    scope: (req) => dimensionScope(req, false)
  }), async (req, res) => {
    const dimension = await repos.dimensions.get((req.params as Record<string, string>).dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const schema = getDimensionSchema(dimension.dimensionType);
    const properties = req.body.properties ?? {};
    
    // Automatically merge enabled member property defaults
    try {
      const defaults = await repos.propertyDefaults.listDisplayRows(dimension.projectId, dimension.dimensionType);
      const memberDefaults = defaults.filter((d) => d.targetLevel === "member" && d.enabled);
      for (const d of memberDefaults) {
        if (properties[d.propertyName] === undefined || properties[d.propertyName] === "") {
          properties[d.propertyName] = d.defaultValue;
        }
      }
    } catch (e) {
      // Fallback silently if any error fetching defaults
    }

    let memberKey = String(req.body.memberKey ?? properties[schema.memberKeyField] ?? "").trim();
    if (!memberKey) {
      const existingMembers = await repos.members.listByDimension(dimension.id);
      const existingKeys = new Set(existingMembers.map((m) => m.memberKey));
      let idx = 1;
      while (existingKeys.has(`NewMember_${idx}`)) {
        idx += 1;
      }
      memberKey = `NewMember_${idx}`;
      if (!properties[schema.memberKeyField]) {
        properties[schema.memberKeyField] = memberKey;
      }
    }
    const keyError = validateMemberKey(memberKey, config.validation.oneStreamProfile);
    if (keyError) return res.status(400).json({ error: keyError });

    const memberPayload = {
      dimensionId: dimension.id,
      memberKey,
      description: String(properties.Description ?? ""),
      properties,
      rowOrder: 1,
      sourceRowNumber: 0,
      isActive: true
    };

    // Shift existing member orders down, then insert new member at the top (rowOrder: 1)
    try {
      await repos.members.shiftOrders(dimension.id);
    } catch (e) {
      // Ignore fallback
    }

    const member = await repos.members.create({
      ...memberPayload,
      approvalStatus: "approved"
    });

    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "member.create",
      entityType: "member",
      entityId: member.id,
      after: member
    });

    res.status(201).json(member);
  });

  router.patch("/members/:memberId", approval.capture({
    action: "member.update",
    label: async (req) => {
      const member = await repos.members.getById(params(req).memberId);
      const newKey = typeof req.body?.memberKey === "string" ? req.body.memberKey.trim() : "";
      if (member && newKey && newKey !== member.memberKey) return `Rename member ${member.memberKey} to ${newKey}`;
      return `Edit member ${member?.memberKey ?? params(req).memberId}`;
    },
    scope: (req) => memberScope(req, [params(req).memberId])
  }), async (req, res) => {
    try {
      const memberKey = req.body.memberKey;
      const properties = req.body.properties;
      if (!memberKey && !properties && req.body.description === undefined) {
        return res.status(400).json({ error: "Provide memberKey, properties, or description to update" });
      }

      const existing = await repos.members.getById((req.params as Record<string, string>).memberId);
      if (!existing) return res.status(404).json({ error: "Member not found" });

      const finalKey = memberKey ?? existing.memberKey;
      const keyError = validateMemberKey(finalKey, config.validation.oneStreamProfile);
      if (keyError) return res.status(400).json({ error: keyError });
      const finalProps = properties ?? { ...existing.properties };
      if (req.body.description !== undefined) {
        finalProps.Description = req.body.description;
      }
      // Keep the member-name property copy (used by the XLSX export) in step with a rename.
      if (finalKey !== existing.memberKey) {
        const dimension = await repos.dimensions.get(existing.dimensionId);
        const keyField = dimension ? getDimensionSchema(dimension.dimensionType).memberKeyField : "Member";
        if (finalProps[keyField] === undefined || finalProps[keyField] === existing.memberKey) finalProps[keyField] = finalKey;
      }
      await repos.members.update((req.params as Record<string, string>).memberId, { memberKey: finalKey, properties: finalProps });

      // Re-check the dimension when the key changed or the member was flagged, so a fixed error
      // (e.g. a restricted character) clears immediately instead of blocking export until the
      // next full validation. Plain property edits on clean members skip this.
      const projectId = (req.params as Record<string, string>).projectId;
      const keyChanged = finalKey !== existing.memberKey;
      const shouldRevalidate = keyChanged || (await repos.issues.listByProject(projectId)).some((issue) => issue.entityId === existing.id);
      const issues = shouldRevalidate ? await revalidateDimension(repos, config, projectId, existing.dimensionId) : undefined;

      await repos.audit.record({
        projectId: (req.params as Record<string, string>).projectId,
        action: "member.update",
        entityType: "member",
        entityId: (req.params as Record<string, string>).memberId,
        before: existing,
        after: req.body
      });

      const updated = await repos.members.getById((req.params as Record<string, string>).memberId);
      res.json({
        ...(updated ?? { id: (req.params as Record<string, string>).memberId, memberKey: finalKey, properties: finalProps }),
        ...(issues ? { issues } : {})
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Update failed" });
    }
  });

  router.delete("/members/:memberId", approval.capture({
    action: "member.delete",
    label: async (req) => `Delete member ${(await repos.members.getById(params(req).memberId))?.memberKey ?? params(req).memberId}`,
    scope: (req) => memberScope(req, [params(req).memberId])
  }), async (req, res) => {
    const member = await repos.members.getById((req.params as Record<string, string>).memberId);
    if (!member) return res.status(404).json({ error: "Member not found" });

    const result = await deleteMembersWithRelationships(repos, member.dimensionId, [member.id]);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "member.delete",
      entityType: "member",
      entityId: member.id,
      before: { memberKey: member.memberKey, ...member },
      after: { memberKey: member.memberKey, ...result }
    });
    res.json({ ok: true, ...result });
  });

  router.post("/dimensions/:dimensionId/members/bulk-delete", approval.capture({
    action: "member.bulkDelete",
    label: (req) => `Delete ${stringIds(req.body?.memberIds).length} member(s)`,
    scope: (req) => memberScope(req, stringIds(req.body?.memberIds), params(req).dimensionId)
  }), async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const memberIds = stringIds(req.body.memberIds);
    if (memberIds.length === 0) {
      return res.status(400).json({ error: "memberIds array is required" });
    }

    const result = await deleteMembersWithRelationships(repos, dimensionId, memberIds);
    const keys = result.memberKeys && result.memberKeys.length > 0 ? result.memberKeys : [];
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "member.bulkDelete",
      entityType: "dimension",
      entityId: dimensionId,
      before: { memberKeys: keys, memberIds },
      after: { memberIds, memberKeys: keys, ...result }
    });
    res.json(result);
  });

  router.get("/dimensions/:dimensionId/relationships", async (req, res) => {
    const idsParam = typeof req.query.ids === "string" ? req.query.ids.trim() : "";
    if (idsParam) {
      const ids = idsParam.split(",").map(id => id.trim()).filter(Boolean);
      const rows = await repos.relationships.listByIds((req.params as Record<string, string>).dimensionId, ids);
      return res.json({ rows, total: rows.length });
    }
    const offset = Math.max(0, Number(req.query.offset ?? 0));
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit ?? 200)));
    res.json({
      rows: await repos.relationships.listByDimension((req.params as Record<string, string>).dimensionId, { offset, limit }),
      total: await repos.relationships.countByDimension((req.params as Record<string, string>).dimensionId)
    });
  });

  router.post("/dimensions/:dimensionId/relationships", approval.capture({
    action: "relationship.create",
    label: (req) => `Add ${String(req.body?.childKey ?? req.body?.properties?.Child ?? "").trim()} under ${String(req.body?.parentKey ?? req.body?.properties?.Parent ?? "").trim() || "(root)"}`,
    scope: (req) => dimensionScope(req, false)
  }), async (req, res) => {
    const dimension = await repos.dimensions.get((req.params as Record<string, string>).dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const schema = getDimensionSchema(dimension.dimensionType);
    const supportedRelationshipFields = new Set(schema.relationshipFields.map((field) => field.name));
    const relationshipDefaults = resolveRelationshipDefaults(dimension, config);
    const relationshipPropertyValues = relationshipPropertiesToDefaults(req.body.properties ?? {}, supportedRelationshipFields);
    const relationshipValues = {
      ...relationshipDefaults,
      ...relationshipPropertyValues,
      aggregationWeight: req.body.aggregationWeight ?? relationshipPropertyValues.aggregationWeight ?? relationshipDefaults.aggregationWeight,
      percentConsol: req.body.percentConsol ?? relationshipPropertyValues.percentConsol ?? relationshipDefaults.percentConsol,
      percentOwnership: req.body.percentOwnership ?? relationshipPropertyValues.percentOwnership ?? relationshipDefaults.percentOwnership,
      ownershipType: req.body.ownershipType ?? relationshipPropertyValues.ownershipType ?? relationshipDefaults.ownershipType
    };
    const parentKey = String(req.body.parentKey ?? req.body.properties?.Parent ?? "").trim();
    const childKey = String(req.body.childKey ?? req.body.properties?.Child ?? "").trim();

    if (parentKey || childKey) {
      const existingMembers = await repos.members.listAllByDimension(dimension.id);
      const memberKeys = new Set(existingMembers.map((m) => m.memberKey.trim().toLowerCase()));

      if (parentKey && !memberKeys.has(parentKey.toLowerCase())) {
        return res.status(400).json({ error: `Parent member '${parentKey}' does not exist in the members list of this dimension.` });
      }
      if (childKey && !memberKeys.has(childKey.toLowerCase())) {
        return res.status(400).json({ error: `Child member '${childKey}' does not exist in the members list of this dimension.` });
      }
    }

    const properties = {
      ...(req.body.properties ?? {}),
      ...relationshipDefaultsToProperties(relationshipValues, supportedRelationshipFields),
      Parent: parentKey,
      Child: childKey
    };

    const relationshipPayload = {
      dimensionId: dimension.id,
      parentKey,
      childKey,
      aggregationWeight: relationshipValues.aggregationWeight ?? null,
      percentConsol: relationshipValues.percentConsol ?? null,
      percentOwnership: relationshipValues.percentOwnership ?? null,
      ownershipType: String(relationshipValues.ownershipType ?? ""),
      properties,
      rowOrder: 1,
      sourceRowNumber: 0
    };

    // Shift existing relationship orders down, then insert new relationship at the top (rowOrder: 1)
    try {
      await repos.relationships.shiftOrders(dimension.id);
    } catch (e) {
      // Ignore fallback
    }

    const relationship = await repos.relationships.create({
      ...relationshipPayload,
      approvalStatus: "approved"
    });

    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "relationship.create",
      entityType: "relationship",
      entityId: relationship.id,
      after: relationship
    });

    res.status(201).json(relationship);
  });

  router.patch("/relationships/:relationshipId", approval.capture({
    action: "relationship.update",
    label: async (req) => {
      const relationship = await repos.relationships.getById(params(req).relationshipId);
      if (!relationship) return "Edit relationship";
      const newParent = req.body?.parentKey !== undefined ? String(req.body.parentKey).trim() : undefined;
      if (newParent !== undefined && newParent !== relationship.parentKey) {
        return `Move ${relationship.childKey} from ${relationship.parentKey || "(root)"} to ${newParent || "(root)"}`;
      }
      return `Edit relationship ${relationship.parentKey || "(root)"} -> ${relationship.childKey}`;
    },
    scope: (req) => relationshipScope(req, [params(req).relationshipId])
  }), async (req, res) => {
    const relationshipId = (req.params as Record<string, string>).relationshipId;
    const relationship = await repos.relationships.getById(relationshipId);
    if (!relationship) return res.status(404).json({ error: "relationship not found" });

    const parentKey = req.body.parentKey !== undefined ? String(req.body.parentKey).trim() : undefined;
    const childKey = req.body.childKey !== undefined ? String(req.body.childKey).trim() : undefined;
    const properties = req.body.properties;

    let parentKeyToCheck = parentKey;
    if (parentKeyToCheck === undefined && properties && properties.Parent !== undefined) {
      parentKeyToCheck = String(properties.Parent).trim();
    }
    let childKeyToCheck = childKey;
    if (childKeyToCheck === undefined && properties && properties.Child !== undefined) {
      childKeyToCheck = String(properties.Child).trim();
    }

    if (parentKeyToCheck || childKeyToCheck) {
      const existingMembers = await repos.members.listAllByDimension(relationship.dimensionId);
      const memberKeys = new Set(existingMembers.map((m) => m.memberKey.trim().toLowerCase()));

      if (parentKeyToCheck && !memberKeys.has(parentKeyToCheck.toLowerCase())) {
        return res.status(400).json({ error: `Parent member '${parentKeyToCheck}' does not exist in the members list of this dimension.` });
      }
      if (childKeyToCheck && !memberKeys.has(childKeyToCheck.toLowerCase())) {
        return res.status(400).json({ error: `Child member '${childKeyToCheck}' does not exist in the members list of this dimension.` });
      }
    }

    await repos.relationships.update(relationshipId, {
      parentKey: parentKeyToCheck ?? relationship.parentKey,
      childKey: childKeyToCheck ?? relationship.childKey,
      properties: req.body.properties ?? relationship.properties,
      operation: req.body.operation,
      operationSource: req.body.operationSource,
      operationNotes: req.body.operationNotes
    });
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "relationship.update",
      entityType: "relationship",
      entityId: relationshipId,
      before: relationship,
      after: req.body
    });
    res.json({ ok: true });
  });

  router.delete("/relationships/:relationshipId", approval.capture({
    action: "relationship.delete",
    label: async (req) => {
      const relationship = await repos.relationships.getById(params(req).relationshipId);
      return relationship ? `Remove ${relationship.childKey} from ${relationship.parentKey || "(root)"}` : "Remove relationship";
    },
    scope: (req) => relationshipScope(req, [params(req).relationshipId])
  }), async (req, res) => {
    const relationship = await repos.relationships.getById((req.params as Record<string, string>).relationshipId);
    if (!relationship) {
      return res.status(404).json({ error: "Relationship not found" });
    }

    const result = await deleteRelationshipsByIds(repos, relationship.dimensionId, [relationship.id]);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "relationship.delete",
      entityType: "relationship",
      entityId: relationship.id,
      before: relationship,
      after: result
    });
    res.json({ ok: true, ...result });
  });

  router.post("/dimensions/:dimensionId/relationships/bulk-delete", approval.capture({
    action: "relationship.bulkDelete",
    label: (req) => `Remove ${stringIds(req.body?.relationshipIds).length} relationship(s)`,
    scope: (req) => relationshipScope(req, stringIds(req.body?.relationshipIds), params(req).dimensionId)
  }), async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const relationshipIds = stringIds(req.body.relationshipIds);
    if (relationshipIds.length === 0) {
      return res.status(400).json({ error: "relationshipIds array is required" });
    }
    const existingRels = await repos.relationships.listByDimension(dimensionId);
    const deletedRels = existingRels
      .filter((r) => relationshipIds.includes(r.id))
      .map((r) => `"${r.parentKey}" → "${r.childKey}"`);

    const result = await deleteRelationshipsByIds(repos, dimensionId, relationshipIds);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "relationship.bulkDelete",
      entityType: "dimension",
      entityId: dimensionId,
      before: { relationships: deletedRels },
      after: { relationshipIds, relationships: deletedRels, ...result }
    });
    res.json(result);
  });

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-leaf", approval.capture({
    action: "hierarchy.deleteLeaf",
    label: (req) => `Delete ${String(req.body?.memberKey ?? "").trim()} from the hierarchy`,
    scope: (req) => dimensionScope(req, true)
  }), async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const memberKey = String(req.body.memberKey ?? "").trim();
    if (!memberKey) return res.status(400).json({ error: "memberKey is required" });
    const parentKey = req.body.parentKey ? String(req.body.parentKey).trim() : null;
    const result = await deleteLeafNode(repos, dimensionId, memberKey, parentKey);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "hierarchy.deleteLeaf",
      entityType: "member",
      entityId: memberKey,
      before: { memberKey, parentKey },
      after: result
    });
    res.json({ ok: true, ...result });
  });

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-parent", approval.capture({
    action: "hierarchy.deleteParentKeepChildren",
    label: (req) => `Delete parent ${String(req.body?.memberKey ?? "").trim()} (children move up)`,
    scope: (req) => dimensionScope(req, true)
  }), async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const memberKey = String(req.body.memberKey ?? "").trim();
    if (!memberKey) return res.status(400).json({ error: "memberKey is required" });
    const parentKey = req.body.parentKey ? String(req.body.parentKey).trim() : null;
    const result = await deleteParentKeepChildren(repos, dimensionId, memberKey, parentKey);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "hierarchy.deleteParentKeepChildren",
      entityType: "member",
      entityId: memberKey,
      before: { memberKey, parentKey },
      after: result
    });
    res.json({ ok: true, ...result });
  });

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-parent-cascade", approval.capture({
    action: "hierarchy.deleteParentWithChildren",
    label: (req) => `Delete ${String(req.body?.memberKey ?? "").trim()} and everything below it`,
    scope: (req) => dimensionScope(req, true)
  }), async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const memberKey = String(req.body.memberKey ?? "").trim();
    if (!memberKey) return res.status(400).json({ error: "memberKey is required" });
    const result = await deleteParentWithChildren(repos, dimensionId, memberKey);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "hierarchy.deleteParentWithChildren",
      entityType: "member",
      entityId: memberKey,
      before: { memberKey },
      after: result
    });
    res.json({ ok: true, ...result });
  });

  router.post("/dimensions/:dimensionId/hierarchy-node/undo", async (req, res, next) => {
    // For a developer the delete is only a pending change; undoing it means withdrawing it from
    // the change request (the rows were never really removed).
    if (!isMaker(req.user)) return next();
    const itemId = typeof req.body?.changeRequestItemId === "string" ? req.body.changeRequestItemId : "";
    const item = itemId ? await repos.changeRequests.getItem(itemId) : null;
    if (!item || item.createdBy !== req.user!.id) {
      return res.status(409).json({ error: "Withdraw this change from your change request to undo it.", code: "USE_WITHDRAW" });
    }
    try {
      await withdrawItems(repos, config, item.changeSetId, req.user!, [item.id]);
      res.json({ ok: true, withdrawn: true, relationshipsRestored: 0, relationshipsReverted: 0, membersRestored: 0 });
    } catch (error) {
      const status = error instanceof ChangeRequestError ? error.status : 500;
      res.status(status).json({ error: error instanceof Error ? error.message : "Undo failed" });
    }
  }, async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const snapshot = req.body.snapshot;
    if (!snapshot || typeof snapshot !== "object") {
      return res.status(400).json({ error: "snapshot is required" });
    }
    const result = await undoHierarchyNodeDelete(repos, {
      deletedRelationships: Array.isArray(snapshot.deletedRelationships) ? snapshot.deletedRelationships : [],
      updatedRelationships: Array.isArray(snapshot.updatedRelationships) ? snapshot.updatedRelationships : [],
      deletedMemberIds: Array.isArray(snapshot.deletedMemberIds) ? snapshot.deletedMemberIds : []
    });
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "hierarchy.undoDelete",
      entityType: "dimension",
      entityId: dimensionId,
      before: snapshot,
      after: result
    });
    res.json({ ok: true, ...result });
  });

  router.post("/relationship-plan", async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const mode = parseExportLoadMode(req.body?.mode);
    const baselineId = String(req.body?.baselineId ?? "").trim();
    const dimensionId = String(req.body?.dimensionId ?? "").trim() || undefined;
    const baseline = baselineId ? await repos.baselines.get(project.id, baselineId) : null;
    if (baselineId && !baseline) return res.status(404).json({ error: "baseline not found" });
    const plan = planRelationshipLoadMode(
      await loadProjectState(repos, project.id),
      baseline?.baseline as ProjectMetadataState | undefined,
      mode,
      { dimensionId }
    );
    await repos.audit.record({
      projectId: project.id,
      action: "relationshipPlan.run",
      entityType: "project",
      entityId: project.id,
      after: { mode, baselineId, dimensionId, summary: plan.summary }
    });
    res.json(plan);
  });

  return router;
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
}

function resolveRelationshipDefaults(
  dimension: { dimensionType: keyof AppConfig["dimensions"]["blueprints"]; metadata: Record<string, unknown> },
  config: AppConfig
) {
  const metadataDefaults = dimension.metadata.relationshipDefaults;
  if (metadataDefaults && typeof metadataDefaults === "object" && !Array.isArray(metadataDefaults)) {
    return metadataDefaults as NonNullable<AppConfig["dimensions"]["blueprints"][typeof dimension.dimensionType]>["relationshipDefaults"];
  }
  return config.dimensions.blueprints[dimension.dimensionType]?.relationshipDefaults ?? {};
}
