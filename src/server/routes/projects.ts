import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { Repositories } from "../db/repositories";
import { executeProjectQuery, toLegacyProjectQueryResult } from "../projectQuery/engine";
import { createProjectFromBlueprints } from "../projectBlueprints";
import { scoreProjectQuality } from "../tier3/tier3Engine";
import { createAssistantRouter } from "./assistant";
import { createBaselinesRouter } from "./baselines";
import { createBulkUpdatesRouter } from "./bulkUpdates";
import { createChangeSetsRouter } from "./changeSets";
import { createDimensionsRouter } from "./dimensions";
import { createHierarchyRouter } from "./hierarchy";
import { createSnapshotsRouter } from "./snapshots";
import { createProjectValidationRouter } from "./validation";
import { createVaryingPropertiesRouter } from "./varyingProperties";

import { runProjectValidation } from "../helpers/runValidation";
import type { DimensionType, ProjectRecord, ProjectVersionRecord } from "../../shared/types";
import { compareProjectVersions, listVersionsWithPlaceholders } from "../versions/versionCompare";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { registerDeferredOperation } from "../approval/deferredOperations";
import { currentUserId } from "../requestContext";

async function renameProject(repos: Repositories, project: ProjectRecord, input: { name?: unknown; description?: unknown }) {
  const updated = await repos.projects.update(project.id, {
    name: typeof input.name === "string" ? input.name : undefined,
    description: typeof input.description === "string" ? input.description : undefined
  });
  await repos.audit.record({
    projectId: project.id,
    action: "project.rename",
    entityType: "project",
    entityId: project.id,
    before: { name: project.name, description: project.description },
    after: { name: updated!.name, description: updated!.description }
  });
  return updated;
}

/** Replaces the project's dimensions, members and relationships with a saved version. */
export async function restoreProjectVersion(repos: Repositories, config: AppConfig, project: ProjectRecord, verNum: number) {
  let targetVersion = await repos.projectVersions.getByVersion(project.id, verNum);
  let snapshotData: { dimensions: any[]; members: any[]; relationships: any[] } | null = null;

  if (targetVersion && targetVersion.snapshot && Array.isArray(targetVersion.snapshot.dimensions) && targetVersion.snapshot.dimensions.length > 0) {
    snapshotData = targetVersion.snapshot as any;
  } else {
    const latestBaseline = await repos.baselines.getLatest(project.id);
    const bJson = latestBaseline?.baseline as { dimensions?: unknown } | undefined;
    if (bJson && Array.isArray(bJson.dimensions)) {
      snapshotData = bJson as any;
    }

    if (!snapshotData) {
      const snapshotSummaries = await repos.snapshots.listByProject(project.id);
      if (snapshotSummaries.length > 0) {
        const fullSnapshot = await repos.snapshots.get(project.id, snapshotSummaries[0].id);
        if (fullSnapshot && fullSnapshot.snapshot && Array.isArray(fullSnapshot.snapshot.dimensions)) {
          snapshotData = fullSnapshot.snapshot as any;
        }
      }
    }

    if (!snapshotData) {
      const [dims, mems, rels] = await Promise.all([
        repos.dimensions.listByProject(project.id),
        repos.members.listByProject(project.id),
        repos.relationships.listByProject(project.id)
      ]);
      snapshotData = { dimensions: dims, members: mems, relationships: rels };
    }

    targetVersion = await repos.projectVersions.create({
      projectId: project.id,
      versionNumber: verNum,
      versionLabel: `v${verNum}`,
      sourceFileName: project.sourceFileName || `Version ${verNum} Seed`,
      createdBy: project.createdBy || "local-admin",
      summary: {
        dimensionsImported: snapshotData.dimensions.length,
        membersImported: snapshotData.members.length,
        relationshipsImported: snapshotData.relationships.length
      },
      snapshot: snapshotData
    });
  }

  const snapshot = snapshotData!;
  const restoredVersion = targetVersion!;

  const updatedProject = await repos.transaction(async (tx) => {
    await tx.dimensions.deleteByProject(project.id);

    const dimensionIdMap = new Map<string, string>();
    for (const dimension of snapshot.dimensions) {
      const saved = await tx.dimensions.create({ ...dimension, projectId: project.id });
      dimensionIdMap.set(dimension.id, saved.id);
    }

    await tx.members.bulkInsert((snapshot.members || []).map((member: any) => ({
      ...member,
      approvalStatus: "approved",
      dimensionId: dimensionIdMap.get(member.dimensionId) ?? member.dimensionId
    })));
    await tx.relationships.bulkInsert((snapshot.relationships || []).map((relationship: any) => ({
      ...relationship,
      approvalStatus: "approved",
      originalParentKey: null,
      dimensionId: dimensionIdMap.get(relationship.dimensionId) ?? relationship.dimensionId
    })));

    return await tx.projects.updateVersion(project.id, {
      versionNumber: verNum,
      versionLabel: `v${verNum}`,
      sourceFileName: restoredVersion.sourceFileName || project.sourceFileName,
      seededAt: restoredVersion.seededAt || new Date().toISOString()
    });
  });

  await runProjectValidation(repos, config, project.id);
  await repos.audit.record({
    projectId: project.id,
    action: "project.version.restore",
    entityType: "project",
    entityId: project.id,
    after: { restoredVersion: `v${verNum}` }
  });
  return updatedProject;
}

