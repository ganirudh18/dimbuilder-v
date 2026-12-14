import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { Repositories } from "../db/repositories";
import { createOneStreamClient } from "../connectors/onestream";
import {
  assertDimensionExportWithinMemberLimit,
  assertProjectExportWithinMemberLimit
} from "../../shared/exportLimits";
import { exportProjectXml } from "../../shared/xmlExport";
import { parseOneStreamXml } from "../../shared/xmlImport";
import { commitParsedProject } from "../helpers/parsedProjectCommit";
import { refreshSyncStatus, getSyncStatusSummary } from "../environments/syncStatus";
import { createJob, findJob, getJob, getJobPayload, listEnvironmentJobs, requestCancel, resumeJob, runJob, setJobPayload } from "../environments/oneStreamJobs";
import { initOneStreamBulk, startBulkExport, startBulkPull, startSync } from "../environments/oneStreamBulk";
import { sendExportLimitError } from "../exportGuards";
import { loadApprovedProjectRows } from "../approval/changeRequestService";
import type { Environment, OneStreamDeployJobResult, OneStreamLoadMode, OneStreamPullJobResult } from "../../shared/environmentTypes";

// Admin-entered URLs are fetched server-side, so real OneStream environments must use absolute
// https URLs (blank = unset). Mock environments never make network calls.
const HTTPS_URL = /^https:\/\/[^\s/]+(\/[^\s]*)?$/i;

function invalidOneStreamUrls(type: string | undefined, urls: Record<string, string | undefined>): string[] {
  if (type === "mock") return [];
  return Object.entries(urls)
    .filter(([, value]) => value && !HTTPS_URL.test(value))
    .map(([field]) => `${field} must be an https:// URL`);
}

const connectionFields = {
  apiBaseUrl: z.string().max(2048).optional(),
  authMode: z.enum(["pat", "azure_ad"]).optional(),
  personalAccessToken: z.string().max(4096).optional(),
  patExpiresAt: z.string().max(64).optional(),
  adapterName: z.string().max(255).regex(/^[A-Za-z0-9_.\- ]*$/, "Letters, digits, space, _ . - only").optional()
};

const createEnvironmentSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(["onestream", "mock"]),
  baseUrl: z.string().max(2048).default(""),
  ...connectionFields,
  clientId: z.string().max(512).default(""),
  clientSecret: z.string().max(1024).default(""),
  tenantId: z.string().max(255).optional(),
  appName: z.string().max(255).optional(),
  azureAdScope: z.string().max(512).optional(),
  blobContainerSasUrl: z.string().max(4096).optional(),
  loadSequenceName: z.string().max(255).optional(),
  extractSequenceName: z.string().max(255).optional()
});

const updateEnvironmentSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  type: z.enum(["onestream", "mock"]).optional(),
  baseUrl: z.string().max(2048).optional(),
  ...connectionFields,
  clientId: z.string().max(512).optional(),
  clientSecret: z.string().max(1024).optional(),
  tenantId: z.string().max(255).optional(),
  appName: z.string().max(255).optional(),
  azureAdScope: z.string().max(512).optional(),
  blobContainerSasUrl: z.string().max(4096).optional(),
  loadSequenceName: z.string().max(255).optional(),
  extractSequenceName: z.string().max(255).optional(),
  isActive: z.boolean().optional()
});

const deploySchema = z.object({
  projectId: z.string().min(1),
  changeSetId: z.string().optional(),
  dimensionIds: z.array(z.string()).optional(),
  comment: z.string().max(2000).optional(),
  mode: z.enum(["validate", "commit"]).optional()
});

const pullJobSchema = z.object({
  dimensions: z.array(z.string().min(1).max(255)).max(100).optional()
});

const bulkPullSchema = z.object({
  dimensions: z.array(z.string().min(1).max(255)).max(500).default([]),
  projectId: z.string().min(1).optional(),
  projectName: z.string().max(255).optional(),
  description: z.string().max(2000).optional(),
  membersPerPart: z.number().int().min(100).max(50000).optional()
});

const bulkExportSchema = z.object({
  projectId: z.string().min(1),
  dimensionIds: z.array(z.string()).optional(),
  mode: z.enum(["validate", "commit"]).default("validate"),
  delta: z.boolean().default(true),
  mirror: z.boolean().default(true),
  batchSize: z.number().int().min(10).max(5000).optional(),
  comment: z.string().max(2000).optional()
});

