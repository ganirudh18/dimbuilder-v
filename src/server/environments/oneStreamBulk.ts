import type { AppConfig } from "../../shared/appConfigTypes";
import type { OneStreamJob } from "../../shared/environmentTypes";
import { createOneStreamClient } from "../connectors/onestream";
import { createBulkPullHandler, type BulkPullParams } from "../connectors/onestream/bulk/bulkImport";
import { createBulkExportHandler, type BulkExportParams } from "../connectors/onestream/bulk/bulkExport";
import { createSyncHandler, type SyncParams } from "../connectors/onestream/bulk/bulkSync";
import type { Repositories } from "../db/repositories";
import {
  configureOneStreamJobStore,
  createJob,
  getJob,
  hasActiveJob,
  markInterruptedJobs,
  registerJobResumer,
  runJob
} from "./oneStreamJobs";

/**
 * Entry points for the large-scale OneStream pipelines (bulk import, bulk export, delta sync),
 * shared by the API routes and the job scheduler. One bulk job per environment runs at a time so
 * OneStream's transfer table and the target project are never written by two jobs at once.
 */

let initialized = false;
let current: { repos: Repositories; config: AppConfig } | null = null;

export function initOneStreamBulk(repos: Repositories, config: AppConfig): void {
  configureOneStreamJobStore(repos);
  current = { repos, config };
  if (initialized) return;
  initialized = true;

  const handlerFor = (job: OneStreamJob, params: Record<string, unknown>) => {
    return async (...args: Parameters<Parameters<typeof runJob>[1]>) => {
      // Resolve at run time so resumes always use the live database connection.
      const { repos: liveRepos, config: liveConfig } = current!;
      const env = await liveRepos.environments.getById(job.environmentId);
      if (!env) throw new Error("Environment no longer exists");
      const bulk = (await createOneStreamClient(env)).bulk();
      if (job.kind === "bulk_pull") return createBulkPullHandler(liveRepos, liveConfig, env, bulk, params as unknown as BulkPullParams, job.createdBy)(...args);
      if (job.kind === "bulk_export") return createBulkExportHandler(liveRepos, env, bulk, params as unknown as BulkExportParams, job.createdBy)(...args);
      return createSyncHandler(liveRepos, env, bulk, params as unknown as SyncParams)(...args);
    };
  };
  registerJobResumer("bulk_pull", handlerFor);
  registerJobResumer("bulk_export", handlerFor);
  registerJobResumer("sync", handlerFor);
  void markInterruptedJobs().catch(() => undefined);
}

const BULK_KINDS: OneStreamJob["kind"][] = ["bulk_pull", "bulk_export", "sync"];

function assertNoActiveJob(environmentId: string): void {
  const active = hasActiveJob(environmentId, BULK_KINDS);
  if (active) {
    const error = new Error(`Another OneStream job (${active.kind}, ${active.id}) is running for this environment. Wait for it or cancel it.`);
    (error as Error & { status?: number }).status = 409;
    throw error;
  }
}

async function start(
  repos: Repositories,
  config: AppConfig,
  environmentId: string,
  kind: "bulk_pull" | "bulk_export" | "sync",
  params: BulkPullParams | BulkExportParams | SyncParams,
  createdBy: string,
  message: string
): Promise<OneStreamJob> {
  initOneStreamBulk(repos, config);
  assertNoActiveJob(environmentId);
  const env = await repos.environments.getById(environmentId);
  if (!env) throw Object.assign(new Error("Environment not found"), { status: 404 });
  const projectId = "projectId" in params ? params.projectId ?? null : null;
  const job = createJob({ kind, environmentId, projectId, createdBy, message, params: params as unknown as Record<string, unknown> });
  const bulk = (await createOneStreamClient(env)).bulk();
  if (kind === "bulk_pull") runJob(job.id, createBulkPullHandler(repos, config, env, bulk, params as BulkPullParams, createdBy));
  else if (kind === "bulk_export") runJob(job.id, createBulkExportHandler(repos, env, bulk, params as BulkExportParams, createdBy));
  else runJob(job.id, createSyncHandler(repos, env, bulk, params as SyncParams));
  return getJob(job.id)!;
}

export function startBulkPull(repos: Repositories, config: AppConfig, environmentId: string, params: BulkPullParams, createdBy: string) {
  return start(repos, config, environmentId, "bulk_pull", params, createdBy,
    `Queued bulk import of ${params.dimensions.length ? `${params.dimensions.length} dimension(s)` : "all dimensions"}`);
}

export function startBulkExport(repos: Repositories, config: AppConfig, environmentId: string, params: BulkExportParams, createdBy: string) {
  return start(repos, config, environmentId, "bulk_export", params, createdBy,
    `Queued ${params.delta ? "changes-only" : "full"} ${params.mode} export`);
}

export function startSync(repos: Repositories, config: AppConfig, environmentId: string, params: SyncParams, createdBy: string) {
  return start(repos, config, environmentId, "sync", params, createdBy,
    `Queued ${params.apply ? "sync" : "drift check"} of ${params.dimensions.length} dimension(s)`);
}
