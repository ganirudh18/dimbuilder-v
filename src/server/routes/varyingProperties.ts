import { Router } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { VaryingPropertyTargetType, VaryingPropertyValueInput } from "../../shared/types";
import type { Repositories } from "../db/repositories";
import { isRecord } from "../helpers/projectState";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { ChangeRequestError } from "../approval/changeRequestService";
import { registerDeferredOperation } from "../approval/deferredOperations";

type RouterDeps = { repos: Repositories; config: AppConfig; getAI?: unknown };

async function createVaryingValue(repos: Repositories, projectId: string, input: VaryingPropertyValueInput) {
  const value = await repos.varyingProperties.upsertVaryingPropertyValue(input);
  await repos.audit.record({ projectId, action: "varyingProperty.create", entityType: input.targetType, entityId: input.targetId, after: value });
  return value;
}

async function updateVaryingValue(repos: Repositories, projectId: string, valueId: string, input: Partial<VaryingPropertyValueInput>) {
  const value = await repos.varyingProperties.updateVaryingPropertyValue(projectId, valueId, input);
  if (value) await repos.audit.record({ projectId, action: "varyingProperty.update", entityType: value.targetType, entityId: value.targetId, after: value });
  return value;
}

async function deleteVaryingValue(repos: Repositories, projectId: string, valueId: string) {
  const value = await repos.varyingProperties.getVaryingPropertyValue(projectId, valueId);
  if (!value) return null;
  await repos.varyingProperties.deleteVaryingPropertyValue(projectId, value.id);
  await repos.audit.record({ projectId, action: "varyingProperty.delete", entityType: value.targetType, entityId: value.targetId, before: value });
  return value;
}

registerDeferredOperation("varyingProperty.create", async ({ repos, item, payload }) => {
  await createVaryingValue(repos, item.projectId, payload.input as VaryingPropertyValueInput);
});
registerDeferredOperation("varyingProperty.update", async ({ repos, item, payload }) => {
  if (!(await updateVaryingValue(repos, item.projectId, String(payload.valueId), payload.input as Partial<VaryingPropertyValueInput>))) {
    throw new Error("The varying property value no longer exists");
  }
});
registerDeferredOperation("varyingProperty.delete", async ({ repos, item, payload }) => {
  await deleteVaryingValue(repos, item.projectId, String(payload.valueId));
});

export function createVaryingPropertiesRouter({ repos, config }: RouterDeps): Router {
  const router = Router({ mergeParams: true });
  const approval = createApprovalMiddleware(repos, config);
  const projectIdOf = (req: import("express").Request) => (req.params as Record<string, string>).projectId;

  router.get("/", async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.varyingProperties.listVaryingPropertyValues(project.id, {
      dimensionId: optionalQuery(req.query.dimensionId),
      targetType: parseTargetType(optionalQuery(req.query.targetType)),
      targetId: optionalQuery(req.query.targetId),
      propertyName: optionalQuery(req.query.propertyName)
    }));
  });

  router.post("/", approval.defer({
    kind: "varyingProperty.create",
    projectId: projectIdOf,
    label: (req) => `Set varying property ${String(req.body?.propertyName ?? "")}`,
    dimensionId: (req) => typeof req.body?.dimensionId === "string" ? req.body.dimensionId : undefined,
    payload: (req) => {
      const input = toVaryingPropertyInput(projectIdOf(req), req.body);
      if (!input) throw new ChangeRequestError("targetType, targetId, propertyName, and dimensionId are required", 400, "INVALID_INPUT");
      return { input };
    }
  }), async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const input = toVaryingPropertyInput(project.id, req.body);
    if (!input) return res.status(400).json({ error: "targetType, targetId, propertyName, and dimensionId are required" });
    const dimension = await repos.dimensions.get(input.dimensionId);
    if (!dimension || dimension.projectId !== project.id) return res.status(404).json({ error: "dimension not found" });
    res.status(201).json(await createVaryingValue(repos, project.id, input));
  });

  router.patch("/:valueId", approval.defer({
    kind: "varyingProperty.update",
    projectId: projectIdOf,
    label: (req) => `Edit varying property value ${(req.params as Record<string, string>).valueId}`,
    payload: (req) => ({ valueId: (req.params as Record<string, string>).valueId, input: toPartialVaryingPropertyInput(req.body ?? {}) })
  }), async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const input = toPartialVaryingPropertyInput(req.body);
    if (input.dimensionId) {
      const dimension = await repos.dimensions.get(input.dimensionId);
      if (!dimension || dimension.projectId !== project.id) return res.status(404).json({ error: "dimension not found" });
    }
    const value = await updateVaryingValue(repos, project.id, (req.params as Record<string, string>).valueId, input);
    if (!value) return res.status(404).json({ error: "varying property value not found" });
    res.json(value);
  });

  router.delete("/:valueId", approval.defer({
    kind: "varyingProperty.delete",
    projectId: projectIdOf,
    label: (req) => `Remove varying property value ${(req.params as Record<string, string>).valueId}`,
    payload: (req) => ({ valueId: (req.params as Record<string, string>).valueId })
  }), async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const value = await deleteVaryingValue(repos, project.id, (req.params as Record<string, string>).valueId);
    if (!value) return res.status(404).json({ error: "varying property value not found" });
    res.json({ ok: true });
  });

  return router;
}

function optionalQuery(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseTargetType(value: string | undefined): VaryingPropertyTargetType | undefined {
  if (value === "dimension" || value === "member" || value === "relationship") return value;
  return undefined;
}

function toVaryingPropertyInput(projectId: string, body: Record<string, unknown>): VaryingPropertyValueInput | null {
  const targetType = parseTargetType(String(body.targetType ?? ""));
  const targetId = String(body.targetId ?? "").trim();
  const propertyName = String(body.propertyName ?? "").trim();
  const dimensionId = String(body.dimensionId ?? "").trim();
  if (!targetType || !targetId || !propertyName || !dimensionId) return null;
  return {
    projectId,
    dimensionId,
    targetType,
    targetId,
    propertyName,
    value: String(body.value ?? ""),
    cubeType: String(body.cubeType ?? "").trim(),
    scenarioType: String(body.scenarioType ?? "").trim(),
    timeMember: String(body.timeMember ?? "").trim(),
    isDefault: Boolean(body.isDefault),
    source: String(body.source ?? "manual"),
    metadata: isRecord(body.metadata) ? body.metadata : {}
  };
}

function toPartialVaryingPropertyInput(body: Record<string, unknown>): Partial<VaryingPropertyValueInput> {
  const input: Partial<VaryingPropertyValueInput> = {};
  if (typeof body.dimensionId === "string") input.dimensionId = body.dimensionId.trim();
  const targetType = typeof body.targetType === "string" ? parseTargetType(body.targetType) : undefined;
  if (targetType) input.targetType = targetType;
  if (typeof body.targetId === "string") input.targetId = body.targetId.trim();
  if (typeof body.propertyName === "string") input.propertyName = body.propertyName.trim();
  if (body.value !== undefined) input.value = String(body.value);
  if (body.cubeType !== undefined) input.cubeType = String(body.cubeType).trim();
  if (body.scenarioType !== undefined) input.scenarioType = String(body.scenarioType).trim();
  if (body.timeMember !== undefined) input.timeMember = String(body.timeMember).trim();
  if (body.isDefault !== undefined) input.isDefault = Boolean(body.isDefault);
  if (body.source !== undefined) input.source = String(body.source);
  if (isRecord(body.metadata)) input.metadata = body.metadata;
  return input;
}
