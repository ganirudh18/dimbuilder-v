import type {
  BulkUpdateJobDetail,
  BulkUpdateJobRecord,
  BulkUpdatePreviewResult,
  BulkUpdateRequest
} from "../../shared/bulkUpdate";
import type {
  DashboardSummary,
  ChangeSetDetail,
  ChangeSetRecord,
  DimensionMemberRecord,
  DimensionRecord,
  DimensionRelationshipRecord,
  ExportLoadMode,
  FieldValuesResponse,
  HierarchyNodeDeleteSnapshot,
  MemberSearchResponse,
  MetadataDiffItemRecord,
  MetadataDiffRunRecord,
  ProjectBaselineRecord,
  ProjectRecord,
  ProjectSnapshotRecord,
  ProjectSnapshotSummaryRecord,
  ProjectVersionRecord,
  ReleasePackageMode,
  ReleasePackageRecord,
  SnapshotRestoreSummary,
  StructuredSearchResponse,
  VaryingPropertyValueFilters,
  VaryingPropertyValueInput,
  VaryingPropertyValueRecord,
  ValidationIssue
} from "../../shared/types";
import type { ClientAppConfig, OneStreamValidationProfileConfig } from "../../shared/appConfigTypes";
import type { DimensionBlueprintConfig } from "../../shared/appConfigTypes";
import type { MetadataCsvColumnMapping, MetadataCsvInspectResult } from "../../shared/metadataCsvMapping";
import type { HierarchyAnalyticsResult } from "../../shared/hierarchyAnalytics";
import type { GroupedOneStreamPropertyDictionary } from "../../shared/oneStreamPropertyDictionary";
import type { RelationshipOperationPlan } from "../../shared/relationshipOperations";
import type { FilterCondition, FilterTarget } from "../../shared/structuredSearch";
import type { PendingApprovalResponse } from "../../shared/workflowTypes";
import type { ChangeRequestRef } from "../../shared/changeRequestTypes";
import type { VersionDiffItem } from "../../shared/versionDiff";
import {
  apiDelete,
  apiDeleteJson,
  apiGet,
  apiPatch,
  apiPatchJson,
  apiPost,
  apiPut,
  apiText
} from "./core";
export {
  apiDelete,
  apiDeleteJson,
  apiGet,
  apiPatch,
  apiPatchJson,
  apiPost,
  apiPut,
  apiText,
  clearTokens,
  getAccessToken,
  setTokens
} from "./core";
export * from "./advisory";
export * from "./auth";
export * from "./changeRequests";
export * from "./connectors";
export * from "./environments";
export * from "./impact";
export * from "./intelligence";
export * from "./multiEnvironment";
export * from "./propertyDefaults";
export * from "./reports";
export * from "./users";
export * from "./workflows";

// --- Core API Functions ---

export interface GridResponse<T> {
  rows: T[];
  total: number;
}

export function fetchProjects() {
  return apiGet<ProjectRecord[]>("/projects");
}

export function createProject(body: { name: string; description: string }) {
  return apiPost<ProjectRecord>("/projects", body);
}

export function deleteProject(projectId: string) {
  return apiDelete(`/projects/${projectId}`);
}

export function renameProject(projectId: string, body: { name?: string; description?: string }) {
  return apiPatchJson<ProjectRecord>(`/projects/${projectId}`, body);
}

export function fetchAppConfig() {
  return apiGet<ClientAppConfig>("/config");
}

export function fetchOneStreamPropertyDictionary(version?: string) {
  return apiGet<GroupedOneStreamPropertyDictionary>(version ? `/schema/onestream/${version}` : "/schema/onestream");
}

export function fetchBlueprints() {
  return apiGet<{
    enabled: boolean;
    allowConfigWrite: boolean;
    dimensionTypes: string[];
    blueprints: Partial<Record<string, DimensionBlueprintConfig>>;
  }>("/blueprints");
}

export function validateBlueprintDraft(dimensionType: string, draft: unknown) {
  return apiPost<{ valid: boolean; blueprint: DimensionBlueprintConfig | null; errors: string[] }>("/blueprints/validate", { dimensionType, draft });
}

