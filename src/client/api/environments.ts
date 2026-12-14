import type {
  ConnectionTestResult,
  CreateEnvironmentInput,
  DeploymentRecord,
  DeployRequest,
  DiagnoseResult,
  EnvironmentSafe,
  OneStreamDimensionInfo,
  OneStreamJob,
  PullResult,
  UpdateEnvironmentInput
} from "@shared/environmentTypes";
import type { ProjectRecord } from "@shared/types";
import { apiDelete, apiGet, apiPatchJson, apiPost } from "./core";

export function fetchEnvironments() {
  return apiGet<EnvironmentSafe[]>("/environments");
}

export function createEnvironment(body: CreateEnvironmentInput) {
  return apiPost<EnvironmentSafe>("/environments", body);
}

export function updateEnvironment(id: string, body: UpdateEnvironmentInput) {
  return apiPatchJson<EnvironmentSafe>(`/environments/${id}`, body);
}

export function deleteEnvironment(id: string) {
  return apiDelete(`/environments/${id}`);
}

export function testEnvironmentConnection(id: string) {
  return apiPost<ConnectionTestResult>(`/environments/${id}/test-connection`, {});
}

export function pullFromEnvironment(id: string) {
  return apiPost<PullResult & { preview?: { importSummary: Record<string, unknown>; warningCount: number } }>(
    `/environments/${id}/pull`,
    {}
  );
}

export function commitEnvironmentPull(id: string, body: { xml?: string; jobId?: string; projectId?: string; description?: string }) {
  return apiPost<{ project: ProjectRecord; importSummary: Record<string, unknown> }>(
    `/environments/${id}/pull/commit`,
    body
  );
}

export function diagnoseEnvironment(id: string) {
  return apiPost<DiagnoseResult>(`/environments/${id}/diagnose`, {});
}

export function fetchOneStreamDimensions(id: string) {
  return apiGet<OneStreamDimensionInfo[]>(`/environments/${id}/dimensions`);
}

export function startPullJob(id: string, dimensions: string[]) {
  return apiPost<OneStreamJob>(`/environments/${id}/pull-jobs`, { dimensions });
}

export function startDeployJob(id: string, body: DeployRequest) {
  return apiPost<OneStreamJob>(`/environments/${id}/deploy-jobs`, body);
}

export function fetchOneStreamJob(jobId: string) {
  return apiGet<OneStreamJob>(`/environments/jobs/${jobId}`);
}

/** Polls a background OneStream job until it finishes, reporting each update. */
export async function waitForOneStreamJob(
  job: OneStreamJob,
  onUpdate?: (job: OneStreamJob) => void,
  { intervalMs = 1500, timeoutMs = 30 * 60_000 }: { intervalMs?: number; timeoutMs?: number } = {}
): Promise<OneStreamJob> {
  const deadline = Date.now() + timeoutMs;
  let current = job;
  onUpdate?.(current);
  while (current.status === "queued" || current.status === "running") {
    if (Date.now() > deadline) throw new Error("Timed out waiting for OneStream");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    current = await fetchOneStreamJob(current.id);
    onUpdate?.(current);
  }
  return current;
}

// --- Large-scale pipelines ---

/** Bytes of OneStream XML per member, measured on General_Demo; used to pick the bulk path. */
export const ONESTREAM_BYTES_PER_MEMBER = 3700;
/** Pulls estimated above 20 MB use the paged bulk pipeline (commits straight into the project). */
export const ONESTREAM_BULK_THRESHOLD_BYTES = 20 * 1024 * 1024;

export function estimateOneStreamPullBytes(dimensions: OneStreamDimensionInfo[]): number {
  return dimensions.reduce((sum, d) => sum + Math.max(d.memberCount ?? 0, 1) * ONESTREAM_BYTES_PER_MEMBER, 0);
}

export function startBulkPullJob(id: string, body: { dimensions: string[]; projectId?: string; projectName?: string; description?: string }) {
  return apiPost<OneStreamJob>(`/environments/${id}/bulk/pull`, body);
}

export function startBulkExportJob(id: string, body: { projectId: string; dimensionIds?: string[]; mode: "validate" | "commit"; delta: boolean; mirror?: boolean; comment?: string }) {
  return apiPost<OneStreamJob>(`/environments/${id}/bulk/export`, body);
}

export function startSyncJob(id: string, body: {
  dimensions: string[];
  projectId?: string;
  apply: boolean;
  resolutions?: Record<string, Record<string, "mine" | "theirs">>;
  applyDeletions?: boolean;
}) {
  return apiPost<OneStreamJob>(`/environments/${id}/bulk/sync`, body);
}

export function cancelOneStreamJob(jobId: string) {
  return apiPost<OneStreamJob>(`/environments/jobs/${jobId}/cancel`, {});
}

export function resumeOneStreamJob(jobId: string) {
  return apiPost<OneStreamJob>(`/environments/jobs/${jobId}/resume`, {});
}

export function fetchEnvironmentJobs(id: string) {
  return apiGet<OneStreamJob[]>(`/environments/${id}/jobs`);
}

export interface OneStreamSyncSchedule {
  id: string;
  projectId: string;
  name: string;
  triggerConfig: { cron?: string };
  actionConfig: { environmentId?: string; dimensions?: string[]; apply?: boolean };
  status: string;
  createdAt: string;
}

export function fetchSyncSchedules(id: string, projectId: string) {
  return apiGet<OneStreamSyncSchedule[]>(`/environments/${id}/sync-schedules?projectId=${encodeURIComponent(projectId)}`);
}

export function createSyncSchedule(id: string, body: { projectId: string; dimensions: string[]; apply: boolean; cron: string }) {
  return apiPost<OneStreamSyncSchedule>(`/environments/${id}/sync-schedules`, body);
}

export function deleteSyncSchedule(id: string, scheduleId: string) {
  return apiDelete(`/environments/${id}/sync-schedules/${scheduleId}`);
}

export function deployToEnvironment(id: string, body: DeployRequest) {
  return apiPost<DeploymentRecord>(`/environments/${id}/deploy`, body);
}

export function fetchDeployments(params: { projectId?: string; environmentId?: string } = {}) {
  const query = new URLSearchParams();
  if (params.projectId) query.set("projectId", params.projectId);
  if (params.environmentId) query.set("environmentId", params.environmentId);
  const qs = query.toString();
  return apiGet<Omit<DeploymentRecord, "xmlPayload" | "dimensionResults">[]>(
    `/environments/deployments${qs ? `?${qs}` : ""}`
  );
}

export function fetchDeployment(id: string) {
  return apiGet<DeploymentRecord>(`/environments/deployments/${id}`);
}
