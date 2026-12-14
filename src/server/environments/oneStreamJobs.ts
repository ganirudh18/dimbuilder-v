import { nanoid } from "nanoid";
import type { OneStreamJob, OneStreamJobKind } from "../../shared/environmentTypes";
import type { OneStreamJobRow, Repositories } from "../db/repositories";

/**
 * Registry for long-running OneStream pulls/exports/syncs. The request that starts a job returns
 * immediately and the browser polls, so slow transfers never hold a request open through the SPCS
 * ingress.
 *
 * Jobs are kept in memory for fast polling and, once configureOneStreamJobStore() has been called,
 * written through to the onestream_jobs table with their parameters and checkpoints. After a
 * restart, jobs that were running are marked failed-but-resumable; resumeJob() re-runs the
 * registered handler, which continues from the stored checkpoint. Small-pull XML payloads stay in
 * memory only (they are cheap to re-pull).
 */

const JOB_TTL_MS = 2 * 60 * 60_000;
const MAX_JOBS = 200;
const PROGRESS_PERSIST_INTERVAL_MS = 2000;

interface JobEntry {
  job: OneStreamJob;
  payload: string | null;
  params: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  cancelRequested: boolean;
  lastPersistedAt: number;
}

export type JobProgress = (completed: number, total: number, message: string) => void;

export interface JobContext {
  jobId: string;
  params: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  saveCheckpoint(checkpoint: Record<string, unknown>): Promise<void>;
  /** Throws JobCancelledError when the user asked to cancel. Call between units of work. */
  throwIfCancelled(): void;
}

export class JobCancelledError extends Error {
  constructor() {
    super("Cancelled by user");
    this.name = "JobCancelledError";
  }
}

type JobHandler = (progress: JobProgress, ctx: JobContext) => Promise<OneStreamJob["result"]>;

const jobs = new Map<string, JobEntry>();
const resumers = new Map<OneStreamJobKind, (job: OneStreamJob, params: Record<string, unknown>) => JobHandler>();
let store: Repositories["oneStreamJobs"] | null = null;

export function configureOneStreamJobStore(repos: Pick<Repositories, "oneStreamJobs">): void {
  store = repos.oneStreamJobs;
}

/** Registers how to rebuild a job's work function from its stored params (used by resumeJob). */
export function registerJobResumer(kind: OneStreamJobKind, factory: (job: OneStreamJob, params: Record<string, unknown>) => JobHandler): void {
  resumers.set(kind, factory);
}