export function generateBlueprintYaml(dimensionType: string, draft: unknown) {
  return apiPost<{ dimensionType: string; blueprint: DimensionBlueprintConfig; yaml: string }>("/blueprints/yaml", { dimensionType, draft });
}

export function generateBlueprintFromDimension(projectId: string, dimensionId: string) {
  return apiPost<{ dimensionType: string; blueprint: DimensionBlueprintConfig; yaml: string }>(`/projects/${projectId}/dimensions/${dimensionId}/blueprint`);
}

export function fetchSummary(projectId: string) {
  return apiGet<DashboardSummary>(`/projects/${projectId}/summary`);
}

export function fetchDimensions(projectId: string) {
  return apiGet<DimensionRecord[]>(`/projects/${projectId}/dimensions`);
}

export function createDimensionFromBlueprint(
  projectId: string,
  body: { dimensionType: string; dimensionName?: string }
) {
  return apiPost<DimensionRecord>(`/projects/${projectId}/dimensions`, body);
}

export function deleteDimension(projectId: string, dimensionId: string) {
  return apiDeleteJson<{
    dimensionId: string;
    dimensionType: string;
    dimensionName: string;
    membersRemoved: number;
    relationshipsRemoved: number;
  }>(`/projects/${projectId}/dimensions/${dimensionId}`);
}

export function fetchIssues(projectId: string) {
  return apiGet<ValidationIssue[]>(`/projects/${projectId}/issues`);
}

export function fetchMembers(projectId: string, dimensionId: string, offset = 0, limit = 300, ids?: string[]) {
  if (ids && ids.length > 0) {
    return apiGet<GridResponse<DimensionMemberRecord>>(`/projects/${projectId}/dimensions/${dimensionId}/members?ids=${ids.join(",")}`);
  }
  return apiGet<GridResponse<DimensionMemberRecord>>(`/projects/${projectId}/dimensions/${dimensionId}/members?offset=${offset}&limit=${limit}`);
}

export function searchMembers(projectId: string, q: string, limit = 50) {
  return apiGet<MemberSearchResponse>(
    `/projects/${projectId}/members/search?q=${encodeURIComponent(q)}&limit=${limit}`
  );
}

export function structuredSearch(projectId: string, conditions: FilterCondition[], limit = 50) {
  return apiPost<StructuredSearchResponse>(`/projects/${projectId}/structured-search`, {
    conditions,
    limit,
  });
}

export function fetchFieldValues(
  projectId: string,
  target: FilterTarget,
  field: string,
  prefix = "",
  limit = 20,
) {
  const params = new URLSearchParams({ target, field, q: prefix, limit: String(limit) });
  return apiGet<FieldValuesResponse>(`/projects/${projectId}/field-values?${params.toString()}`);
}

export function fetchRelationships(projectId: string, dimensionId: string, offset = 0, limit = 300, ids?: string[]) {
  if (ids && ids.length > 0) {
    return apiGet<GridResponse<DimensionRelationshipRecord>>(`/projects/${projectId}/dimensions/${dimensionId}/relationships?ids=${ids.join(",")}`);
  }
  return apiGet<GridResponse<DimensionRelationshipRecord>>(`/projects/${projectId}/dimensions/${dimensionId}/relationships?offset=${offset}&limit=${limit}`);
}

export function fetchHierarchyAnalytics(projectId: string, dimensionId: string) {
  return apiGet<HierarchyAnalyticsResult>(`/projects/${projectId}/dimensions/${dimensionId}/hierarchy/analytics`);
}

export function hierarchyLevelizedCsvUrl(projectId: string, dimensionId: string) {
  return `/api/projects/${projectId}/dimensions/${dimensionId}/hierarchy/levelized.csv`;
}

export function hierarchyPathsCsvUrl(projectId: string, dimensionId: string) {
  return `/api/projects/${projectId}/dimensions/${dimensionId}/hierarchy/paths.csv`;
}

export function hierarchyParentChildCsvUrl(projectId: string, dimensionId: string) {
  return `/api/projects/${projectId}/dimensions/${dimensionId}/hierarchy/parent-child.csv`;
}

export function hierarchySharedMembersCsvUrl(projectId: string, dimensionId: string) {
  return `/api/projects/${projectId}/dimensions/${dimensionId}/hierarchy/shared-members.csv`;
}

