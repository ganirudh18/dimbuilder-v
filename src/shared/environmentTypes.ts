export type EnvironmentType = "onestream" | "mock";

/** How dimbuilder authenticates to the OneStream REST API. */
export type EnvironmentAuthMode = "pat" | "azure_ad";

export const DEFAULT_ONESTREAM_ADAPTER_NAME = "DimBuilder_Api";

export type DeploymentStatus = "pending" | "in_progress" | "success" | "failed";

export interface Environment {
  id: string;
  name: string;
  type: EnvironmentType;
  /** OneStream web server URL, e.g. https://tenant.onestreamcloud.com/OneStreamWeb (sent as BaseWebServerUrl on Logon) */
  baseUrl: string;
  /** OneStream REST API root, e.g. https://tenant.onestreamcloud.com/OneStreamApi. Derived from baseUrl when blank. */
  apiBaseUrl: string;
  authMode: EnvironmentAuthMode;
  /** OneStream IdentityServer personal access token (authMode "pat"); encrypted at rest */
  personalAccessToken: string;
  /** ISO date the PAT expires, used for expiry warnings */
  patExpiresAt: string;
  /** Dashboard Data Adapter that fronts the DimBuilder_MetadataService Business Rule */
  adapterName: string;
  clientId: string;
  clientSecret: string;
  tenantId: string;
  appName: string;
  /** Azure AD resource/scope requested for the REST access token, e.g. "api://<app-id>/.default" */
  azureAdScope: string;
  /** Container-level SAS URL (read+write+list) used to exchange metadata XML files with OneStream Business Rules */
  blobContainerSasUrl: string;
  /** Data Management Sequence name that loads metadata pushed by dimbuilder */
  loadSequenceName: string;
  /** Data Management Sequence name that extracts current metadata for dimbuilder to pull */
  extractSequenceName: string;
  isActive: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Environment with credentials redacted — safe for GET responses */
export type EnvironmentSafe = Omit<Environment, "clientSecret" | "blobContainerSasUrl" | "personalAccessToken"> & {
  clientSecret?: never;
  blobContainerSasUrl?: never;
  personalAccessToken?: never;
  hasPersonalAccessToken: boolean;
  hasClientSecret: boolean;
};

export interface ConnectionTestResult {
  success: boolean;
  message: string;
  latencyMs: number;
  testedAt: string;
}

export interface PullResult {
  environmentId: string;
  dimensionsXml: string;
  dimensionCount: number;
  pulledAt: string;
}

/** A dimension as reported live by the OneStream application. */
export interface OneStreamDimensionInfo {
  name: string;
  dimensionType: string;
  description: string;
  memberCount: number | null;
}

export interface DiagnoseStep {
  step: string;
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface DiagnoseResult {
  success: boolean;
  steps: DiagnoseStep[];
  testedAt: string;
}

export type OneStreamLoadMode = "validate" | "commit";

export interface OneStreamLoadDimensionReport {
  dimensionName: string;
  dimensionType: string;
  membersNew: number;
  membersUpdated: number;
  relationshipsNew: number;
  relationshipsUpdated: number;
  /** Mirror mode: links removed from OneStream because DimBuilder no longer has them. */
  relationshipsRemoved?: number;
  errors: string[];
  warnings: string[];
}

/** Result returned by the DimBuilder_MetadataService "Apply" operation. */
export interface OneStreamLoadReport {
  success: boolean;
  mode: OneStreamLoadMode;
  dimensions: OneStreamLoadDimensionReport[];
  errors: string[];
}

export type OneStreamJobKind = "pull" | "deploy" | "bulk_pull" | "bulk_export" | "sync";
export type OneStreamJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface OneStreamPullJobResult {
  dimensionCount: number;
  xmlLength: number;
  pulledAt: string;
  preview: { importSummary: unknown; warningCount: number };
}

export interface OneStreamDeployJobResult {
  mode: OneStreamLoadMode;
  report: OneStreamLoadReport;
  deploymentId: string | null;
}

/** Result of a bulk (paged, staged) import: committed directly into the target project. */
export interface OneStreamBulkPullJobResult {
  committed: true;
  projectId: string;
  dimensionCount: number;
  memberCount: number;
  relationshipCount: number;
  partCount: number;
  bytesDownloaded: number;
  archivePath: string | null;
  warnings: string[];
}

/** Result of a bulk export (validate or commit), delta or full. */
export interface OneStreamBulkExportJobResult {
  mode: OneStreamLoadMode;
  delta: boolean;
  batches: number;
  report: OneStreamLoadReport;
  deploymentId: string | null;
  skippedUnchanged: number;
}

export interface OneStreamSyncConflict {
  member: string;
  /** null = deleted on that side */
  mine: { description: string; parents: string[] } | null;
  theirs: { description: string; parents: string[] } | null;
}

export interface OneStreamDimensionDrift {
  dimensionName: string;
  /** What changed in OneStream since the baseline (lists truncated to 200 names). */
  added: string[];
  changed: string[];
  removed: string[];
  addedCount: number;
  changedCount: number;
  removedCount: number;
  /** Three-way result: OneStream-only changes, project-only changes, both, OneStream deletions. */
  safe: string[];
  local: string[];
  deletions: string[];
  conflicts: OneStreamSyncConflict[];
  safeCount: number;
  localCount: number;
  deletionCount: number;
  conflictCount: number;
}

/** Result of a sync: a preview (applied = false) or the applied changes. */
export interface OneStreamSyncJobResult {
  firstSync: boolean;
  applied: boolean;
  projectId: string | null;
  dimensions: OneStreamDimensionDrift[];
  membersPulled: number;
  membersDeleted?: number;
}

export interface OneStreamJob {
  id: string;
  kind: OneStreamJobKind;
  environmentId: string;
  projectId: string | null;
  status: OneStreamJobStatus;
  message: string;
  progress: { completed: number; total: number };
  error: string | null;
  result: OneStreamPullJobResult | OneStreamDeployJobResult | OneStreamBulkPullJobResult | OneStreamBulkExportJobResult | OneStreamSyncJobResult | null;
  /** True when a failed/interrupted job can continue from its last checkpoint. */
  resumable?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentDimensionResult {
  dimensionType: string;
  dimensionName: string;
  status: "success" | "failed" | "skipped";
  message: string;
}

export interface DeploymentRecord {
  id: string;
  environmentId: string;
  projectId: string;
  changeSetId: string | null;
  status: DeploymentStatus;
  dimensionResults: DeploymentDimensionResult[];
  xmlPayload: string;
  comment: string;
  initiatedBy: string;
  createdAt: string;
  completedAt: string | null;
}

export interface DeployRequest {
  projectId: string;
  changeSetId?: string;
  dimensionIds?: string[];
  comment?: string;
  mode?: OneStreamLoadMode;
}

export interface CreateEnvironmentInput {
  name: string;
  type: EnvironmentType;
  baseUrl: string;
  apiBaseUrl?: string;
  authMode?: EnvironmentAuthMode;
  personalAccessToken?: string;
  patExpiresAt?: string;
  adapterName?: string;
  clientId: string;
  clientSecret: string;
  tenantId?: string;
  appName?: string;
  azureAdScope?: string;
  blobContainerSasUrl?: string;
  loadSequenceName?: string;
  extractSequenceName?: string;
}

export interface UpdateEnvironmentInput {
  name?: string;
  type?: EnvironmentType;
  baseUrl?: string;
  apiBaseUrl?: string;
  authMode?: EnvironmentAuthMode;
  personalAccessToken?: string;
  patExpiresAt?: string;
  adapterName?: string;
  clientId?: string;
  clientSecret?: string;
  tenantId?: string;
  appName?: string;
  azureAdScope?: string;
  blobContainerSasUrl?: string;
  loadSequenceName?: string;
  extractSequenceName?: string;
  isActive?: boolean;
}
