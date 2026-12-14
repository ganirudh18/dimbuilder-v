import { nanoid } from "nanoid";
import { logger } from "../logger";

/**
 * In-process registry of long-running imports.
 *
 * Snowpark Container Services ingress closes any connection that is idle for 90 seconds, and parsing
 * plus persisting a large OneStream XML can take longer than that. Imports therefore run in the
 * background and the browser polls GET /api/import/jobs/:id. The service runs a single instance,
 * so in-memory state is sufficient; finished jobs are kept for an hour.
 */

export type ImportJobStatus = "running" | "succeeded" | "failed";

export interface ImportJob {
  id: string;
  ownerId: string;
  kind: string;
  fileName: string;
  status: ImportJobStatus;
  phase: string;
  startedAt: string;
  finishedAt?: string;
  result?: unknown;
  error?: string;
  errorStatus?: number;
}

const JOB_TTL_MS = 60 * 60 * 1000;
const jobs = new Map<string, ImportJob>();

function prune(): void {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.finishedAt && Date.parse(job.finishedAt) < cutoff) jobs.delete(id);
  }
}

export function startImportJob(
  input: { ownerId: string; kind: string; fileName: string },
  work: (setPhase: (phase: string) => void) => Promise<unknown>
): ImportJob {
  prune();
  const job: ImportJob = {
    id: nanoid(),
    ownerId: input.ownerId,
    kind: input.kind,
    fileName: input.fileName,
    status: "running",
    phase: "Parsing file",
    startedAt: new Date().toISOString()
  };
  jobs.set(job.id, job);
  void work((phase) => { job.phase = phase; })
    .then((result) => {
      job.status = "succeeded";
      job.phase = "Done";
      job.result = result;
    })
    .catch((error: unknown) => {
      job.status = "failed";
      job.phase = "Failed";
      job.error = (error instanceof Error ? error.message : String(error)).split("\nSQL:")[0];
      const status = (error as { status?: unknown })?.status;
      job.errorStatus = typeof status === "number" ? status : 500;
      logger.error({ err: error, jobId: job.id, kind: job.kind }, "Import job failed");
    })
    .finally(() => {
      job.finishedAt = new Date().toISOString();
    });
  return job;
}

export function getImportJob(id: string, ownerId: string): ImportJob | null {
  const job = jobs.get(id);
  return job && job.ownerId === ownerId ? job : null;
}