export function hierarchyOrphansCsvUrl(projectId: string, dimensionId: string) {
  return `/api/projects/${projectId}/dimensions/${dimensionId}/hierarchy/orphans.csv`;
}

export function fetchVaryingPropertyValues(projectId: string, filters: VaryingPropertyValueFilters = {}) {
  const params = new URLSearchParams();
  if (filters.dimensionId) params.set("dimensionId", filters.dimensionId);
  if (filters.targetType) params.set("targetType", filters.targetType);
  if (filters.targetId) params.set("targetId", filters.targetId);
  if (filters.propertyName) params.set("propertyName", filters.propertyName);
  const suffix = params.toString() ? `?${params}` : "";
  return apiGet<VaryingPropertyValueRecord[]>(`/projects/${projectId}/varying-properties${suffix}`);
}

export function fetchProjectBaselines(projectId: string) {
  return apiGet<ProjectBaselineRecord[]>(`/projects/${projectId}/baselines`);
}

export function createProjectBaseline(projectId: string, body: { name: string; sourceType?: "xml" | "snapshot" | "json" | "manual"; sourceFileName?: string; baseline?: unknown; xml?: string; xmlContent?: string }) {
  return apiPost<ProjectBaselineRecord>(`/projects/${projectId}/baselines`, body);
}

export function fetchProjectBaseline(projectId: string, baselineId: string) {
  return apiGet<ProjectBaselineRecord>(`/projects/${projectId}/baselines/${baselineId}`);
}

export function fetchProjectSnapshots(projectId: string) {
  return apiGet<ProjectSnapshotSummaryRecord[]>(`/projects/${projectId}/snapshots`);
}

export function createProjectSnapshot(projectId: string, body: { name?: string; description?: string } = {}) {
  return apiPost<{ id: string; name: string }>(`/projects/${projectId}/snapshots`, body);
}

export function fetchProjectSnapshot(projectId: string, snapshotId: string) {
  return apiGet<ProjectSnapshotRecord>(`/projects/${projectId}/snapshots/${snapshotId}`);
}

export function restoreProjectSnapshot(projectId: string, snapshotId: string, body: { restoreValidationIssues?: boolean } = {}) {
  return apiPost<SnapshotRestoreSummary>(`/projects/${projectId}/snapshots/${snapshotId}/restore`, body);
}

export function branchProjectSnapshot(projectId: string, snapshotId: string, body: { name: string; description?: string }) {
  return apiPost<{ project: ProjectRecord; summary: SnapshotRestoreSummary }>(`/projects/${projectId}/snapshots/${snapshotId}/branch`, body);
}

export function runProjectDiff(projectId: string, body: { baselineId: string; options?: Record<string, unknown> }) {
  return apiPost<MetadataDiffRunRecord>(`/projects/${projectId}/diff`, body);
}

export function fetchMetadataDiffRun(projectId: string, diffRunId: string) {
  return apiGet<MetadataDiffRunRecord>(`/projects/${projectId}/diff/${diffRunId}`);
}

export function fetchMetadataDiffItems(projectId: string, diffRunId: string) {
  return apiGet<MetadataDiffItemRecord[]>(`/projects/${projectId}/diff/${diffRunId}/items`);
}

export function planRelationshipExport(projectId: string, body: { baselineId?: string; mode: ExportLoadMode; dimensionId?: string }) {
  return apiPost<RelationshipOperationPlan>(`/projects/${projectId}/relationship-plan`, body);
}

export function previewBulkUpdate(projectId: string, body: BulkUpdateRequest) {
  return apiPost<BulkUpdatePreviewResult>(`/projects/${projectId}/bulk-updates/preview`, body);
}

export function applyBulkUpdate(projectId: string, body: BulkUpdateRequest) {
  return apiPost<BulkUpdateJobDetail>(`/projects/${projectId}/bulk-updates/apply`, body);
}

export function fetchBulkUpdateJobs(projectId: string) {
  return apiGet<BulkUpdateJobRecord[]>(`/projects/${projectId}/bulk-updates`);
}

export function fetchBulkUpdateJob(projectId: string, jobId: string) {
  return apiGet<BulkUpdateJobDetail>(`/projects/${projectId}/bulk-updates/${jobId}`);
}