const syncSchema = z.object({
  dimensions: z.array(z.string().min(1).max(255)).min(1).max(500),
  projectId: z.string().min(1).optional(),
  apply: z.boolean().default(false),
  resolutions: z.record(z.string(), z.record(z.string(), z.enum(["mine", "theirs"]))).optional(),
  applyDeletions: z.boolean().optional()
});

const syncScheduleSchema = syncSchema.extend({
  projectId: z.string().min(1),
  cron: z.string().min(9).max(100).default("*/5 * * * *"),
  name: z.string().max(255).optional()
});

function sendJobStartError(res: import("express").Response, err: unknown) {
  const status = (err as { status?: number }).status ?? 500;
  res.status(status).json({ error: err instanceof Error ? err.message : "Could not start job" });
}

const createPipelineSchema = z.object({
  name: z.string().min(1).max(255),
  stages: z.array(z.object({
    environmentId: z.string().min(1),
    order: z.number().int().min(0),
    name: z.string().min(1).max(255),
    requiresApproval: z.boolean()
  })).min(2)
});

const updatePipelineSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  stages: z.array(z.object({
    environmentId: z.string().min(1),
    order: z.number().int().min(0),
    name: z.string().min(1).max(255),
    requiresApproval: z.boolean()
  })).min(2).optional(),
  isActive: z.boolean().optional()
});

const promoteSchema = z.object({
  projectId: z.string().min(1),
  fromStageIndex: z.number().int().min(0),
  toStageIndex: z.number().int().min(1)
});

const createOverrideSchema = z.object({
  environmentId: z.string().min(1),
  projectId: z.string().min(1),
  dimensionType: z.string().min(1),
  memberKey: z.string().min(1),
  propertyName: z.string().min(1),
  overrideValue: z.string(),
  reason: z.string().max(2000).optional()
});

const updateOverrideSchema = z.object({
  overrideValue: z.string().optional(),
  reason: z.string().max(2000).optional()
});