registerDeferredOperation("project.update", async ({ repos, item, payload }) => {
  const project = await repos.projects.get(item.projectId);
  if (!project) throw new Error("The project no longer exists");
  await renameProject(repos, project, payload);
});

registerDeferredOperation("project.versionRestore", async ({ repos, config, item, payload }) => {
  const project = await repos.projects.get(item.projectId);
  if (!project) throw new Error("The project no longer exists");
  await restoreProjectVersion(repos, config, project, Number(payload.versionNumber));
});

export function createProjectRouter(repos: Repositories, config: AppConfig): Router {
  const router = Router();
  const deps = { repos, config };
  const approval = createApprovalMiddleware(repos, config);

  router.get("/", async (_req, res) => {
    res.json(await repos.projects.list());
  });

  router.post("/", async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const name = String(body.name ?? "").trim() || "New Metadata Project";
      const description = String(body.description ?? "");
      const project = await createProjectFromBlueprints(repos, config, {
        name,
        description,
        createdBy: currentUserId()
      });
      res.status(201).json(project);
    } catch (error) {
      next(error);
    }
  });

  router.delete("/:projectId", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    await repos.projects.delete(project.id);
    res.status(204).end();
  });

  router.patch("/:projectId", approval.defer({
    kind: "project.update",
    projectId: (req) => req.params.projectId,
    label: (req) => typeof req.body?.name === "string" ? `Rename project to ${req.body.name}` : "Edit project details",
    payload: (req) => ({ name: req.body?.name, description: req.body?.description })
  }), async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await renameProject(repos, project, req.body ?? {}));
  });

  router.get("/:projectId/summary", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.projects.summary(project.id));
  });

  router.get("/:projectId/quality/scores", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });

    const [dimensions, members, rules, issues] = await Promise.all([
      repos.dimensions.listByProject(project.id),
      repos.members.listByProject(project.id),
      repos.qualityRules.listByProject(project.id),
      repos.issues.listByProject(project.id)
    ]);
    const report = scoreProjectQuality(dimensions, members, rules, issues);

    res.json({
      overallScore: report.overallScore,
      metadataScore: report.metadataScore,
      validationScore: report.validationScore,
      issueCount: issues.length,
      dimensions: report.dimensions
    });
  });

  router.get("/:projectId/quality/gates", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.qualityGates.listByProject(project.id));
  });

  router.get("/:projectId/quality/rules", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.qualityRules.listByProject(project.id));
  });

  router.get("/:projectId/audit-log", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.audit.listByProject(project.id));
  });

  router.get("/:projectId/versions", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await listVersionsWithPlaceholders(repos, project));
  });

  // GET /:projectId/versions/compare?base=1&target=2[&dimensionId=&dimensionName=&dimensionType=]
  router.get("/:projectId/versions/compare", async (req, res) => {
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const base = Number(req.query.base);
    const target = Number(req.query.target);
    if (!Number.isInteger(base) || !Number.isInteger(target)) {
      return res.status(400).json({ error: "base and target version numbers are required" });
    }
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const dimension = req.query.dimensionId || req.query.dimensionName
      ? { id: text(req.query.dimensionId), dimensionName: text(req.query.dimensionName), dimensionType: text(req.query.dimensionType) as DimensionType }
      : undefined;
    const result = await compareProjectVersions(repos, project, base, target, dimension);
    if (!result) return res.status(404).json({ error: "version not found" });
    res.json(result);
  });

  router.post("/:projectId/versions/:versionNumber/restore", approval.defer({
    kind: "project.versionRestore",
    projectId: (req) => req.params.projectId,
    label: (req) => `Switch project to version v${req.params.versionNumber}`,
    payload: (req) => ({ versionNumber: parseInt(req.params.versionNumber, 10) }),
    replacesProject: true
  }), async (req, res) => {
    try {
      const project = await repos.projects.get(req.params.projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const verNum = parseInt(req.params.versionNumber, 10);
      if (isNaN(verNum)) return res.status(400).json({ error: "invalid version number" });
      const pending = await repos.changeRequests.listPendingRowsForProject(project.id);
      if (pending.length > 0) {
        return res.status(409).json({ error: `This project has ${pending.length} pending change(s) awaiting approval. Decide those before switching versions.`, code: "PENDING_APPROVAL" });
      }

      const updatedProject = await restoreProjectVersion(repos, config, project, verNum);
      res.json({ project: updatedProject, message: `Switched project to v${verNum}` });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to switch version" });
    }
  });

  router.post("/:projectId/versions", async (req, res) => {
    try {
      const project = await repos.projects.get(req.params.projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";

      const [dimensions, members, relationships] = await Promise.all([
        repos.dimensions.listByProject(project.id),
        repos.members.listByProject(project.id),
        repos.relationships.listByProject(project.id)
      ]);
      const liveSnapshot = { dimensions, members, relationships };
      const summary = {
        dimensionsImported: dimensions.length,
        membersImported: members.length,
        relationshipsImported: relationships.length
      };

      const currentVer = project.versionNumber ?? 1;
      const existingVersions = await repos.projectVersions.listByProject(project.id);
      if (!existingVersions.some((v) => v.versionNumber === currentVer)) {
        await repos.projectVersions.create({
          projectId: project.id,
          versionNumber: currentVer,
          versionLabel: project.versionLabel ?? `v${currentVer}`,
          sourceFileName: project.sourceFileName || "Original Import",
          createdBy: project.createdBy || "local-admin",
          summary,
          snapshot: liveSnapshot
        });
      }

      const maxKnownVer = existingVersions.reduce((max, v) => Math.max(max, v.versionNumber), currentVer);
      const nextVerNum = maxKnownVer + 1;
      const nextVerLabel = `v${nextVerNum}`;
      const seededAt = new Date().toISOString();
      const version = await repos.projectVersions.create({
        projectId: project.id,
        versionNumber: nextVerNum,
        versionLabel: nextVerLabel,
        sourceFileName: project.sourceFileName || "Manual Save",
        createdBy: project.createdBy || "local-admin",
        description,
        summary,
        snapshot: liveSnapshot
      });

      const updatedProject = await repos.projects.updateVersion(project.id, {
        versionNumber: nextVerNum,
        versionLabel: nextVerLabel,
        sourceFileName: project.sourceFileName || "",
        seededAt
      });

      await repos.audit.record({
        projectId: project.id,
        action: "project.version.create",
        entityType: "project",
        entityId: project.id,
        after: { versionLabel: nextVerLabel, description }
      });

      res.json({ project: updatedProject ?? project, version, message: `Created ${nextVerLabel}` });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to create version" });
    }
  });

  router.put("/:projectId/versions/current", async (req, res) => {
    try {
      const project = await repos.projects.get(req.params.projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const description = typeof req.body?.description === "string" ? req.body.description.trim() : undefined;
      const verNum = project.versionNumber ?? 1;

      const [dimensions, members, relationships] = await Promise.all([
        repos.dimensions.listByProject(project.id),
        repos.members.listByProject(project.id),
        repos.relationships.listByProject(project.id)
      ]);
      const liveSnapshot = { dimensions, members, relationships };
      const summary = {
        dimensionsImported: dimensions.length,
        membersImported: members.length,
        relationshipsImported: relationships.length
      };

      const existing = await repos.projectVersions.getMetaByVersion(project.id, verNum);
      let version: ProjectVersionRecord | null;
      if (existing) {
        version = await repos.projectVersions.updateSnapshot(project.id, verNum, {
          snapshot: liveSnapshot,
          summary,
          description
        });
      } else {
        version = await repos.projectVersions.create({
          projectId: project.id,
          versionNumber: verNum,
          versionLabel: project.versionLabel ?? `v${verNum}`,
          sourceFileName: project.sourceFileName || "Manual Save",
          createdBy: project.createdBy || "local-admin",
          description: description ?? "",
          summary,
          snapshot: liveSnapshot
        });
      }

      await repos.audit.record({
        projectId: project.id,
        action: "project.version.update",
        entityType: "project",
        entityId: project.id,
        after: { versionLabel: project.versionLabel ?? `v${verNum}`, description: description ?? "" }
      });

      res.json({ project, version, message: `Saved changes to ${project.versionLabel ?? `v${verNum}`}` });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to update version" });
    }
  });

  router.post("/:projectId/ai/query", async (req, res) => {
    res.setHeader("Deprecation", "true");
    res.setHeader("Sunset", "Wed, 10 Feb 2027 00:00:00 GMT");
    const project = await repos.projects.get(req.params.projectId);
    if (!project) return res.status(404).json({ error: "project not found" });

    const schema = z.object({ question: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "question is required" });

    const execution = await executeProjectQuery(repos, config, project.id, parsed.data.question);
    res.json(execution ? toLegacyProjectQueryResult(execution.result) : { error: "project not found" });
  });

  router.use(createAssistantRouter(repos, config));

  router.use("/:projectId/snapshots", createSnapshotsRouter(deps));
  router.use("/:projectId/varying-properties", createVaryingPropertiesRouter(deps));
  router.use("/:projectId/bulk-updates", createBulkUpdatesRouter(deps));
  router.use("/:projectId/change-sets", createChangeSetsRouter(deps));
  router.use("/:projectId", createDimensionsRouter(deps));
  router.use("/:projectId", createHierarchyRouter(deps));
  router.use("/:projectId", createBaselinesRouter(deps));
  router.use("/:projectId", createProjectValidationRouter(deps));

  return router;
}