export function fetchChangeSets(projectId: string) {
  return apiGet<ChangeSetRecord[]>(`/projects/${projectId}/change-sets`);
}

export function createChangeSet(projectId: string, body: { diffRunId?: string; selectedItemIds?: string[]; name: string; description?: string; targetEnvironment?: string }) {
  return apiPost<ChangeSetDetail>(`/projects/${projectId}/change-sets`, body);
}

export function fetchProjectVersions(projectId: string): Promise<ProjectVersionRecord[]> {
  return apiGet<ProjectVersionRecord[]>(`/projects/${projectId}/versions`);
}

export function compareProjectVersions(
  projectId: string,
  base: number,
  target: number,
  dimension?: Pick<DimensionRecord, "id" | "dimensionName" | "dimensionType">
) {
  const query = new URLSearchParams({ base: String(base), target: String(target) });
  if (dimension) {
    query.set("dimensionId", dimension.id);
    query.set("dimensionName", dimension.dimensionName ?? "");
    query.set("dimensionType", dimension.dimensionType ?? "");
  }
  return apiGet<{ base: ProjectVersionRecord; target: ProjectVersionRecord; items: VersionDiffItem[] }>(
    `/projects/${projectId}/versions/compare?${query.toString()}`
  );
}

export function restoreProjectVersion(projectId: string, versionNumber: number) {
  return apiPost<{ project: ProjectRecord; message: string }>(`/projects/${projectId}/versions/${versionNumber}/restore`);
}

export function createProjectVersion(projectId: string, body: { description?: string } = {}) {
  return apiPost<{ project: ProjectRecord; version: ProjectVersionRecord; message: string }>(`/projects/${projectId}/versions`, body);
}

export function updateCurrentProjectVersion(projectId: string, body: { description?: string } = {}) {
  return apiPut<{ project: ProjectRecord; version: ProjectVersionRecord; message: string }>(`/projects/${projectId}/versions/current`, body);
}

export function fetchChangeSet(projectId: string, changeSetId: string) {
  return apiGet<ChangeSetDetail>(`/projects/${projectId}/change-sets/${changeSetId}`);
}

export function patchChangeSet(projectId: string, changeSetId: string, body: Partial<ChangeSetRecord>) {
  return apiPatchJson<ChangeSetDetail>(`/projects/${projectId}/change-sets/${changeSetId}`, body);
}

export function validateChangeSet(projectId: string, changeSetId: string) {
  return apiPost<ChangeSetDetail & { validationSummary: Record<string, unknown> }>(`/projects/${projectId}/change-sets/${changeSetId}/validate`);
}

export function approveChangeSet(projectId: string, changeSetId: string, body: { comment?: string; bypassValidation?: boolean } = {}) {
  return apiPost<ChangeSetDetail & { validationSummary: Record<string, unknown> }>(`/projects/${projectId}/change-sets/${changeSetId}/approve`, body);
}

export function rejectChangeSet(projectId: string, changeSetId: string, body: { comment?: string } = {}) {
  return apiPost<ChangeSetDetail>(`/projects/${projectId}/change-sets/${changeSetId}/reject`, body);
}

export function packageChangeSet(projectId: string, changeSetId: string, body: { mode?: ReleasePackageMode; packageName?: string } = {}) {
  return apiPost<ChangeSetDetail & { package: ReleasePackageRecord; manifest: Record<string, unknown>; validationSummary: Record<string, unknown> }>(`/projects/${projectId}/change-sets/${changeSetId}/package`, body);
}

export function fetchChangeSetPackage(projectId: string, changeSetId: string) {
  return apiGet<{ changeSet: ChangeSetRecord; package: ReleasePackageRecord; manifest: Record<string, unknown> }>(`/projects/${projectId}/change-sets/${changeSetId}/package`);
}

type ImportResponse = { project: ProjectRecord; importSummary: Record<string, unknown> };

interface ImportJobState {
  jobId: string;
  status: "running" | "succeeded" | "failed";
  phase: string;
  result?: ImportResponse;
  error?: string;
}

/**
 * Uploads a file for import as a background job and polls until it finishes. Large imports take
 * longer than the 90-second idle limit of the Snowflake ingress, so the upload request returns as
 * soon as the file is received and progress is read from /import/jobs/:id.
 */
