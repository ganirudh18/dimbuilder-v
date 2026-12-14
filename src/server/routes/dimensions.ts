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
import { createEditProposal } from "../helpers/editProposals";
import { revalidateDimension } from "../helpers/runValidation";

type RouterDeps = { repos: Repositories; config: AppConfig; getAI?: unknown };

export function createDimensionsRouter({ repos, config }: RouterDeps): Router {
  const router = Router({ mergeParams: true });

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

  router.patch("/dimensions/:dimensionId", async (req, res) => {
    await repos.dimensions.update((req.params as Record<string, string>).dimensionId, req.body);
    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: "dimension.update",
      entityType: "dimension",
      entityId: (req.params as Record<string, string>).dimensionId,
      after: req.body
    });
    res.json({ ok: true });
  });

  router.post("/dimensions", async (req, res) => {
    const projectId = (req.params as Record<string, string>).projectId;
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
    const existingDimensions = await repos.dimensions.listByProject(projectId);
    const sortOrder = nextSortOrderForDimensionType(dimensionType, existingDimensions);
    const dimension = await createDimensionWithBlueprint(repos, config, projectId, dimensionType, sortOrder, {
      dimensionName
    });

    await repos.audit.record({
      projectId,
      action: "dimension.create",
      entityType: "dimension",
      entityId: dimension.id,
      after: { dimensionType: dimension.dimensionType, dimensionName: dimension.dimensionName, source: "blueprint" }
    });

    res.status(201).json(dimension);
  });

  router.delete("/dimensions/:dimensionId", async (req, res) => {
    const projectId = (req.params as Record<string, string>).projectId;
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension || dimension.projectId !== projectId) {
      return res.status(404).json({ error: "dimension not found" });
    }

    const result = await deleteDimension(repos, dimensionId);
    if (!result) return res.status(404).json({ error: "dimension not found" });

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

  router.post("/dimensions/:dimensionId/members", async (req, res) => {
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
      // @ts-expect-error shiftOrders is custom added repository method
      await repos.members.shiftOrders(dimension.id);
    } catch (e) {
      // Ignore fallback
    }

    const isNonAdmin = req.user?.role !== "admin";
    const initialApprovalStatus = isNonAdmin ? "pending_create" : "approved";

    const member = await repos.members.create({
      ...memberPayload,
      approvalStatus: initialApprovalStatus
    });

    if (isNonAdmin) {
      await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: {
          entityType: "member",
          operation: "create",
          entityId: member.id,
          label: memberKey,
          member: { ...memberPayload, approvalStatus: "pending_create" }
        },
        submittedBy: req.user?.id ?? "system"
      });
    }

    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: isNonAdmin ? "member.proposeCreate" : "member.create",
      entityType: "member",
      entityId: member.id,
      after: member
    });

    res.status(201).json(member);
  });

  router.patch("/members/:memberId", async (req, res) => {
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

  router.delete("/members/:memberId", async (req, res) => {
    const member = await repos.members.getById((req.params as Record<string, string>).memberId);
    if (!member) return res.status(404).json({ error: "Member not found" });

    if (req.user?.role !== "admin") {
      const dimension = await repos.dimensions.get(member.dimensionId);
      if (!dimension) return res.status(404).json({ error: "dimension not found" });
      await repos.members.setApprovalStatus(member.id, "pending_delete");
      const proposal = await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: { entityType: "member", operation: "delete", label: member.memberKey, memberIds: [member.id] },
        submittedBy: req.user?.id ?? "system"
      });
      return res.status(202).json({ ok: true, memberId: member.id, approvalStatus: "pending_delete", proposal });
    }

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

  router.post("/dimensions/:dimensionId/members/bulk-delete", async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const memberIds = Array.isArray(req.body.memberIds)
      ? req.body.memberIds.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (memberIds.length === 0) {
      return res.status(400).json({ error: "memberIds array is required" });
    }

    if (req.user?.role !== "admin") {
      const targetMembers = await repos.members.listByIds(dimensionId, memberIds);
      const label = targetMembers.length > 0
        ? targetMembers.map((m) => m.memberKey).join(", ")
        : `${memberIds.length} member(s)`;
      for (const id of memberIds) {
        await repos.members.setApprovalStatus(id, "pending_delete");
      }
      const proposal = await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: { entityType: "member", operation: "delete", label, memberIds },
        submittedBy: req.user?.id ?? "system"
      });
      return res.status(202).json({ ok: true, memberIds, approvalStatus: "pending_delete", proposal });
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

  router.post("/dimensions/:dimensionId/relationships", async (req, res) => {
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
      // @ts-expect-error shiftOrders is custom added repository method
      await repos.relationships.shiftOrders(dimension.id);
    } catch (e) {
      // Ignore fallback
    }

    const isNonAdmin = req.user?.role !== "admin";
    const initialApprovalStatus = isNonAdmin ? "pending_create" : "approved";

    const relationship = await repos.relationships.create({
      ...relationshipPayload,
      approvalStatus: initialApprovalStatus
    });

    if (isNonAdmin) {
      await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: {
          entityType: "relationship",
          operation: "create",
          entityId: relationship.id,
          label: `${parentKey} -> ${childKey}`,
          relationship: { ...relationshipPayload, approvalStatus: "pending_create" }
        },
        submittedBy: req.user?.id ?? "system"
      });
    }

    await repos.audit.record({
      projectId: (req.params as Record<string, string>).projectId,
      action: isNonAdmin ? "relationship.proposeCreate" : "relationship.create",
      entityType: "relationship",
      entityId: relationship.id,
      after: relationship
    });

    res.status(201).json(relationship);
  });

  router.patch("/relationships/:relationshipId", async (req, res) => {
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

    const isNonAdmin = req.user?.role !== "admin";
    const isParentMove = parentKey !== undefined && parentKey !== relationship.parentKey;

    if (isNonAdmin && isParentMove) {
      const oldParentKey = relationship.originalParentKey || relationship.parentKey;
      await repos.relationships.update(relationshipId, {
        ...req.body,
        parentKey,
        childKey: childKey || relationship.childKey,
        properties: req.body.properties ?? relationship.properties,
        approvalStatus: "pending_move",
        originalParentKey: oldParentKey
      });

      const dimension = await repos.dimensions.get(relationship.dimensionId);
      if (dimension) {
        await createEditProposal(repos, {
          projectId: (req.params as Record<string, string>).projectId,
          dimension,
          payload: {
            entityType: "relationship",
            operation: "move",
            entityId: relationshipId,
            oldParentKey,
            newParentKey: parentKey,
            childKey: relationship.childKey,
            label: `Move ${relationship.childKey}: ${oldParentKey} -> ${parentKey}`
          },
          submittedBy: req.user?.id ?? "system"
        });
      }

      await repos.audit.record({
        projectId: (req.params as Record<string, string>).projectId,
        action: "relationship.proposeMove",
        entityType: "relationship",
        entityId: relationshipId,
        before: relationship,
        after: { ...req.body, approvalStatus: "pending_move", originalParentKey: oldParentKey }
      });

      return res.json({ ok: true, approvalStatus: "pending_move", originalParentKey: oldParentKey });
    }

    await repos.relationships.update(relationshipId, req.body);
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

  router.delete("/relationships/:relationshipId", async (req, res) => {
    const relationship = await repos.relationships.getById((req.params as Record<string, string>).relationshipId);
    if (!relationship) {
      return res.status(404).json({ error: "Relationship not found" });
    }

    if (req.user?.role !== "admin") {
      const dimension = await repos.dimensions.get(relationship.dimensionId);
      if (!dimension) return res.status(404).json({ error: "dimension not found" });
      await repos.relationships.setApprovalStatus(relationship.id, "pending_delete");
      const proposal = await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: { entityType: "relationship", operation: "delete", label: `${relationship.parentKey} -> ${relationship.childKey}`, relationshipIds: [relationship.id] },
        submittedBy: req.user?.id ?? "system"
      });
      return res.status(202).json({ ok: true, relationshipId: relationship.id, approvalStatus: "pending_delete", proposal });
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

  router.post("/dimensions/:dimensionId/relationships/bulk-delete", async (req, res) => {
    const dimensionId = (req.params as Record<string, string>).dimensionId;
    const dimension = await repos.dimensions.get(dimensionId);
    if (!dimension) return res.status(404).json({ error: "dimension not found" });
    const relationshipIds = Array.isArray(req.body.relationshipIds)
      ? req.body.relationshipIds.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (relationshipIds.length === 0) {
      return res.status(400).json({ error: "relationshipIds array is required" });
    }
    const existingRels = await repos.relationships.listByDimension(dimensionId);
    const deletedRels = existingRels
      .filter((r) => relationshipIds.includes(r.id))
      .map((r) => `"${r.parentKey}" → "${r.childKey}"`);

    if (req.user?.role !== "admin") {
      const label = deletedRels.length > 0 ? deletedRels.join(", ") : `${relationshipIds.length} relationship(s)`;
      for (const id of relationshipIds) {
        await repos.relationships.setApprovalStatus(id, "pending_delete");
      }
      const proposal = await createEditProposal(repos, {
        projectId: (req.params as Record<string, string>).projectId,
        dimension,
        payload: { entityType: "relationship", operation: "delete", label, relationshipIds },
        submittedBy: req.user?.id ?? "system"
      });
      return res.status(202).json({ ok: true, relationshipIds, approvalStatus: "pending_delete", proposal });
    }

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

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-leaf", async (req, res) => {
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

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-parent", async (req, res) => {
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

  router.post("/dimensions/:dimensionId/hierarchy-node/delete-parent-cascade", async (req, res) => {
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

  router.post("/dimensions/:dimensionId/hierarchy-node/undo", async (req, res) => {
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