function toRow(entry: JobEntry): OneStreamJobRow {
  const { job } = entry;
  return {
    id: job.id,
    kind: job.kind,
    environmentId: job.environmentId,
    projectId: job.projectId,
    status: job.status,
    message: job.message,
    progress: job.progress,
    params: entry.params,
    checkpoint: entry.checkpoint,
    result: job.result,
    error: job.error,
    createdBy: job.createdBy,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function fromRow(row: OneStreamJobRow): JobEntry {
  return {
    job: {
      id: row.id,
      kind: row.kind as OneStreamJobKind,
      environmentId: row.environmentId,
      projectId: row.projectId,
      status: row.status as OneStreamJob["status"],
      message: row.message,
      progress: row.progress,
      error: row.error,
      result: row.result as OneStreamJob["result"],
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      resumable: row.status === "failed" && resumers.has(row.kind as OneStreamJobKind) && Object.keys(row.checkpoint).length > 0
    },
    payload: null,
    params: row.params,
    checkpoint: row.checkpoint,
    cancelRequested: false,
    lastPersistedAt: Date.now()
  };
}

async function persist(entry: JobEntry): Promise<void> {
  if (!store) return;
  entry.lastPersistedAt = Date.now();
  try {
    await store.upsert(toRow(entry));
  } catch (err) {
    // Persistence must never break the job itself; the in-memory copy stays authoritative.
    // eslint-disable-next-line no-console
    console.warn(`[oneStreamJobs] could not persist job ${entry.job.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function prune(): void {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, entry] of jobs) {
    const finished = entry.job.status !== "queued" && entry.job.status !== "running";
    if (finished && Date.parse(entry.job.updatedAt) < cutoff) jobs.delete(id);
  }
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value;
    if (oldest === undefined) break;
    jobs.delete(oldest);
  }
}

export function createJob(input: {
  kind: OneStreamJobKind;
  environmentId: string;
  projectId?: string | null;
  createdBy: string;
  message: string;
  params?: Record<string, unknown>;
}): OneStreamJob {
  prune();
  const timestamp = new Date().toISOString();
  const job: OneStreamJob = {
    id: nanoid(),
    kind: input.kind,
    environmentId: input.environmentId,
    projectId: input.projectId ?? null,
    status: "queued",
    message: input.message,
    progress: { completed: 0, total: 1 },
    error: null,
    result: null,
    createdBy: input.createdBy,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  const entry: JobEntry = { job, payload: null, params: input.params ?? {}, checkpoint: {}, cancelRequested: false, lastPersistedAt: 0 };
  jobs.set(job.id, entry);
  void persist(entry);
  return job;
}

export function updateJob(id: string, patch: Partial<Omit<OneStreamJob, "id" | "kind" | "environmentId" | "createdAt">>): OneStreamJob | null {
  const entry = jobs.get(id);
  if (!entry) return null;
  const statusChanged = patch.status !== undefined && patch.status !== entry.job.status;
  entry.job = { ...entry.job, ...patch, updatedAt: new Date().toISOString() };
  if (statusChanged || patch.result !== undefined || patch.error !== undefined || patch.projectId !== undefined ||
      Date.now() - entry.lastPersistedAt >= PROGRESS_PERSIST_INTERVAL_MS) {
    void persist(entry);
  }
  return entry.job;
}

export function setJobPayload(id: string, payload: string): void {
  const entry = jobs.get(id);
  if (entry) entry.payload = payload;
}

export function getJob(id: string): OneStreamJob | null {
  return jobs.get(id)?.job ?? null;
}

/** Like getJob, but also finds jobs from before a restart in the database. */
export async function findJob(id: string): Promise<OneStreamJob | null> {
  const live = jobs.get(id);
  if (live) return live.job;
  if (!store) return null;
  const row = await store.get(id);
  if (!row) return null;
  const entry = fromRow(row);
  jobs.set(id, entry);
  return entry.job;
}

export function getJobPayload(id: string): string | null {
  return jobs.get(id)?.payload ?? null;
}

export function requestCancel(id: string): boolean {
  const entry = jobs.get(id);
  if (!entry || (entry.job.status !== "running" && entry.job.status !== "queued")) return false;
  entry.cancelRequested = true;
  updateJob(id, { message: "Cancelling..." });
  return true;
}

/** True if another bulk job for the same environment is still active. */
export function hasActiveJob(environmentId: string, kinds: OneStreamJobKind[]): OneStreamJob | null {
  for (const entry of jobs.values()) {
    if (entry.job.environmentId === environmentId && kinds.includes(entry.job.kind) &&
        (entry.job.status === "queued" || entry.job.status === "running")) {
      return entry.job;
    }
  }
  return null;
}

/** Runs work in the background, recording progress, checkpoints, success, failure or cancellation. */
export function runJob(id: string, work: JobHandler): void {
  const entry = jobs.get(id);
  if (!entry) return;
  updateJob(id, { status: "running", error: null, resumable: false });
  const progress: JobProgress = (completed, total, message) => {
    updateJob(id, { progress: { completed, total: Math.max(total, 1) }, message });
  };
  const ctx: JobContext = {
    jobId: id,
    params: entry.params,
    get checkpoint() {
      return entry.checkpoint;
    },
    async saveCheckpoint(checkpoint) {
      entry.checkpoint = checkpoint;
      await persist(entry);
    },
    throwIfCancelled() {
      if (entry.cancelRequested) throw new JobCancelledError();
    }
  };
  void work(progress, ctx).then(
    (result) => {
      updateJob(id, { status: "succeeded", result, message: "Completed", progress: { completed: 1, total: 1 }, resumable: false });
    },
    (err: unknown) => {
      if (err instanceof JobCancelledError) {
        updateJob(id, { status: "cancelled", error: null, message: "Cancelled", resumable: resumers.has(entry.job.kind) });
        return;
      }
      updateJob(id, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        message: "Failed",
        resumable: resumers.has(entry.job.kind) && Object.keys(entry.checkpoint).length > 0
      });
    }
  );
}

/** Re-runs a failed/cancelled/interrupted job from its last checkpoint. */
export async function resumeJob(id: string): Promise<OneStreamJob> {
  const job = await findJob(id);
  if (!job) throw new Error("Job not found");
  if (job.status === "running" || job.status === "queued") throw new Error("Job is still running");
  const factory = resumers.get(job.kind);
  if (!factory) throw new Error(`Jobs of kind ${job.kind} cannot be resumed - start a new one`);
  const entry = jobs.get(id)!;
  entry.cancelRequested = false;
  runJob(id, factory(job, entry.params));
  return jobs.get(id)!.job;
}

/** On startup: jobs that were running when the service stopped can no longer finish by themselves. */
export async function markInterruptedJobs(): Promise<number> {
  if (!store) return 0;
  const rows = await store.listByStatus(["queued", "running"]);
  for (const row of rows) {
    const entry = fromRow(row);
    entry.job = {
      ...entry.job,
      status: "failed",
      error: "Interrupted by a service restart. Use Resume to continue from the last checkpoint.",
      message: "Interrupted",
      updatedAt: new Date().toISOString(),
      resumable: resumers.has(entry.job.kind)
    };
    jobs.set(row.id, entry);
    await persist(entry);
  }
  return rows.length;
}

export async function listEnvironmentJobs(environmentId: string): Promise<OneStreamJob[]> {
  if (!store) return [...jobs.values()].filter((e) => e.job.environmentId === environmentId).map((e) => e.job);
  const rows = await store.listByEnvironment(environmentId);
  return rows.map((row) => jobs.get(row.id)?.job ?? fromRow(row).job);
}

/** Test helper. */
export function clearJobs(): void {
  jobs.clear();
}