async function runImportJob(path: string, formData: FormData, onProgress?: (phase: string) => void): Promise<ImportResponse> {
  const started = await apiPost<{ jobId: string; phase: string }>(`${path}?async=1`, formData);
  onProgress?.(started.phase);
  for (let delayMs = 1000; ; delayMs = Math.min(delayMs + 500, 3000)) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    let job: ImportJobState;
    try {
      job = await apiGet<ImportJobState>(`/import/jobs/${started.jobId}`);
    } catch (caught) {
      // A transient network blip must not abandon an import that is still running server-side.
      if (caught instanceof TypeError) continue;
      throw caught;
    }
    if (job.status === "succeeded" && job.result) return job.result;
    if (job.status === "failed") throw new Error(job.error || "Import failed");
    onProgress?.(job.phase);
  }
}

export async function uploadWorkbook(file: File, projectName: string, projectId?: string, description?: string, onProgress?: (phase: string) => void) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("projectName", projectName);
  if (projectId) formData.append("projectId", projectId);
  if (description) formData.append("description", description);
  return runImportJob("/import/workbook", formData, onProgress);
}

export async function uploadXml(file: File, projectName: string, projectId?: string, description?: string, onProgress?: (phase: string) => void) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("projectName", projectName);
  if (projectId) formData.append("projectId", projectId);
  if (description) formData.append("description", description);
  return runImportJob("/import/xml", formData, onProgress);
}

export interface MetadataCsvPreviewResponse {
  preview: {
    ok: boolean;
    errors: string[];
    warnings: string[];
    counts: {
      rowCount: number;
      dimensionsToCreate: number;
      membersToCreate: number;
      membersToUpdate: number;
      relationshipsToCreate: number;
      relationshipsSkipped: number;
    };
    suggestedProjectName?: string;
  };
}

function appendCsvImportFields(formData: FormData, fields: {
  projectId?: string;
  projectName?: string;
  dimensionType?: string;
  dimensionName?: string;
  defaultAccountType?: string;
  columnMapping?: MetadataCsvColumnMapping;
}) {
  if (fields.projectId) formData.append("projectId", fields.projectId);
  if (fields.projectName) formData.append("projectName", fields.projectName);
  if (fields.dimensionType) formData.append("dimensionType", fields.dimensionType);
  if (fields.dimensionName) formData.append("dimensionName", fields.dimensionName);
  if (fields.defaultAccountType) formData.append("defaultAccountType", fields.defaultAccountType);
  if (fields.columnMapping) {
    formData.append("columnMapping", JSON.stringify(fields.columnMapping));
  }
}

export async function inspectCsvImport(
  file: File,
  fields: { dimensionType?: string } = {}
) {
  const formData = new FormData();
  formData.append("file", file);
  if (fields.dimensionType) formData.append("dimensionType", fields.dimensionType);
  return apiPost<MetadataCsvInspectResult>("/import/csv/inspect", formData);
}

export async function previewCsvImport(
  file: File,
  fields: {
    projectId?: string;
    projectName?: string;
    dimensionType?: string;
    dimensionName?: string;
    defaultAccountType?: string;
    columnMapping?: MetadataCsvColumnMapping;
  } = {}
) {
  const formData = new FormData();
  formData.append("file", file);
  appendCsvImportFields(formData, fields);
  return apiPost<MetadataCsvPreviewResponse>("/import/csv/preview", formData);
}

export async function commitCsvImport(
  file: File,
  fields: {
    projectId?: string;
    projectName?: string;
    dimensionType?: string;
    dimensionName?: string;
    defaultAccountType?: string;
    columnMapping?: MetadataCsvColumnMapping;
  } = {}
) {
  const formData = new FormData();
  formData.append("file", file);
  appendCsvImportFields(formData, fields);
  return apiPost<{ project: ProjectRecord; preview: MetadataCsvPreviewResponse["preview"]; importSummary: Record<string, unknown> }>(
    "/import/csv/commit",
    formData
  );
}

export function validateProject(
  projectId: string,
  duplicateSeverity = "warning",
  options: { profile?: "default" | "onestream"; options?: Partial<OneStreamValidationProfileConfig>; dimensionId?: string } = {}
) {
  return apiPost<{ issues: ValidationIssue[] }>(`/validation/${projectId}/run`, { duplicateSeverity, ...options });
}

