import { Router } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { Repositories } from "../db/repositories";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { registerDeferredOperation } from "../approval/deferredOperations";
import { currentUserId } from "../requestContext";

type RouterDeps = { repos: Repositories; config: AppConfig; getAI?: unknown };

async function restoreSnapshot(repos: Repositories, projectId: string, snapshotId: string, restoreValidationIssues: boolean) {
  const summary = await repos.snapshots.restoreSnapshotIntoProject(projectId, snapshotId, {
    createdBy: currentUserId(),
    restoreValidationIssues
  });
  await repos.audit.record({
    projectId,
    action: "snapshot.restore",
    entityType: "snapshot",
    entityId: snapshotId,
    after: summary
  });
  return summary;
}

registerDeferredOperation("project.snapshotRestore", async ({ repos, item, payload }) => {
  const snapshot = await repos.snapshots.get(item.projectId, String(payload.snapshotId));
  if (!snapshot) throw new Error("The snapshot no longer exists");
  await restoreSnapshot(repos, item.projectId, snapshot.id, Boolean(payload.restoreValidationIssues));
});

export function createSnapshotsRouter({ repos, config }: RouterDeps): Router {
  const router = Router({ mergeParams: true });
  const approval = createApprovalMiddleware(repos, config);

  router.get("/", async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    res.json(await repos.snapshots.listByProject(project.id));
  });

  router.post("/", async (req, res, next) => {
    try {
      const project = await repos.projects.get((req.params as Record<string, string>).projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const body = req.body ?? {};
      const name = String(body.name ?? "").trim() || `Save ${new Date().toISOString()}`;
      const description = String(body.description ?? "");
      const snapshotState = await repos.snapshots.buildState(project.id);
      const snapshotId = await repos.snapshots.create({
        projectId: project.id,
        name,
        description,
        snapshot: snapshotState,
        createdBy: currentUserId()
      });
      await repos.audit.record({
        projectId: project.id,
        action: "snapshot.create",
        entityType: "snapshot",
        entityId: snapshotId,
        after: { name }
      });
      res.status(201).json({ id: snapshotId, name });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:snapshotId", async (req, res) => {
    const project = await repos.projects.get((req.params as Record<string, string>).projectId);
    if (!project) return res.status(404).json({ error: "project not found" });
    const snapshot = await repos.snapshots.get(project.id, (req.params as Record<string, string>).snapshotId);
    if (!snapshot) return res.status(404).json({ error: "snapshot not found" });
    res.json(snapshot);
  });

  router.post("/:snapshotId/restore", approval.defer({
    kind: "project.snapshotRestore",
    projectId: (req) => (req.params as Record<string, string>).projectId,
    label: async (req) => {
      const params = req.params as Record<string, string>;
      const snapshot = await repos.snapshots.get(params.projectId, params.snapshotId);
      return `Restore snapshot ${snapshot?.name ?? params.snapshotId}`;
    },
    payload: (req) => ({
      snapshotId: (req.params as Record<string, string>).snapshotId,
      restoreValidationIssues: Boolean(req.body?.restoreValidationIssues)
    }),
    replacesProject: true
  }), async (req, res, next) => {
    try {
      const project = await repos.projects.get((req.params as Record<string, string>).projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const snapshot = await repos.snapshots.get(project.id, (req.params as Record<string, string>).snapshotId);
      if (!snapshot) return res.status(404).json({ error: "snapshot not found" });
      const pending = await repos.changeRequests.listPendingRowsForProject(project.id);
      if (pending.length > 0) {
        return res.status(409).json({ error: `This project has ${pending.length} pending change(s) awaiting approval. Decide those before restoring.`, code: "PENDING_APPROVAL" });
      }
      res.json(await restoreSnapshot(repos, project.id, snapshot.id, Boolean(req.body?.restoreValidationIssues)));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:snapshotId/branch", async (req, res, next) => {
    try {
      const project = await repos.projects.get((req.params as Record<string, string>).projectId);
      if (!project) return res.status(404).json({ error: "project not found" });
      const snapshot = await repos.snapshots.get(project.id, (req.params as Record<string, string>).snapshotId);
      if (!snapshot) return res.status(404).json({ error: "snapshot not found" });
      const name = String(req.body?.name ?? "").trim() || `${snapshot.name} branch`;
      const result = await repos.snapshots.createProjectFromSnapshot(snapshot.id, name, {
        createdBy: currentUserId(),
        description: typeof req.body?.description === "string" ? req.body.description : undefined
      });
      await repos.audit.record({
        projectId: result.project.id,
        action: "snapshot.branch",
        entityType: "snapshot",
        entityId: snapshot.id,
        before: { sourceProjectId: project.id },
        after: result.summary
      });
      res.status(201).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
