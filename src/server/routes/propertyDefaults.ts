import { Router } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import { groupDisplayRowsByDimensionType } from "../../shared/propertyDefaultResolver";
import type { Repositories } from "../db/repositories";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { ChangeRequestError } from "../approval/changeRequestService";
import { registerDeferredOperation } from "../approval/deferredOperations";

function readDefaultChanges(body: unknown): { defaultValue?: string; enabled?: boolean } {
  const source = body && typeof body === "object" ? body as Record<string, unknown> : {};
  return {
    defaultValue: typeof source.defaultValue === "string" ? source.defaultValue : undefined,
    enabled: typeof source.enabled === "boolean" ? source.enabled : undefined
  };
}

async function updatePropertyDefault(repos: Repositories, projectId: string, defaultId: string, changes: { defaultValue?: string; enabled?: boolean }) {
  const updated = await repos.propertyDefaults.updateCatalog(defaultId, changes);
  if (!updated) return null;
  await repos.audit.record({
    projectId,
    action: "propertyDefaults.update",
    entityType: "propertyDefaultCatalog",
    entityId: updated.id,
    after: { defaultValue: updated.defaultValue, enabled: updated.enabled }
  });
  return updated;
}

registerDeferredOperation("propertyDefault.update", async ({ repos, item, payload }) => {
  const changes = (payload.changes ?? {}) as { defaultValue?: string; enabled?: boolean };
  if (!(await updatePropertyDefault(repos, item.projectId, String(payload.defaultId), changes))) {
    throw new Error("The property default no longer exists");
  }
});

export function createPropertyDefaultsRouter(repos: Repositories, config: AppConfig): Router {
  const router = Router();
  const approval = createApprovalMiddleware(repos, config);

  router.get("/:projectId/property-defaults", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });

    const dimensionType = typeof req.query.dimensionType === "string" ? req.query.dimensionType : undefined;
    const rows = await repos.propertyDefaults.listDisplayRows(project.id, dimensionType);

    res.json({
      values: groupDisplayRowsByDimensionType(rows)
    });
  });

  router.patch("/:projectId/property-defaults/:defaultId", approval.defer({
    kind: "propertyDefault.update",
    projectId: (req) => req.params.projectId,
    label: (req) => `Change property default ${req.params.defaultId}`,
    payload: (req) => {
      const changes = readDefaultChanges(req.body);
      if (changes.defaultValue === undefined && changes.enabled === undefined) {
        throw new ChangeRequestError("defaultValue or enabled is required", 400, "INVALID_INPUT");
      }
      return { defaultId: req.params.defaultId, changes };
    }
  }), async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });

    const changes = readDefaultChanges(req.body);
    if (changes.defaultValue === undefined && changes.enabled === undefined) {
      return res.status(400).json({ error: "defaultValue or enabled is required" });
    }

    const updated = await updatePropertyDefault(repos, project.id, req.params.defaultId, changes);
    if (!updated) return res.status(404).json({ error: "property default not found" });

    res.json({ value: updated });
  });

  return router;
}