export function patchDimension(projectId: string, dimensionId: string, body: Partial<DimensionRecord>) {
  return apiPatch(`/projects/${projectId}/dimensions/${dimensionId}`, body);
}

export function createMember(projectId: string, dimensionId: string, body: { memberKey: string; properties: Record<string, unknown> }) {
  return apiPost<DimensionMemberRecord | PendingApprovalResponse>(`/projects/${projectId}/dimensions/${dimensionId}/members`, body);
}

export function patchMember(projectId: string, memberId: string, body: { memberKey: string; properties: Record<string, unknown> }) {
  // `issues` is present when the server re-checked the dimension (rename or previously flagged member);
  // `changeRequest` when a developer's edit was saved into their change request instead of going live.
  return apiPatchJson<DimensionMemberRecord & { issues?: ValidationIssue[]; changeRequest?: ChangeRequestRef }>(`/projects/${projectId}/members/${memberId}`, body);
}

export function deleteMember(projectId: string, memberId: string) {
  return apiDeleteJson<{ ok: boolean } | PendingApprovalResponse>(`/projects/${projectId}/members/${memberId}`);
}

export function bulkDeleteMembers(projectId: string, dimensionId: string, memberIds: string[]) {
  return apiPost<{ membersDeleted: number; relationshipsDeleted: number } | PendingApprovalResponse>(
    `/projects/${projectId}/dimensions/${dimensionId}/members/bulk-delete`,
    { memberIds }
  );
}

export function createRelationship(projectId: string, dimensionId: string, body: { parentKey: string; childKey: string; properties: Record<string, unknown> }) {
  return apiPost<DimensionRelationshipRecord | PendingApprovalResponse>(`/projects/${projectId}/dimensions/${dimensionId}/relationships`, body);
}

export function patchRelationship(projectId: string, relationshipId: string, body: { parentKey: string; childKey: string; properties: Record<string, unknown> }) {
  return apiPatchJson<{ ok: boolean; changeRequest?: ChangeRequestRef }>(`/projects/${projectId}/relationships/${relationshipId}`, body);
}

export function deleteRelationship(projectId: string, relationshipId: string) {
  return apiDeleteJson<{ ok: boolean } | PendingApprovalResponse>(`/projects/${projectId}/relationships/${relationshipId}`);
}

export function bulkDeleteRelationships(projectId: string, dimensionId: string, relationshipIds: string[]) {
  return apiPost<{ relationshipsDeleted: number } | PendingApprovalResponse>(
    `/projects/${projectId}/dimensions/${dimensionId}/relationships/bulk-delete`,
    { relationshipIds }
  );
}

export function deleteHierarchyLeaf(projectId: string, dimensionId: string, memberKey: string, parentKey: string | null) {
  return apiPost<{ ok: boolean; relationshipsDeleted: number; membersDeleted: number; snapshot: HierarchyNodeDeleteSnapshot; changeRequest?: ChangeRequestRef }>(
    `/projects/${projectId}/dimensions/${dimensionId}/hierarchy-node/delete-leaf`,
    { memberKey, parentKey }
  );
}

export function deleteHierarchyParentKeepChildren(projectId: string, dimensionId: string, memberKey: string, parentKey: string | null) {
  return apiPost<{ ok: boolean; relationshipsDeleted: number; relationshipsUpdated: number; membersDeleted: number; snapshot: HierarchyNodeDeleteSnapshot; changeRequest?: ChangeRequestRef }>(
    `/projects/${projectId}/dimensions/${dimensionId}/hierarchy-node/delete-parent`,
    { memberKey, parentKey }
  );
}

export function deleteHierarchyParentWithChildren(projectId: string, dimensionId: string, memberKey: string) {
  return apiPost<{ ok: boolean; relationshipsDeleted: number; membersDeleted: number; memberKeys: string[]; snapshot: HierarchyNodeDeleteSnapshot; changeRequest?: ChangeRequestRef }>(
    `/projects/${projectId}/dimensions/${dimensionId}/hierarchy-node/delete-parent-cascade`,
    { memberKey }
  );
}