export function createEnvironmentRouter(repos: Repositories, config: AppConfig): Router {
  const router = Router();
  initOneStreamBulk(repos, config);

  type DeployInput = z.infer<typeof deploySchema>;

  /** Builds the OneStream XML for a deploy request (shared by the sync route and deploy jobs). */
  async function buildDeployPayload(input: DeployInput) {
    const { projectId, dimensionIds } = input;
    const project = await repos.projects.get(projectId);
    if (!project) return { error: { status: 404, message: "Project not found" } } as const;

    const dimensions = await repos.dimensions.listByProject(projectId);
    const filteredDimensions = dimensionIds?.length ? dimensions.filter(d => dimensionIds.includes(d.id)) : dimensions;
    if (filteredDimensions.length === 0) return { error: { status: 400, message: "No dimensions to deploy" } } as const;

    if (dimensionIds?.length) {
      for (const dimensionId of dimensionIds) {
        await assertDimensionExportWithinMemberLimit(repos, dimensionId, "environment-xml", config);
      }
    } else {
      await assertProjectExportWithinMemberLimit(repos, projectId, "environment-xml", config);
    }

    // Only approved metadata goes to OneStream: pending developer changes are replaced by their
    // original values (pending additions are left out entirely).
    const { members, relationships, pendingCount } = await loadApprovedProjectRows(repos, projectId);
    const varyingPropertyValues = await repos.varyingProperties.listVaryingPropertyValues(projectId);
    const xml = exportProjectXml(
      { project, dimensions: filteredDimensions, members, relationships, varyingPropertyValues },
      {
        oneStreamVersionFallback: config.application.oneStreamVersionFallback,
        prettyPrint: config.export.xml.prettyPrint,
        skipBlankMemberRows: config.export.xml.skipBlankMemberRows,
        skipFormulaErrors: config.export.xml.skipFormulaErrors,
        includeDimensionSourceAttributes: config.export.xml.includeDimensionSourceAttributes
      }
    );
    const selectedIds = new Set(filteredDimensions.map(d => d.id));
    return {
      xml,
      dimensionTypes: filteredDimensions.map(d => d.dimensionType),
      memberCount: members.filter(m => selectedIds.has(m.dimensionId)).length,
      relationshipCount: relationships.filter(r => selectedIds.has(r.dimensionId)).length,
      pendingChangesExcluded: pendingCount
    } as const;
  }

  /** Pulling OneStream data into a project overwrites its rows; pending developer changes must be decided first. */
  async function sendPendingConflict(res: import("express").Response, projectId: string): Promise<boolean> {
    const pending = await repos.changeRequests.listPendingRowsForProject(projectId);
    if (pending.length === 0) return false;
    res.status(409).json({
      error: `This project has ${pending.length} pending change(s) awaiting approval. Approve or decline them before pulling from OneStream.`,
      code: "PENDING_APPROVAL"
    });
    return true;
  }

  /**
   * workflows.requireApprovalForDeploy: committing to OneStream waits until every submitted developer
   * change request for the project has been decided (validate-only runs are always allowed).
   */
  async function sendUndecidedRequests(res: import("express").Response, projectId: string, mode: string | undefined): Promise<boolean> {
    if (mode === "validate" || !config.workflows?.requireApprovalForDeploy) return false;
    const submitted = await repos.changeRequests.listRequests({ projectId, statuses: ["submitted"] });
    if (submitted.length === 0) return false;
    res.status(409).json({
      error: `${submitted.length} change request(s) for this project are waiting for approval. Approve or decline them before committing to OneStream.`,
      code: "CHANGE_REQUESTS_PENDING"
    });
    return true;
  }

  function previewParsedXml(env: Environment, xml: string, createdBy: string) {
    try {
      const parsed = parseOneStreamXml(xml, {
        projectName: env.appName || env.name,
        sourceFileName: `${env.name}-pull-${Date.now()}.xml`,
        createdBy
      });
      return { importSummary: parsed.importSummary, warningCount: parsed.importSummary?.warnings?.length ?? 0 };
    } catch (parseErr) {
      return { importSummary: { parseError: parseErr instanceof Error ? parseErr.message : "Failed to parse pulled XML" }, warningCount: 0 };
    }
  }

  // List environments (credentials redacted)
  router.get("/", async (_req, res) => {
    res.json(await repos.environments.list());
  });

  // Create environment
  router.post("/", async (req, res) => {
    const parsed = createEnvironmentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const urlErrors = invalidOneStreamUrls(parsed.data.type, { baseUrl: parsed.data.baseUrl, apiBaseUrl: parsed.data.apiBaseUrl });
    if (urlErrors.length) return res.status(400).json({ error: urlErrors.join("; ") });
    const env = await repos.environments.create({
      ...parsed.data,
      createdBy: req.user?.id ?? "system"
    });
    res.status(201).json(env);
  });

  // Update environment
  router.patch("/:id", async (req, res) => {
    const parsed = updateEnvironmentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const current = await repos.environments.getSafe(req.params.id);
    if (!current) return res.status(404).json({ error: "Environment not found" });
    const urlErrors = invalidOneStreamUrls(parsed.data.type ?? current.type, { baseUrl: parsed.data.baseUrl, apiBaseUrl: parsed.data.apiBaseUrl });
    if (urlErrors.length) return res.status(400).json({ error: urlErrors.join("; ") });
    const updated = await repos.environments.update(req.params.id, parsed.data);
    if (!updated) return res.status(404).json({ error: "Environment not found" });
    res.json(updated);
  });

  // Delete environment
  router.delete("/:id", async (req, res) => {
    const existing = await repos.environments.getSafe(req.params.id);
    if (!existing) return res.status(404).json({ error: "Environment not found" });
    await repos.environments.delete(req.params.id);
    res.json({ ok: true });
  });

  // Test connection
  router.post("/:id/test-connection", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    try {
      const client = await createOneStreamClient(env);
      const result = await client.testConnection();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Connection test failed" });
    }
  });

  // Step-by-step connectivity check (egress, credentials, Logon, OpenApplication, DimBuilder adapter)
  router.post("/:id/diagnose", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    const client = await createOneStreamClient(env);
    res.json(await client.diagnose());
  });

  // Live list of dimensions in the OneStream application
  router.get("/:id/dimensions", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    try {
      const client = await createOneStreamClient(env);
      res.json(await client.listDimensions());
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : "Could not list OneStream dimensions" });
    }
  });

  // Start a background pull; poll GET /jobs/:jobId, then commit with { jobId } on /:id/pull/commit
  router.post("/:id/pull-jobs", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    const parsed = pullJobSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    const dimensions = parsed.data.dimensions ?? [];
    const createdBy = req.user?.id ?? "system";
    const job = createJob({
      kind: "pull",
      environmentId: env.id,
      createdBy,
      message: dimensions.length ? `Queued pull of ${dimensions.length} dimension(s)` : "Queued pull of all dimensions"
    });
    runJob(job.id, async (progress) => {
      const client = await createOneStreamClient(env);
      const result = await client.pullDimensions(dimensions, progress);
      setJobPayload(job.id, result.dimensionsXml);
      const jobResult: OneStreamPullJobResult = {
        dimensionCount: result.dimensionCount,
        xmlLength: result.dimensionsXml.length,
        pulledAt: result.pulledAt,
        preview: previewParsedXml(env, result.dimensionsXml, createdBy)
      };
      return jobResult;
    });
    res.status(202).json(getJob(job.id));
  });

  // Start a background validate/commit export to OneStream
  router.post("/:id/deploy-jobs", async (req, res) => {
    try {
      const env = await repos.environments.getById(req.params.id);
      if (!env) return res.status(404).json({ error: "Environment not found" });
      const parsed = deploySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
      const mode: OneStreamLoadMode = parsed.data.mode ?? "validate";
      if (await sendUndecidedRequests(res, parsed.data.projectId, mode)) return;
      const payload = await buildDeployPayload(parsed.data);
      if ("error" in payload && payload.error) return res.status(payload.error.status).json({ error: payload.error.message });
      const { xml, dimensionTypes } = payload as Exclude<typeof payload, { error: unknown }>;
      const initiatedBy = req.user?.id ?? "system";
      const job = createJob({
        kind: "deploy",
        environmentId: env.id,
        projectId: parsed.data.projectId,
        createdBy: initiatedBy,
        message: `Queued ${mode} of ${dimensionTypes.join(", ")}`
      });
      runJob(job.id, async (progress) => {
        const client = await createOneStreamClient(env);
        let deploymentId: string | null = null;
        try {
          const result = await client.pushXml(xml, dimensionTypes, mode, progress);
          if (mode === "commit") {
            const deployment = await repos.deployments.create({
              environmentId: env.id,
              projectId: parsed.data.projectId,
              changeSetId: parsed.data.changeSetId,
              status: result.success ? "success" : "failed",
              xmlPayload: xml,
              comment: parsed.data.comment ?? "",
              initiatedBy,
              dimensionResults: result.results
            });
            deploymentId = deployment.id;
          }
          const jobResult: OneStreamDeployJobResult = {
            mode,
            deploymentId,
            report: result.report ?? { success: result.success, mode, errors: [], dimensions: [] }
          };
          if (!result.success && mode === "commit") {
            throw new Error(`OneStream rejected the load: ${result.results.filter(r => r.status === "failed").map(r => `${r.dimensionName}: ${r.message}`).join(" | ")}`);
          }
          return jobResult;
        } catch (err) {
          if (mode === "commit" && !deploymentId) {
            await repos.deployments.create({
              environmentId: env.id,
              projectId: parsed.data.projectId,
              changeSetId: parsed.data.changeSetId,
              status: "failed",
              xmlPayload: xml,
              comment: parsed.data.comment ?? "",
              initiatedBy,
              dimensionResults: dimensionTypes.map(dt => ({
                dimensionType: dt,
                dimensionName: dt,
                status: "failed" as const,
                message: err instanceof Error ? err.message : "Deploy failed"
              }))
            });
          }
          throw err;
        }
      });
      res.status(202).json(getJob(job.id));
    } catch (error) {
      if (sendExportLimitError(res, error)) return;
      throw error;
    }
  });

  router.get("/jobs/:jobId", async (req, res) => {
    const job = await findJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: "Job not found or expired - run the pull again" });
    res.json(job);
  });

  router.post("/jobs/:jobId/cancel", async (req, res) => {
    if (!requestCancel(req.params.jobId)) return res.status(409).json({ error: "Job is not running" });
    res.json(getJob(req.params.jobId));
  });

  router.post("/jobs/:jobId/resume", async (req, res) => {
    try {
      res.json(await resumeJob(req.params.jobId));
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : "Cannot resume" });
    }
  });

  router.get("/:id/jobs", async (req, res) => {
    res.json(await listEnvironmentJobs(req.params.id));
  });

  // --- Large-scale pipelines (paged extract, staged commit, batched export, delta sync) ---

  router.post("/:id/bulk/pull", async (req, res) => {
    const parsed = bulkPullSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (parsed.data.projectId && !(await repos.projects.get(parsed.data.projectId))) return res.status(404).json({ error: "Project not found" });
    if (parsed.data.projectId && await sendPendingConflict(res, parsed.data.projectId)) return;
    try {
      res.status(202).json(await startBulkPull(repos, config, req.params.id, parsed.data, req.user?.id ?? "system"));
    } catch (err) {
      sendJobStartError(res, err);
    }
  });

  router.post("/:id/bulk/export", async (req, res) => {
    const parsed = bulkExportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (!(await repos.projects.get(parsed.data.projectId))) return res.status(404).json({ error: "Project not found" });
    if (await sendUndecidedRequests(res, parsed.data.projectId, parsed.data.mode)) return;
    try {
      res.status(202).json(await startBulkExport(repos, config, req.params.id, parsed.data, req.user?.id ?? "system"));
    } catch (err) {
      sendJobStartError(res, err);
    }
  });

  router.post("/:id/bulk/sync", async (req, res) => {
    const parsed = syncSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (parsed.data.apply && !parsed.data.projectId) return res.status(400).json({ error: "projectId is required when apply is true" });
    if (parsed.data.apply && parsed.data.projectId && await sendPendingConflict(res, parsed.data.projectId)) return;
    try {
      res.status(202).json(await startSync(repos, config, req.params.id, parsed.data, req.user?.id ?? "system"));
    } catch (err) {
      sendJobStartError(res, err);
    }
  });

  // Scheduled near-real-time sync (run by the job scheduler; default every 5 minutes).
  router.post("/:id/sync-schedules", async (req, res) => {
    const parsed = syncScheduleSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    const env = await repos.environments.getSafe(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    if (!(await repos.projects.get(parsed.data.projectId))) return res.status(404).json({ error: "Project not found" });
    const schedule = await repos.scheduledJobs.create({
      projectId: parsed.data.projectId,
      name: parsed.data.name ?? `OneStream ${parsed.data.apply ? "sync" : "drift check"} - ${env.name}`,
      triggerType: "cron",
      triggerConfig: { cron: parsed.data.cron },
      actionType: "onestream_sync",
      actionConfig: { environmentId: env.id, dimensions: parsed.data.dimensions, apply: parsed.data.apply },
      createdBy: req.user?.id ?? "system"
    });
    res.status(201).json(schedule);
  });

  router.get("/:id/sync-schedules", async (req, res) => {
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : "";
    if (!projectId) return res.status(400).json({ error: "projectId is required" });
    const jobs = await repos.scheduledJobs.listByProject(projectId);
    res.json(jobs.filter((job) => job.actionType === "onestream_sync" && (job.actionConfig as { environmentId?: string }).environmentId === req.params.id));
  });

  router.delete("/:id/sync-schedules/:scheduleId", async (req, res) => {
    await repos.scheduledJobs.delete(req.params.scheduleId);
    res.json({ ok: true });
  });

  // Pull dimensions from environment (preview by default; pass ?commit=true with a
  // prior preview's xml to actually write it into a project via /:id/pull/commit)
  router.post("/:id/pull", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    try {
      const client = await createOneStreamClient(env);
      const dimensionNames = Array.isArray(req.body?.dimensionTypes) ? req.body.dimensionTypes as string[] : undefined;
      const result = await client.pullDimensions(dimensionNames);
      res.json({ ...result, preview: previewParsedXml(env, result.dimensionsXml, req.user?.id ?? "system") });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Pull failed" });
    }
  });

  // Commit a pulled payload into a new or existing project. Prefer { jobId } (XML kept server-side);
  // { xml } is still accepted from the legacy synchronous /pull response.
  router.post("/:id/pull/commit", async (req, res) => {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    const { xml: bodyXml, jobId, projectId, description } = req.body as { xml?: string; jobId?: string; projectId?: string; description?: string };
    let xml = typeof bodyXml === "string" ? bodyXml : undefined;
    if (jobId) {
      const job = getJob(jobId);
      if (!job || job.environmentId !== env.id || job.kind !== "pull") return res.status(404).json({ error: "Pull job not found or expired - run the pull again" });
      if (job.status !== "succeeded") return res.status(409).json({ error: `Pull job is ${job.status}` });
      xml = getJobPayload(jobId) ?? undefined;
    }
    if (!xml) return res.status(400).json({ error: "jobId (from /pull-jobs) or xml is required" });
    if (projectId && await sendPendingConflict(res, projectId)) return;
    try {
      const parsed = parseOneStreamXml(xml, {
        projectName: env.appName || env.name,
        sourceFileName: `${env.name}-pull-${Date.now()}.xml`,
        createdBy: req.user?.id ?? "system"
      });
      const { project, importSummary } = await commitParsedProject(repos, config, parsed, {
        targetProjectId: projectId,
        fileName: `${env.name}-pull.xml`,
        versionDescription: description ?? `Pulled from environment "${env.name}"`,
        createdBy: req.user?.id ?? "system",
        createAuditAction: "project.pullFromEnvironment"
      });
      res.json({ project, importSummary });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Commit failed" });
    }
  });

  // Deploy to environment (pass ?preview=true to build and return the XML without pushing it)
  router.post("/:id/deploy", async (req, res) => {
    try {
    const env = await repos.environments.getById(req.params.id);
    if (!env) return res.status(404).json({ error: "Environment not found" });
    const isPreview = req.query.preview === "true";

    const parsed = deploySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }

    const { projectId, changeSetId, dimensionIds, comment } = parsed.data;
    const project = await repos.projects.get(projectId);
    if (!project) return res.status(404).json({ error: "Project not found" });
    if (!isPreview && await sendUndecidedRequests(res, projectId, parsed.data.mode ?? "commit")) return;

    // Build snapshot and export XML
    const dimensions = await repos.dimensions.listByProject(projectId);
    const filteredDimensions = dimensionIds?.length
      ? dimensions.filter(d => dimensionIds.includes(d.id))
      : dimensions;

    if (filteredDimensions.length === 0) {
      return res.status(400).json({ error: "No dimensions to deploy" });
    }

    if (dimensionIds?.length) {
      for (const dimensionId of dimensionIds) {
        await assertDimensionExportWithinMemberLimit(repos, dimensionId, "environment-xml", config);
      }
    } else {
      await assertProjectExportWithinMemberLimit(repos, projectId, "environment-xml", config);
    }

    const { members, relationships, pendingCount } = await loadApprovedProjectRows(repos, projectId);
    const varyingPropertyValues = await repos.varyingProperties.listVaryingPropertyValues(projectId);

    const xml = exportProjectXml(
      { project, dimensions: filteredDimensions, members, relationships, varyingPropertyValues },
      {
        oneStreamVersionFallback: config.application.oneStreamVersionFallback,
        prettyPrint: config.export.xml.prettyPrint,
        skipBlankMemberRows: config.export.xml.skipBlankMemberRows,
        skipFormulaErrors: config.export.xml.skipFormulaErrors,
        includeDimensionSourceAttributes: config.export.xml.includeDimensionSourceAttributes
      }
    );

    const dimensionTypes = filteredDimensions.map(d => d.dimensionType);

    if (isPreview) {
      return res.json({
        preview: true,
        xml,
        dimensionTypes,
        memberCount: members.length,
        relationshipCount: relationships.length,
        pendingChangesExcluded: pendingCount
      });
    }

    try {
      const client = await createOneStreamClient(env);
      const result = await client.pushXml(xml, dimensionTypes, parsed.data.mode ?? "commit");

      const deployment = await repos.deployments.create({
        environmentId: env.id,
        projectId,
        changeSetId,
        status: result.success ? "success" : "failed",
        xmlPayload: xml,
        comment: comment ?? "",
        initiatedBy: req.user?.id ?? "system",
        dimensionResults: result.results
      });

      res.status(201).json(deployment);
    } catch (err) {
      const deployment = await repos.deployments.create({
        environmentId: env.id,
        projectId,
        changeSetId,
        status: "failed",
        xmlPayload: xml,
        comment: comment ?? "",
        initiatedBy: req.user?.id ?? "system",
        dimensionResults: dimensionTypes.map(dt => ({
          dimensionType: dt,
          dimensionName: dt,
          status: "failed" as const,
          message: err instanceof Error ? err.message : "Deploy failed"
        }))
      });
      res.status(500).json(deployment);
    }
    } catch (error) {
      if (sendExportLimitError(res, error)) return;
      throw error;
    }
  });

  // List deployments
  router.get("/deployments", async (req, res) => {
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    const environmentId = typeof req.query.environmentId === "string" ? req.query.environmentId : undefined;
    res.json(await repos.deployments.list({ projectId, environmentId }));
  });

  // Get deployment detail
  router.get("/deployments/:id", async (req, res) => {
    const deployment = await repos.deployments.getById(req.params.id);
    if (!deployment) return res.status(404).json({ error: "Deployment not found" });
    res.json(deployment);
  });

  // --- Promotion Pipelines ---

  router.get("/pipelines", async (_req, res) => {
    res.json(await repos.promotionPipelines.list());
  });

  router.post("/pipelines", async (req, res) => {
    const parsed = createPipelineSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const pipeline = await repos.promotionPipelines.create({
      ...parsed.data,
      createdBy: req.user?.id ?? "system"
    });
    res.status(201).json(pipeline);
  });

  router.patch("/pipelines/:id", async (req, res) => {
    const parsed = updatePipelineSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const updated = await repos.promotionPipelines.update(req.params.id, parsed.data);
    if (!updated) return res.status(404).json({ error: "Pipeline not found" });
    res.json(updated);
  });

  router.delete("/pipelines/:id", async (req, res) => {
    const existing = await repos.promotionPipelines.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Pipeline not found" });
    await repos.promotionPipelines.delete(req.params.id);
    res.json({ ok: true });
  });

  router.post("/pipelines/:id/promote", async (req, res) => {
    const pipeline = await repos.promotionPipelines.getById(req.params.id);
    if (!pipeline) return res.status(404).json({ error: "Pipeline not found" });

    const parsed = promoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }

    const { projectId, fromStageIndex, toStageIndex } = parsed.data;
    if (fromStageIndex >= pipeline.stages.length || toStageIndex >= pipeline.stages.length) {
      return res.status(400).json({ error: "Invalid stage index" });
    }

    const fromStage = pipeline.stages[fromStageIndex];
    const toStage = pipeline.stages[toStageIndex];

    const record = await repos.promotionHistory.create({
      pipelineId: pipeline.id,
      projectId,
      fromEnvironmentId: fromStage.environmentId,
      toEnvironmentId: toStage.environmentId,
      status: "success",
      promotedBy: req.user?.id ?? "system"
    });

    res.status(201).json(record);
  });

  // --- Sync Status ---

  router.get("/projects/:id/sync-status", async (req, res) => {
    const project = await repos.projects.get(req.params.id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    res.json(await getSyncStatusSummary(repos, req.params.id));
  });

  router.post("/sync-status/refresh", async (req, res) => {
    const { projectId, environmentId } = req.body as { projectId?: string; environmentId?: string };
    if (!projectId) return res.status(400).json({ error: "projectId is required" });
    const project = await repos.projects.get(projectId);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const statuses = await refreshSyncStatus(repos, projectId, environmentId);
    res.json(statuses);
  });

  // --- Environment Overrides ---

  router.get("/env-overrides", async (req, res) => {
    const environmentId = typeof req.query.environmentId === "string" ? req.query.environmentId : undefined;
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    res.json(await repos.environmentOverrides.list({ environmentId, projectId }));
  });

  router.post("/env-overrides", async (req, res) => {
    const parsed = createOverrideSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const override = await repos.environmentOverrides.create({
      ...parsed.data,
      createdBy: req.user?.id ?? "system"
    });
    res.status(201).json(override);
  });

  router.patch("/env-overrides/:id", async (req, res) => {
    const parsed = updateOverrideSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: parsed.error.issues.map(i => ({ path: i.path.join("."), message: i.message }))
      });
    }
    const updated = await repos.environmentOverrides.update(req.params.id, parsed.data);
    if (!updated) return res.status(404).json({ error: "Override not found" });
    res.json(updated);
  });

  router.delete("/env-overrides/:id", async (req, res) => {
    const existing = await repos.environmentOverrides.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: "Override not found" });
    await repos.environmentOverrides.delete(req.params.id);
    res.json({ ok: true });
  });

  return router;
}