/** For a developer the delete is a pending change: pass its change-request item so undo withdraws it. */
export function undoHierarchyNodeDelete(projectId: string, dimensionId: string, snapshot: HierarchyNodeDeleteSnapshot, changeRequestItemId?: string) {
  return apiPost<{ ok: boolean; relationshipsRestored: number; relationshipsReverted: number; membersRestored: number; withdrawn?: boolean }>(
    `/projects/${projectId}/dimensions/${dimensionId}/hierarchy-node/undo`,
    { snapshot, ...(changeRequestItemId ? { changeRequestItemId } : {}) }
  );
}

export function createVaryingPropertyValue(projectId: string, body: Omit<VaryingPropertyValueInput, "projectId">) {
  return apiPost<VaryingPropertyValueRecord>(`/projects/${projectId}/varying-properties`, body);
}

export function patchVaryingPropertyValue(projectId: string, valueId: string, body: Partial<VaryingPropertyValueInput>) {
  return apiPatchJson<VaryingPropertyValueRecord>(`/projects/${projectId}/varying-properties/${valueId}`, body);
}

export function deleteVaryingPropertyValue(projectId: string, valueId: string) {
  return apiDelete(`/projects/${projectId}/varying-properties/${valueId}`);
}

export function fetchValidationConfig(projectId: string) {
  return apiGet<{ overrides: Array<{ id: string; ruleCode: string; severity: string; updatedAt: string }> }>(`/projects/${projectId}/validation-config`);
}

export function saveValidationConfig(projectId: string, overrides: Array<{ ruleCode: string; severity: string }>) {
  return apiPost<{ overrides: Array<{ id: string; ruleCode: string; severity: string; updatedAt: string }> }>(`/projects/${projectId}/validation-config`, { overrides });
}

export function fetchValidationRules(projectId: string) {
  return apiGet<{
    catalogVersion: string;
    targetVersion: string;
    rules: import("../../shared/validationRuleCatalog").EffectiveValidationRule[];
    legacyOverrides: Array<{ id: string; ruleCode: string; severity: string; reason: string }>;
  }>(`/projects/${projectId}/validation-rules`);
}

export function replaceValidationConfig(projectId: string, overrides: Array<{ ruleCode: string; severity: string }>) {
  return apiPut<{ overrides: Array<{ id: string; ruleCode: string; severity: string; updatedAt: string }> }>(`/projects/${projectId}/validation-config`, { overrides });
}


// Kept in the compatibility barrel because the overview branch added this helper
// after the domain API extraction began.
export function queryNaturalLanguage(projectId: string, question: string) {
  return apiPost<import("../../shared/aiTypes").NLQueryResult>(
    `/projects/${projectId}/ai/query`,
    { question }
  );
}

export function fetchProjectQuerySuggestions(projectId: string, question = "") {
  const query = question ? `?q=${encodeURIComponent(question)}` : "";
  return apiGet<{ suggestions: import("../../shared/projectQuery").ProjectQuerySuggestion[] }>(`/projects/${projectId}/query/suggestions${query}`);
}

export function interpretProjectQuery(projectId: string, question: string) {
  return apiPost<{ interpretation: import("../../shared/projectQuery").ProjectQueryInterpretation }>(`/projects/${projectId}/query/interpret`, { question });
}

export function fetchProjectQuerySessions(projectId: string) {
  return apiGet<{ sessions: import("../../shared/projectQuery").ProjectQuerySessionSummary[] }>(`/projects/${projectId}/query/sessions`);
}

export function createProjectQuerySession(projectId: string) {
  return apiPost<{ session: import("../../shared/projectQuery").ProjectQuerySessionSummary }>(`/projects/${projectId}/query/sessions`, {});
}

export function deleteProjectQuerySession(projectId: string, sessionId: string) {
  return apiDelete(`/projects/${projectId}/query/sessions/${sessionId}`);
}

export function fetchProjectQuerySession(projectId: string, sessionId: string) {
  return apiGet<{ session: import("../../shared/projectQuery").ProjectQuerySession }>(`/projects/${projectId}/query/sessions/${sessionId}`);
}

export function executeProjectQuery(projectId: string, question: string, sessionId?: string) {
  return apiPost<{
    result: import("../../shared/projectQuery").ProjectQueryResult;
    session: import("../../shared/projectQuery").ProjectQuerySession | null;
    entry: import("../../shared/projectQuery").ProjectQueryEntry | null;
  }>(`/projects/${projectId}/query`, { question, sessionId });
}

export function importProjectQueryHistory(projectId: string, sessions: unknown[]) {
  return apiPost<{ imported: number }>(`/projects/${projectId}/query/sessions/import`, { sessions });
}

export function fetchProjectQueryPlaybooks(projectId: string) {
  return apiGet<{ playbooks: import("../../shared/projectQuery").ProjectQueryPlaybookDefinition[] }>(`/projects/${projectId}/query/playbooks`);
}

export function runProjectQueryPlaybook(projectId: string, playbookId: string, body: { sessionId?: string; scope?: import("../../shared/projectQuery").ProjectQueryScopeToken[] } = {}) {
  return apiPost<{ run: import("../../shared/projectQuery").ProjectQueryPlaybookRun }>(`/projects/${projectId}/query/playbooks/${playbookId}/runs`, body);
}

export function fetchProjectQueryPlaybookRuns(projectId: string) {
  return apiGet<{ runs: import("../../shared/projectQuery").ProjectQueryPlaybookRun[] }>(`/projects/${projectId}/query/playbook-runs`);
}

export function rerunProjectQueryPlaybook(projectId: string, runId: string) {
  return apiPost<{ run: import("../../shared/projectQuery").ProjectQueryPlaybookRun }>(`/projects/${projectId}/query/playbook-runs/${runId}/rerun`, {});
}

export function rerunProjectQueryPlaybookStep(projectId: string, runId: string, stepId: string) {
  return apiPost<{ run: import("../../shared/projectQuery").ProjectQueryPlaybookRun }>(`/projects/${projectId}/query/playbook-runs/${runId}/steps/${stepId}/rerun`, {});
}

export function fetchProjectQueryTemplates(projectId: string) {
  return apiGet<{ templates: import("../../shared/projectQuery").ProjectQueryTemplate[] }>(`/projects/${projectId}/query/templates`);
}

export function createProjectQueryTemplate(projectId: string, body: { name: string; category?: string; question: string; parameters?: string[]; scope?: import("../../shared/projectQuery").ProjectQueryScopeToken[] }) {
  return apiPost<{ template: import("../../shared/projectQuery").ProjectQueryTemplate }>(`/projects/${projectId}/query/templates`, body);
}

export function updateProjectQueryTemplate(projectId: string, templateId: string, body: Partial<{ name: string; category: string; question: string; parameters: string[]; scope: import("../../shared/projectQuery").ProjectQueryScopeToken[] }>) {
  return apiPatchJson<{ template: import("../../shared/projectQuery").ProjectQueryTemplate }>(`/projects/${projectId}/query/templates/${templateId}`, body);
}

export function deleteProjectQueryTemplate(projectId: string, templateId: string) {
  return apiDelete(`/projects/${projectId}/query/templates/${templateId}`);
}

export function runProjectQueryTemplate(projectId: string, templateId: string, parameters: Record<string, string> = {}) {
  return apiPost<{ result: import("../../shared/projectQuery").ProjectQueryResult; question: string; session: import("../../shared/projectQuery").ProjectQuerySession | null }>(`/projects/${projectId}/query/templates/${templateId}/run`, { parameters });
}

export function fetchGraphAnalysis(projectId: string, dimensionId?: string) {
  const query = dimensionId ? `?dimensionId=${encodeURIComponent(dimensionId)}` : "";
  return apiGet<import("../../server/ai/suggestions/graphIntelligence").GraphAnalysisResult>(
    `/projects/${projectId}/ai/graph-analysis${query}`
  );
}

export function applyAIFix(projectId: string, type: string, payload: Record<string, unknown>) {
  return apiPost<{ success: boolean; action: string }>(
    `/projects/${projectId}/ai/apply-fix`,
    { type, payload }
  );
}

export function fetchKnowledgeGraph(projectId: string, dimensionId?: string) {
  const query = dimensionId ? `?dimensionId=${encodeURIComponent(dimensionId)}` : "";
  return apiGet<import("../../shared/knowledgeGraphTypes").KnowledgeGraphModel>(
    `/projects/${projectId}/ai/knowledge-graph${query}`
  );
}
