import { CheckCircle2, Cloud, Download, FileText, FileUp, PlusCircle, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";
import type { ClientAppConfig } from "../../shared/appConfigTypes";
import type { ExportLoadMode, ProjectRecord } from "../../shared/types";
import type { RelationshipOperationPlan } from "../../shared/relationshipOperations";
import type { EnvironmentSafe, OneStreamBulkPullJobResult, OneStreamDimensionInfo, OneStreamJob, OneStreamPullJobResult } from "../../shared/environmentTypes";
import { getEnabledExportFormats, type ExportAvailability, type ExportFormatLink } from "../ui/viewModel";
import type { DimensionType } from "../../shared/types";
import {
  commitCsvImport,
  commitEnvironmentPull,
  createProject,
  createProjectVersion,
  updateCurrentProjectVersion,
  deleteProject,
  fetchEnvironments,
  fetchOneStreamDimensions,
  inspectCsvImport,
  planRelationshipExport,
  previewCsvImport,
  startPullJob,
  startBulkPullJob,
  cancelOneStreamJob,
  resumeOneStreamJob,
  estimateOneStreamPullBytes,
  ONESTREAM_BULK_THRESHOLD_BYTES,
  waitForOneStreamJob,
  uploadWorkbook,
  uploadXml,
  type MetadataCsvPreviewResponse
} from "../api/client";
import { onActivate } from "../hooks/keyboardActivate";
import type { MetadataCsvColumnMapping } from "../../shared/metadataCsvMapping";
import { CsvColumnMappingPanel } from "./CsvColumnMappingPanel";
import { ActionButton, ActionLink, StatusBadge } from "./ui";

export function hasEnabledExportFormat(exportConfig: ClientAppConfig["export"]): boolean {
  return exportConfig.xml.enabled
    || exportConfig.xlsx.enabled
    || exportConfig.csv.enabled
    || exportConfig.json.enabled;
}

export function CreateProjectModal({
  open,
  onClose,
  onCreated
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const [name, setName] = useState("New Metadata Project");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("");
  const [isCreating, setIsCreating] = useState(false);

  useEffect(() => {
    if (!open) {
      setName("New Metadata Project");
      setDescription("");
      setStatus("");
      setIsCreating(false);
    }
  }, [open]);

  if (!open) return null;

  async function createBlankProject() {
    if (isCreating) return;
    setIsCreating(true);
    setStatus("Creating project from configured dimension blueprints...");
    try {
      const project = await createProject({ name, description });
      setStatus("Project created");
      onCreated(project.id);
      onClose();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Project creation failed");
    } finally {
      setIsCreating(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="create-project-modal-title">
        <div className="modal-heading">
          <h2 id="create-project-modal-title">New metadata project</h2>
        </div>
        <p>Create a blank project from the dimension blueprints in the central configuration.</p>
        <label className="modal-field">
          <span>Project name</span>
          <input value={name} disabled={isCreating} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="modal-field">
          <span>Description</span>
          <textarea value={description} disabled={isCreating} onChange={(event) => setDescription(event.target.value)} />
        </label>
        {status && <div className="modal-status">{status}</div>}
        <div className="modal-actions">
          <ActionButton disabled={isCreating} onClick={onClose}>Cancel</ActionButton>
          <ActionButton variant="primary" disabled={isCreating} onClick={() => void createBlankProject()}>
            <PlusCircle size={15} /> {isCreating ? "Creating..." : "Create Project"}
          </ActionButton>
        </div>
      </div>
    </div>
  );
}

export function ImportModal({
  open,
  onClose,
  onImported,
  projects,
  selectedProjectId,
  enabledDimensionTypes
}: {
  open: boolean;
  onClose: () => void;
  onImported: (projectId: string) => void;
  projects: ProjectRecord[];
  selectedProjectId: string | null;
  enabledDimensionTypes: DimensionType[];
}) {
  const [importMode, setImportMode] = useState<"xlsx" | "xml" | "csv" | "onestream">("xlsx");
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState("");
  const [importedProject, setImportedProject] = useState<ProjectRecord | null>(null);
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [fileTarget, setFileTarget] = useState<"new" | "existing">("new");
  const [fileProjectId, setFileProjectId] = useState<string>("");
  const [fileProjectName, setFileProjectName] = useState("");
  const [versionDescription, setVersionDescription] = useState("");
  const [csvTarget, setCsvTarget] = useState<"new" | "existing">("new");
  const [csvProjectId, setCsvProjectId] = useState<string>("");
  const [csvProjectName, setCsvProjectName] = useState("");
  const [csvDimensionType, setCsvDimensionType] = useState<DimensionType>(enabledDimensionTypes[0] ?? "Account");
  const [csvDimensionName, setCsvDimensionName] = useState("Accounts");
  const [csvDefaultAccountType, setCsvDefaultAccountType] = useState("Expense");
  const [csvPreview, setCsvPreview] = useState<MetadataCsvPreviewResponse["preview"] | null>(null);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvMapping, setCsvMapping] = useState<MetadataCsvColumnMapping | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isInspecting, setIsInspecting] = useState(false);
  const [environments, setEnvironments] = useState<EnvironmentSafe[]>([]);
  const [isLoadingEnvironments, setIsLoadingEnvironments] = useState(false);
  const [selectedEnvId, setSelectedEnvId] = useState("");
  const [isPulling, setIsPulling] = useState(false);
  const [pullJob, setPullJob] = useState<OneStreamJob | null>(null);
  const pullResult = pullJob?.status === "succeeded" && pullJob.kind === "pull" ? (pullJob.result as OneStreamPullJobResult | null) : null;
  const [osDimensions, setOsDimensions] = useState<OneStreamDimensionInfo[]>([]);
  const [selectedOsDimensions, setSelectedOsDimensions] = useState<string[]>([]);
  const [isLoadingOsDimensions, setIsLoadingOsDimensions] = useState(false);
  const [osDimensionsError, setOsDimensionsError] = useState("");
  const [osTarget, setOsTarget] = useState<"new" | "existing">("new");
  const [osProjectId, setOsProjectId] = useState<string>("");
  const [osVersionDescription, setOsVersionDescription] = useState("");
  const selectedOsInfo = selectedOsDimensions.length
    ? osDimensions.filter((d) => selectedOsDimensions.includes(d.name))
    : osDimensions;
  const osPullEstimateBytes = estimateOneStreamPullBytes(selectedOsInfo);
  const useBulkPull = osPullEstimateBytes > ONESTREAM_BULK_THRESHOLD_BYTES;
  const bulkPullFailed = pullJob?.kind === "bulk_pull" && (pullJob.status === "failed" || pullJob.status === "cancelled") ? pullJob : null;

  useEffect(() => {
    if (!open) {
      setFile(null);
      setImportMode("xlsx");
      setStatus("");
      setImportedProject(null);
      setSummary(null);
      setIsImporting(false);
      setFileTarget("new");
      setFileProjectId(selectedProjectId ?? "");
      setFileProjectName("");
      setCsvTarget("new");
      setCsvProjectId(selectedProjectId ?? "");
      setCsvProjectName("");
      setCsvDimensionType(enabledDimensionTypes[0] ?? "Account");
      setCsvDimensionName("Accounts");
      setCsvDefaultAccountType("Expense");
      setCsvPreview(null);
      setCsvHeaders([]);
      setCsvMapping(null);
      setIsPreviewing(false);
      setIsInspecting(false);
      setSelectedEnvId("");
      setIsPulling(false);
      setPullJob(null);
      setOsDimensions([]);
      setSelectedOsDimensions([]);
      setOsDimensionsError("");
      setOsTarget("new");
      setOsProjectId(selectedProjectId ?? "");
      setOsVersionDescription("");
    }
  }, [open, selectedProjectId, enabledDimensionTypes]);

  useEffect(() => {
    if (!open || importMode !== "onestream") return;
    let cancelled = false;
    setIsLoadingEnvironments(true);
    fetchEnvironments()
      .then((envs) => {
        if (cancelled) return;
        const activeEnvs = envs.filter((env) => env.isActive);
        setEnvironments(activeEnvs);
        setSelectedEnvId((prev) => prev || activeEnvs[0]?.id || "");
      })
      .catch((caught) => {
        if (cancelled) return;
        setStatus(caught instanceof Error ? caught.message : "Failed to load environments");
      })
      .finally(() => {
        if (!cancelled) setIsLoadingEnvironments(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, importMode]);

  // Live dimension list for the selected OneStream environment
  useEffect(() => {
    if (!open || importMode !== "onestream" || !selectedEnvId) return;
    let cancelled = false;
    setIsLoadingOsDimensions(true);
    setOsDimensionsError("");
    setOsDimensions([]);
    setSelectedOsDimensions([]);
    fetchOneStreamDimensions(selectedEnvId)
      .then((dims) => {
        if (!cancelled) setOsDimensions(dims);
      })
      .catch((caught) => {
        if (!cancelled) setOsDimensionsError(caught instanceof Error ? caught.message : "Could not list OneStream dimensions");
      })
      .finally(() => {
        if (!cancelled) setIsLoadingOsDimensions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, importMode, selectedEnvId]);

  if (!open) return null;

  async function inspectCsvFile(nextFile: File, dimensionType: DimensionType = csvDimensionType) {
    setIsInspecting(true);
    setStatus("Reading CSV columns...");
    try {
      const inspection = await inspectCsvImport(nextFile, { dimensionType });
      setCsvHeaders(inspection.headers);
      setCsvMapping(inspection.suggestedMapping);
      setStatus(`Found ${inspection.headers.length} columns in ${inspection.rowCount} rows. Review mapping, then preview.`);
    } catch (caught) {
      setCsvHeaders([]);
      setCsvMapping(null);
      setStatus(caught instanceof Error ? caught.message : "Could not read CSV columns");
    } finally {
      setIsInspecting(false);
    }
  }

  function handleFileChange(nextFile: File | null) {
    if (isImporting || isPreviewing || isInspecting) return;
    setFile(nextFile);
    setStatus("");
    setCsvPreview(null);
    setCsvHeaders([]);
    setCsvMapping(null);
    if (nextFile && importMode === "csv") {
      void inspectCsvFile(nextFile);
    }
  }

  function selectImportMode(nextMode: "xlsx" | "xml" | "csv" | "onestream") {
    if (isImporting || importedProject || isPreviewing || isPulling) return;
    setImportMode(nextMode);
    setFile(null);
    setStatus("");
    setSummary(null);
    setFileTarget("new");
    setFileProjectId(selectedProjectId ?? "");
    setFileProjectName("");
    setVersionDescription("");
    setCsvPreview(null);
    setCsvHeaders([]);
    setCsvMapping(null);
    setPullJob(null);
    setOsTarget("new");
    setOsProjectId(selectedProjectId ?? "");
    setOsVersionDescription("");
  }

  async function refreshCsvMappingForDimensionType(nextType: DimensionType) {
    if (!file) return;
    setCsvPreview(null);
    await inspectCsvFile(file, nextType);
  }

  function csvFormFields() {
    return {
      projectId: csvTarget === "existing" ? csvProjectId : undefined,
      projectName: csvTarget === "new" ? csvProjectName : undefined,
      dimensionType: csvDimensionType,
      dimensionName: csvDimensionName,
      defaultAccountType: csvDimensionType === "Account" ? csvDefaultAccountType : undefined,
      columnMapping: csvMapping ?? undefined
    };
  }

  async function previewSelectedCsv() {
    if (!file || isImporting || isPreviewing) return;
    if (!csvMapping?.member) {
      setStatus("Map a Member key column before preview.");
      return;
    }
    setIsPreviewing(true);
    setStatus("Previewing CSV...");
    try {
      const result = await previewCsvImport(file, csvFormFields());
      setCsvPreview(result.preview);
      setStatus(result.preview.ok ? "Preview ready — review counts before commit." : "Preview found blocking errors.");
    } catch (caught) {
      setCsvPreview(null);
      setStatus(caught instanceof Error ? caught.message : "Preview failed");
    } finally {
      setIsPreviewing(false);
    }
  }

  function handleClose() {
    if (!isImporting) onClose();
  }

  async function pullFromSelectedEnvironment() {
    if (!selectedEnvId || isPulling) return;
    if (useBulkPull) {
      await runBulkPull();
      return;
    }
    setIsPulling(true);
    setPullJob(null);
    setStatus("Starting pull from OneStream...");
    try {
      const started = await startPullJob(selectedEnvId, selectedOsDimensions);
      const finished = await waitForOneStreamJob(started, (job) => {
        setPullJob(job);
        if (job.status === "queued" || job.status === "running") setStatus(`OneStream: ${job.message}`);
      });
      if (finished.status === "failed") {
        setStatus(finished.error ?? "Pull from OneStream failed");
        return;
      }
      const result = finished.result as OneStreamPullJobResult;
      const warningCount = result.preview?.warningCount ?? 0;
      setStatus(
        `Retrieved ${result.dimensionCount} dimension(s) from OneStream${warningCount ? ` (${warningCount} warning${warningCount === 1 ? "" : "s"})` : ""}. Review, then import.`
      );
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Pull from OneStream failed");
    } finally {
      setIsPulling(false);
    }
  }

  /** Large pulls: paged extract + staged commit straight into the target project. */
  async function runBulkPull(resumeFrom?: OneStreamJob) {
    const targetId = osTarget === "existing" ? osProjectId : undefined;
    if (osTarget === "existing" && !targetId) {
      setStatus("Please select an existing project to re-seed.");
      return;
    }
    setIsPulling(true);
    setIsImporting(true);
    setStatus(resumeFrom ? "Resuming import from the last checkpoint..." : "Starting large import from OneStream...");
    try {
      const started = resumeFrom
        ? await resumeOneStreamJob(resumeFrom.id)
        : await startBulkPullJob(selectedEnvId, {
            dimensions: selectedOsDimensions,
            projectId: targetId,
            description: osVersionDescription.trim() || undefined
          });
      const finished = await waitForOneStreamJob(started, (job) => {
        setPullJob(job);
        if (job.status === "queued" || job.status === "running") setStatus(`OneStream: ${job.message}`);
      }, { timeoutMs: 24 * 60 * 60_000 });
      if (finished.status !== "succeeded") {
        setStatus(finished.status === "cancelled"
          ? "Import cancelled. Nothing was changed in the target project; you can resume."
          : `${finished.error ?? "Import from OneStream failed"}${finished.resumable ? " - you can resume from the last checkpoint." : ""}`);
        return;
      }
      const result = finished.result as OneStreamBulkPullJobResult;
      setSummary({
        dimensionsImported: result.dimensionCount,
        membersImported: result.memberCount,
        relationshipsImported: result.relationshipCount,
        partsDownloaded: result.partCount,
        megabytesDownloaded: Math.round(result.bytesDownloaded / 1024 / 1024)
      });
      setStatus(`Imported ${result.dimensionCount} dimension(s), ${result.memberCount.toLocaleString()} members from OneStream`);
      onImported(result.projectId);
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Import from OneStream failed");
    } finally {
      setIsPulling(false);
      setIsImporting(false);
    }
  }

  async function importFromOneStream() {
    if (!pullResult || !pullJob || isImporting) return;
    const targetId = osTarget === "existing" ? osProjectId : undefined;
    if (osTarget === "existing" && !targetId) {
      setStatus("Please select an existing project to re-seed.");
      return;
    }
    setStatus("Importing metadata from OneStream...");
    setIsImporting(true);
    try {
      const result = await commitEnvironmentPull(selectedEnvId, {
        jobId: pullJob.id,
        projectId: targetId,
        description: osVersionDescription.trim() || undefined
      });
      setImportedProject(result.project);
      setSummary(result.importSummary);
      setStatus(`Imported ${String(result.importSummary.dimensionsImported ?? 0)} dimensions from OneStream`);
      onImported(result.project.id);
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Import from OneStream failed");
    } finally {
      setIsImporting(false);
    }
  }

  async function importSelectedFile() {
    if (!file || isImporting) return;
    if (importMode === "csv") {
      if (!csvPreview?.ok) {
        setStatus("Run a successful preview before commit.");
        return;
      }
      setStatus("Committing CSV metadata...");
      setIsImporting(true);
      try {
        const result = await commitCsvImport(file, csvFormFields());
        setImportedProject(result.project);
        setSummary(result.importSummary);
        setStatus(`Imported ${String(result.importSummary.membersImported ?? 0)} members`);
        onImported(result.project.id);
      } catch (caught) {
        setStatus(caught instanceof Error ? caught.message : "CSV import failed");
      } finally {
        setIsImporting(false);
      }
      return;
    }

    const defaultProjectName = fileProjectName.trim() || file.name.replace(importMode === "xlsx" ? /\.xlsx$/i : /\.xml$/i, "");
    const targetId = fileTarget === "existing" ? fileProjectId : undefined;
    if (fileTarget === "existing" && !targetId) {
      setStatus("Please select an existing project to re-seed.");
      return;
    }

    setStatus(fileTarget === "existing" ? "Seeding new version into project..." : (importMode === "xlsx" ? "Seeding project from file..." : "Importing editable OneStream metadata XML..."));
    setIsImporting(true);
    try {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      const onProgress = (phase: string) => setStatus(`${phase}... (${file.name}, ${sizeMb} MB)`);
      const result = importMode === "xlsx"
        ? await uploadWorkbook(file, defaultProjectName, targetId, versionDescription.trim() || undefined, onProgress)
        : await uploadXml(file, defaultProjectName, targetId, versionDescription.trim() || undefined, onProgress);
      setImportedProject(result.project);
      setSummary(result.importSummary);
      const verText = result.project.versionLabel ? ` (${result.project.versionLabel})` : "";
      setStatus(`${importMode === "xlsx" ? "Seeded" : "Imported"} ${String(result.importSummary.dimensionsImported)} dimensions${verText}`);
      onImported(result.project.id);
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Import failed");
    } finally {
      setIsImporting(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="import-modal-title">
        <div className="modal-heading">
          <h2 id="import-modal-title">Import metadata</h2>
          {importedProject ? <StatusBadge tone="success"><CheckCircle2 size={14} /> {importMode === "xlsx" ? "Seeded" : "Imported"}</StatusBadge> : null}
        </div>
        <p>Seed from file, import OneStream XML, or import a simple parent-child CSV with preview-before-commit.</p>
        {!importedProject && (
          <>
            <div className="import-mode-selector" role="tablist" aria-label="Import source">
              <ActionButton
                className="import-mode-button"
                variant={importMode === "xlsx" ? "primary" : "secondary"}
                aria-selected={importMode === "xlsx"}
                onClick={() => selectImportMode("xlsx")}
              >
                <FileUp size={15} /> Seed from file
              </ActionButton>
              <ActionButton
                className="import-mode-button"
                variant={importMode === "xml" ? "primary" : "secondary"}
                aria-selected={importMode === "xml"}
                onClick={() => selectImportMode("xml")}
              >
                <FileText size={15} /> Import XML
              </ActionButton>
              <ActionButton
                className="import-mode-button"
                variant={importMode === "csv" ? "primary" : "secondary"}
                aria-selected={importMode === "csv"}
                onClick={() => selectImportMode("csv")}
              >
                <FileText size={15} /> Import CSV
              </ActionButton>
              <ActionButton
                className="import-mode-button"
                variant={importMode === "onestream" ? "primary" : "secondary"}
                aria-selected={importMode === "onestream"}
                onClick={() => selectImportMode("onestream")}
              >
                <Cloud size={15} /> Import from OneStream
              </ActionButton>
            </div>
            <p className="import-mode-description">
              {importMode === "xlsx"
                ? "Select an optional .xlsx OneStream metadata workbook to seed a project. Generated XML and formula columns are ignored."
                : importMode === "xml"
                  ? "Upload OneStream metadata XML to create an editable project while preserving unknown XML fields for export."
                  : importMode === "csv"
                    ? "Upload CSV metadata, map file columns to dimension fields, preview counts, then commit. Existing projects are append/update only."
                    : "Pull live metadata directly from a connected OneStream environment via the configured Business Rule/Blob pipeline, preview it, then import."}
            </p>
            {(importMode === "xlsx" || importMode === "xml") && (
              <div className="import-csv-panel">
                <label className="modal-field">
                  <span>Target</span>
                  <select
                    value={fileTarget}
                    disabled={isImporting || isPreviewing}
                    onChange={(event) => setFileTarget(event.target.value as "new" | "existing")}
                  >
                    <option value="new">New project</option>
                    <option value="existing">Existing project</option>
                  </select>
                </label>
                {fileTarget === "new" ? (
                  <label className="modal-field">
                    <span>Project name</span>
                    <input
                      value={fileProjectName}
                      disabled={isImporting || isPreviewing}
                      placeholder={importMode === "xlsx" ? "Defaults to XLSX file name" : "Defaults to XML file name"}
                      onChange={(event) => setFileProjectName(event.target.value)}
                    />
                  </label>
                ) : (
                  <label className="modal-field">
                    <span>Project</span>
                    <select
                      value={fileProjectId}
                      disabled={isImporting || isPreviewing}
                      onChange={(event) => setFileProjectId(event.target.value)}
                    >
                      <option value="">Select a project</option>
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {fileTarget === "existing" && (
                  <label className="modal-field">
                    <span>Version details (optional)</span>
                    <input
                      value={versionDescription}
                      disabled={isImporting || isPreviewing}
                      placeholder="Describe what this new version contains"
                      onChange={(event) => setVersionDescription(event.target.value)}
                    />
                  </label>
                )}
              </div>
            )}
            {importMode === "csv" && (
              <div className="import-csv-panel">
                <label className="modal-field">
                  <span>Target</span>
                  <select
                    value={csvTarget}
                    disabled={isImporting || isPreviewing}
                    onChange={(event) => {
                      setCsvTarget(event.target.value as "new" | "existing");
                      setCsvPreview(null);
                    }}
                  >
                    <option value="new">New project</option>
                    <option value="existing">Existing project</option>
                  </select>
                </label>
                {csvTarget === "new" ? (
                  <label className="modal-field">
                    <span>Project name</span>
                    <input
                      value={csvProjectName}
                      disabled={isImporting || isPreviewing}
                      placeholder="Defaults to CSV file name"
                      onChange={(event) => { setCsvProjectName(event.target.value); setCsvPreview(null); }}
                    />
                  </label>
                ) : (
                  <label className="modal-field">
                    <span>Project</span>
                    <select
                      value={csvProjectId}
                      disabled={isImporting || isPreviewing}
                      onChange={(event) => { setCsvProjectId(event.target.value); setCsvPreview(null); }}
                    >
                      <option value="">Select a project</option>
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>{project.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="modal-field">
                  <span>Default dimension type</span>
                  <select
                    value={csvDimensionType}
                    disabled={isImporting || isPreviewing}
                    onChange={(event) => {
                      const nextType = event.target.value as DimensionType;
                      setCsvDimensionType(nextType);
                      setCsvPreview(null);
                      void refreshCsvMappingForDimensionType(nextType);
                    }}
                  >
                    {enabledDimensionTypes.map((type) => (
                      <option key={type} value={type}>{type}</option>
                    ))}
                  </select>
                </label>
                <label className="modal-field">
                  <span>Default dimension name</span>
                  <input
                    value={csvDimensionName}
                    disabled={isImporting || isPreviewing}
                    onChange={(event) => { setCsvDimensionName(event.target.value); setCsvPreview(null); }}
                  />
                </label>
                {csvDimensionType === "Account" ? (
                  <label className="modal-field">
                    <span>Default account type</span>
                    <select
                      value={csvDefaultAccountType}
                      disabled={isImporting || isPreviewing || isInspecting}
                      onChange={(event) => { setCsvDefaultAccountType(event.target.value); setCsvPreview(null); }}
                    >
                      {["Expense", "Revenue", "Asset", "Liability", "Balance", "Flow", "Statistical", "NonFinancial"].map((type) => (
                        <option key={type} value={type}>{type}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {file && csvMapping && csvHeaders.length > 0 ? (
                  <CsvColumnMappingPanel
                    headers={csvHeaders}
                    mapping={csvMapping}
                    dimensionType={csvDimensionType}
                    disabled={isImporting || isPreviewing || isInspecting}
                    onChange={(next) => {
                      setCsvMapping(next);
                      setCsvPreview(null);
                    }}
                  />
                ) : null}
              </div>
            )}
            {importMode === "onestream" && (
              <div className="import-csv-panel">
                <label className="modal-field">
                  <span>OneStream environment</span>
                  <select
                    value={selectedEnvId}
                    disabled={isImporting || isPulling || isLoadingEnvironments}
                    onChange={(event) => { setSelectedEnvId(event.target.value); setPullJob(null); }}
                  >
                    <option value="">{isLoadingEnvironments ? "Loading environments..." : "Select an environment"}</option>
                    {environments.map((env) => (
                      <option key={env.id} value={env.id}>{env.name}</option>
                    ))}
                  </select>
                </label>
                {!isLoadingEnvironments && environments.length === 0 && (
                  <div className="banner">
                    No active OneStream environments configured. Open the Environments tab to add one first.
                  </div>
                )}
                {selectedEnvId && (
                  <div className="modal-field">
                    <span>
                      Dimensions to import{" "}
                      {osDimensions.length > 0 && (
                        <small>
                          ({selectedOsDimensions.length ? `${selectedOsDimensions.length} selected` : "none selected = all"}){" "}
                          <button
                            type="button"
                            style={{ background: "none", border: "none", padding: 0, color: "var(--primary)", cursor: "pointer", textDecoration: "underline", font: "inherit" }}
                            disabled={isPulling || isImporting}
                            onClick={() => setSelectedOsDimensions(selectedOsDimensions.length ? [] : osDimensions.map((d) => d.name))}
                          >
                            {selectedOsDimensions.length ? "Clear" : "Select all"}
                          </button>
                        </small>
                      )}
                    </span>
                    {isLoadingOsDimensions && <div className="modal-status">Loading dimensions from OneStream...</div>}
                    {osDimensionsError && (
                      <div className="banner error">
                        {osDimensionsError}
                        <div style={{ marginTop: 4 }}>You can still pull all dimensions; run Diagnose in the Environments tab for details.</div>
                      </div>
                    )}
                    {osDimensions.length > 0 && (
                      <div style={{ maxHeight: 180, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 6, padding: 6 }}>
                        {osDimensions.map((dim) => (
                          <label key={dim.name} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "2px 0" }}>
                            <input
                              type="checkbox"
                              disabled={isPulling || isImporting}
                              checked={selectedOsDimensions.includes(dim.name)}
                              onChange={(event) => {
                                setPullJob(null);
                                setSelectedOsDimensions((prev) =>
                                  event.target.checked ? [...prev, dim.name] : prev.filter((name) => name !== dim.name)
                                );
                              }}
                            />
                            <b>{dim.name}</b>
                            <span style={{ color: "var(--muted)" }}>
                              {dim.dimensionType}{dim.memberCount !== null ? ` - ${dim.memberCount} members` : ""}
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <label className="modal-field">
                  <span>Target</span>
                  <select
                    value={osTarget}
                    disabled={isImporting || isPulling}
                    onChange={(event) => setOsTarget(event.target.value as "new" | "existing")}
                  >
                    <option value="new">New project</option>
                    <option value="existing">Existing project</option>
                  </select>
                </label>
                {osTarget === "new" ? (
                  <p className="import-mode-description">
                    A new project will be created and named after the OneStream environment/application.
                  </p>
                ) : (
                  <>
                    <label className="modal-field">
                      <span>Project</span>
                      <select
                        value={osProjectId}
                        disabled={isImporting || isPulling}
                        onChange={(event) => setOsProjectId(event.target.value)}
                      >
                        <option value="">Select a project</option>
                        {projects.map((project) => (
                          <option key={project.id} value={project.id}>{project.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="modal-field">
                      <span>Version details (optional)</span>
                      <input
                        value={osVersionDescription}
                        disabled={isImporting || isPulling}
                        placeholder="Describe what this pulled version contains"
                        onChange={(event) => setOsVersionDescription(event.target.value)}
                      />
                    </label>
                  </>
                )}
                <ActionButton
                  variant="secondary"
                  disabled={!selectedEnvId || isPulling || isImporting}
                  onClick={() => void pullFromSelectedEnvironment()}
                >
                  <RefreshCw size={15} /> {isPulling ? "Pulling..." : useBulkPull ? "Import from OneStream (large, staged)" : "Pull Preview from OneStream"}
                </ActionButton>
                {useBulkPull && !isPulling && (
                  <p className="import-mode-description">
                    About {Math.round(osPullEstimateBytes / 1024 / 1024).toLocaleString()} MB of metadata. Large pulls are extracted in parts,
                    staged, and committed into the target in one step when complete (no preview). They can be cancelled and resumed.
                  </p>
                )}
                {isPulling && pullJob?.kind === "bulk_pull" && (
                  <ActionButton variant="secondary" onClick={() => void cancelOneStreamJob(pullJob.id).catch(() => undefined)}>
                    Cancel import
                  </ActionButton>
                )}
                {!isPulling && bulkPullFailed?.resumable && (
                  <ActionButton variant="secondary" onClick={() => void runBulkPull(bulkPullFailed)}>
                    Resume import
                  </ActionButton>
                )}
                {isPulling && pullJob && (
                  <progress
                    style={{ width: "100%" }}
                    value={pullJob.progress.completed}
                    max={Math.max(pullJob.progress.total, 1)}
                  />
                )}
                {pullResult && (
                  <div className="import-summary import-csv-preview">
                    <span><b>{pullResult.dimensionCount}</b> dimensions retrieved</span>
                    {pullResult.preview?.warningCount ? (
                      <span><b>{pullResult.preview.warningCount}</b> warnings</span>
                    ) : null}
                    <span>Ready to import — click &quot;Import from OneStream&quot; below.</span>
                  </div>
                )}
              </div>
            )}
            {importMode !== "onestream" && (
              <input
                type="file"
                accept={importMode === "xlsx" ? ".xlsx" : importMode === "xml" ? ".xml,application/xml,text/xml" : ".csv,.txt,.tsv,text/csv,text/plain"}
                disabled={isImporting || isPreviewing || isInspecting}
                onChange={(event) => handleFileChange(event.target.files?.[0] ?? null)}
              />
            )}
            {importMode === "csv" && csvPreview && (
              <div className="import-summary import-csv-preview">
                <span><b>{csvPreview.counts.rowCount}</b> rows</span>
                <span><b>{csvPreview.counts.dimensionsToCreate}</b> new dimensions</span>
                <span><b>{csvPreview.counts.membersToCreate}</b> new members</span>
                <span><b>{csvPreview.counts.membersToUpdate}</b> member updates</span>
                <span><b>{csvPreview.counts.relationshipsToCreate}</b> new relationships</span>
                {csvPreview.counts.relationshipsSkipped > 0 ? (
                  <span><b>{csvPreview.counts.relationshipsSkipped}</b> relationships skipped</span>
                ) : null}
              </div>
            )}
            {importMode === "csv" && csvPreview && csvPreview.warnings.length > 0 && (
              <div className="modal-status">
                {csvPreview.warnings.map((warning) => <div key={warning}>{warning}</div>)}
              </div>
            )}
            {importMode === "csv" && csvPreview && csvPreview.errors.length > 0 && (
              <div className="banner error">
                <p style={{ margin: "0 0 6px", fontWeight: 600 }}>
                  Commit is blocked until these rows are fixed in the CSV (or removed). Warnings above do not block commit.
                </p>
                {csvPreview.errors.map((error) => <div key={error}>{error}</div>)}
              </div>
            )}
            {importMode === "csv" && csvPreview?.ok && csvPreview.counts.membersToCreate === 0 && csvPreview.counts.membersToUpdate === 0 && csvPreview.counts.relationshipsToCreate === 0 && (
              <div className="banner">
                Preview succeeded but nothing new would be written. The target dimension may already contain these members and relationships, or the dimension name/type does not match an existing dimension.
              </div>
            )}
          </>
        )}
        {summary && (
          <div className="import-summary">
            <span><b>{String(summary.dimensionsImported ?? 0)}</b> dimensions</span>
            <span><b>{String(summary.membersImported ?? 0)}</b> members</span>
            <span><b>{String(summary.relationshipsImported ?? 0)}</b> relationships</span>
            {summary.unknownAttributesPreserved !== undefined ? <span><b>{String(summary.unknownAttributesPreserved)}</b> unknown attrs</span> : null}
            {summary.unknownPropertiesPreserved !== undefined ? <span><b>{String(summary.unknownPropertiesPreserved)}</b> unknown props</span> : null}
            {summary.unknownElementsPreserved !== undefined ? <span><b>{String(summary.unknownElementsPreserved)}</b> elements kept</span> : null}
          </div>
        )}
        {status && <div className="modal-status">{status}</div>}
        <div className="modal-actions">
          <ActionButton disabled={isImporting} onClick={handleClose}>{importedProject ? "Done" : "Cancel"}</ActionButton>
          {!importedProject && importMode === "csv" && (
            <ActionButton
              variant="secondary"
              disabled={!file || !csvMapping?.member || isImporting || isPreviewing || isInspecting || (csvTarget === "existing" && !csvProjectId)}
              onClick={() => void previewSelectedCsv()}
            >
              {isPreviewing ? "Previewing..." : isInspecting ? "Reading file..." : "Preview CSV"}
            </ActionButton>
          )}
          {!importedProject && importMode === "onestream" && (
            <ActionButton
              variant="primary"
              disabled={
                !pullResult
                || isImporting
                || isPulling
                || (osTarget === "existing" && !osProjectId)
              }
              onClick={() => void importFromOneStream()}
            >
              <Cloud size={15} /> {isImporting ? "Importing..." : "Import from OneStream"}
            </ActionButton>
          )}
          {!importedProject && importMode !== "onestream" && (
            <ActionButton
              variant="primary"
              disabled={
                !file
                || isImporting
                || isPreviewing
                || (importMode === "csv" && (!csvPreview?.ok || (csvTarget === "existing" && !csvProjectId)))
                || ((importMode === "xlsx" || importMode === "xml") && fileTarget === "existing" && !fileProjectId)
              }
              onClick={() => void importSelectedFile()}
            >
              {importMode === "xlsx" ? <FileUp size={15} /> : <FileText size={15} />}
              {isImporting
                ? (importMode === "csv" ? "Committing..." : fileTarget === "existing" ? "Seeding New Version..." : importMode === "xlsx" ? "Seeding..." : "Importing...")
                : (importMode === "csv" ? "Commit CSV" : fileTarget === "existing" ? "Seed New Version" : importMode === "xlsx" ? "Seed Project" : "Import Project")}
            </ActionButton>
          )}
        </div>
      </div>
    </div>
  );
}

export function ExportModal({
  open,
  onClose,
  projectId,
  appConfig,
  exportAvailability
}: {
  open: boolean;
  onClose: () => void;
  projectId: string | null;
  appConfig: ClientAppConfig;
  exportAvailability: ExportAvailability;
}) {
  const [loadMode, setLoadMode] = useState<ExportLoadMode>("full");
  const [relationshipPlan, setRelationshipPlan] = useState<RelationshipOperationPlan | null>(null);
  const [planStatus, setPlanStatus] = useState("");
  const [exportStatus, setExportStatus] = useState("");
  const [isExporting, setIsExporting] = useState(false);
  const [bypassValidation, setBypassValidation] = useState(false);
  const [bypassReason, setBypassReason] = useState("");

  useEffect(() => {
    if (!open) {
      setExportStatus("");
      setIsExporting(false);
      setBypassValidation(false);
      setBypassReason("");
    }
  }, [open]);

  useEffect(() => {
    if (!open || !projectId || loadMode === "full") {
      setRelationshipPlan(null);
      setPlanStatus("");
      return;
    }

    let cancelled = false;
    setPlanStatus("Planning relationship impact...");
    void planRelationshipExport(projectId, { mode: loadMode })
      .then((plan) => {
        if (cancelled) return;
        setRelationshipPlan(plan);
        setPlanStatus("");
      })
      .catch((caught) => {
        if (cancelled) return;
        setRelationshipPlan(null);
        setPlanStatus(caught instanceof Error ? caught.message : "Relationship planning failed");
      });

    return () => {
      cancelled = true;
    };
  }, [open, projectId, loadMode]);

  if (!open) return null;
  const prefix = projectId ? `/api/export/${projectId}` : "#";
  const formats = getEnabledExportFormats(appConfig.export);
  const disabled = exportAvailability.disabled;
  const bypassAllowed = appConfig.export.allowValidationBypass === true;
  const bypassCanAttempt = bypassAllowed && bypassValidation && exportAvailability.reason === "Blocking validation issues";
  const loadModeOptions: Array<{ value: ExportLoadMode; label: string }> = [
    { value: "full", label: "Full XML" },
    { value: "additive", label: "Additive" },
    { value: "propertyUpdate", label: "Property update" },
    { value: "relationshipDelete", label: "Relationship delete" },
    { value: "moveCopy", label: "Move/copy" },
    { value: "breakBuild", label: "Break/build" }
  ];

  function hrefFor(format: ExportFormatLink) {
    const params = new URLSearchParams();
    if (format.key === "xml") params.set("mode", loadMode);
    if (bypassAllowed && bypassValidation) {
      params.set("validationBypass", "true");
      if (bypassReason.trim()) params.set("validationBypassReason", bypassReason.trim());
    }
    const query = params.toString();
    if (format.key !== "xml") return `${prefix}/${format.hrefSuffix}${query ? `?${query}` : ""}`;
    return `${prefix}/${format.hrefSuffix}?${query}`;
  }

  async function handleExportClick(event: MouseEvent<HTMLAnchorElement>, format: ExportFormatLink, linkDisabled: boolean) {
    if (linkDisabled) {
      event.preventDefault();
      return;
    }
    if (bypassAllowed && bypassValidation && appConfig.export.validationBypassRequiresReason !== false && !bypassReason.trim()) {
      event.preventDefault();
      setExportStatus("Enter a validation bypass reason before exporting.");
      return;
    }

    event.preventDefault();
    setIsExporting(true);
    setExportStatus(`Preparing ${format.label}...`);
    try {
      const response = await fetch(hrefFor(format));
      if (response.status === 409) {
        setExportStatus(formatExportBlockMessage(await readJsonSafely(response)));
        return;
      }
      if (!response.ok) {
        setExportStatus(await response.text());
        return;
      }
      const blob = await response.blob();
      triggerBrowserDownload(blob, downloadFileName(format));
      setExportStatus(`${format.label} ready.`);
    } catch (caught) {
      setExportStatus(caught instanceof Error ? caught.message : "Export failed");
    } finally {
      setIsExporting(false);
    }
  }

  function downloadFileName(format: ExportFormatLink): string {
    const base = "onestream-metadata";
    if (format.key === "xml") return `${base}.xml`;
    if (format.key === "xlsx") return `${base}.xlsx`;
    if (format.key === "json") return `${base}.json`;
    return format.key === "csvMembers" ? `${base}-members.csv` : `${base}-relationships.csv`;
  }

  function triggerBrowserDownload(blob: Blob, fileName: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function readJsonSafely(response: Response): Promise<Record<string, unknown>> {
    try {
      return await response.json() as Record<string, unknown>;
    } catch {
      return { error: "Export blocked by validation issues" };
    }
  }

  function formatExportBlockMessage(payload: Record<string, unknown>): string {
    const counts = payload.issueCounts && typeof payload.issueCounts === "object"
      ? payload.issueCounts as Record<string, unknown>
      : {};
    const parts = [
      ["errors", counts.error],
      ["warnings", counts.warning],
      ["infos", counts.info]
    ]
      .filter(([, value]) => typeof value === "number" && value > 0)
      .map(([label, value]) => `${String(value)} ${label}`);
    const detail = parts.length ? ` (${parts.join(", ")})` : "";
    return `${String(payload.error ?? "Export blocked by validation issues")}${detail}.`;
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="export-modal-title">
        <div className="modal-heading">
          <h2 id="export-modal-title">Export metadata</h2>
          <StatusBadge tone={disabled ? "warning" : "success"}>
            {disabled ? <TriangleAlert size={14} /> : <CheckCircle2 size={14} />}
            {exportAvailability.reason}
          </StatusBadge>
        </div>
        {appConfig.export.xml.enabled && (
          <div className="export-mode-panel">
            <label className="modal-field">
              <span>Relationship load mode</span>
              <select value={loadMode} onChange={(event) => setLoadMode(event.target.value as ExportLoadMode)}>
                {loadModeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <div className="export-impact-summary">
              <strong>Pre-export impact</strong>
              {loadMode === "full" ? (
                <span>Full XML uses the current project state without relationship operation filtering.</span>
              ) : planStatus ? (
                <span>{planStatus}</span>
              ) : relationshipPlan ? (
                <span>
                  {relationshipPlan.summary.adds} added, {relationshipPlan.summary.deletes} deleted, {relationshipPlan.summary.moves} moves, {relationshipPlan.summary.copies} copies, {relationshipPlan.summary.potentialOrphans.length} potential orphans, {relationshipPlan.summary.warnings} warnings
                </span>
              ) : (
                <span>Select a non-full mode to calculate relationship impact.</span>
              )}
            </div>
          </div>
        )}
        {bypassAllowed && (
          <div className="export-bypass-panel">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={bypassValidation}
                onChange={(event) => setBypassValidation(event.target.checked)}
              />
              <span>Bypass validation block</span>
            </label>
            {bypassValidation && appConfig.export.validationBypassRequiresReason !== false && (
              <label className="modal-field">
                <span>Bypass reason</span>
                <input value={bypassReason} onChange={(event) => setBypassReason(event.target.value)} />
              </label>
            )}
          </div>
        )}
        {formats.length ? (
          <div className="export-list">
            {formats.map((format) => {
              const linkDisabled = (disabled && !bypassCanAttempt) || isExporting;
              return (
                <ActionLink
                  key={format.key}
                  aria-disabled={linkDisabled}
                  href={linkDisabled ? undefined : hrefFor(format)}
                  onClick={(event) => void handleExportClick(event, format, linkDisabled)}
                  tabIndex={linkDisabled ? -1 : undefined}
                  rel="noreferrer"
                >
                  <Download size={15} /> {format.label}
                </ActionLink>
              );
            })}
          </div>
        ) : (
          <div className="empty-state">Exports are disabled by configuration.</div>
        )}
        {disabled && <p className="modal-status">{exportAvailability.title}</p>}
        {exportStatus && <p className="modal-status">{exportStatus}</p>}
        <div className="modal-actions">
          <ActionButton onClick={onClose}>Close</ActionButton>
        </div>
      </div>
    </div>
  );
}

export function OpenProjectModal({
  open,
  onClose,
  projects,
  selectedProjectId,
  onOpenProject,
  onDeleteProject
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectRecord[];
  selectedProjectId: string | null;
  onOpenProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!open) {
      setConfirmDeleteId(null);
      setStatus("");
    }
  }, [open]);

  if (!open) return null;

  async function handleDelete(projectId: string) {
    try {
      await deleteProject(projectId);
      setStatus("Project deleted");
      setConfirmDeleteId(null);
      onDeleteProject(projectId);
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Delete failed");
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="open-project-modal-title">
        <div className="modal-heading">
          <h2 id="open-project-modal-title">Open project</h2>
        </div>
        <p>Select a project to open, or delete projects you no longer need.</p>
        {projects.length === 0 ? (
          <div className="empty-state">No projects found. Create a new project to get started.</div>
        ) : (
          <div className="project-list">
            {projects.map((project) => (
              <div key={project.id} className={`project-list-item ${project.id === selectedProjectId ? "active" : ""}`}>
                <div className="project-list-info" role="button" tabIndex={0} onClick={() => { onOpenProject(project.id); onClose(); }} onKeyDown={onActivate(() => { onOpenProject(project.id); onClose(); })}>
                  <strong>{project.name}</strong>
                  <small>{project.description || project.sourceFileName || "No description"}</small>
                  <small className="project-date">{new Date(project.createdAt).toLocaleDateString()}</small>
                </div>
                <div className="project-list-actions">
                  {confirmDeleteId === project.id ? (
                    <>
                      <ActionButton variant="primary" className="danger-btn" onClick={() => void handleDelete(project.id)}>
                        Confirm
                      </ActionButton>
                      <ActionButton onClick={() => setConfirmDeleteId(null)}>Cancel</ActionButton>
                    </>
                  ) : (
                    <button
                      className="grid-icon-button danger"
                      title="Delete project"
                      aria-label={`Delete ${project.name}`}
                      onClick={() => setConfirmDeleteId(project.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
         {status && <div className="modal-status">{status}</div>}
        <div className="modal-actions">
          <ActionButton onClick={onClose}>Close</ActionButton>
        </div>
      </div>
    </div>
  );
}

export function SaveAsModal({
  open,
  onClose,
  projectId,
  activeVersionLabel,
  onSaved
}: {
  open: boolean;
  onClose: () => void;
  projectId: string | null;
  activeVersionLabel?: string | null;
  onSaved?: (message: string) => void;
}) {
  const [mode, setMode] = useState<"new" | "current">("new");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setMode("new");
      setDescription("");
      setStatus("");
      setSaving(false);
    }
  }, [open]);

  if (!open || !projectId) return null;

  const currentLabel = activeVersionLabel || "the current version";

  async function handleSave() {
    if (!projectId) return;
    setSaving(true);
    setStatus("Saving...");
    try {
      const result = mode === "new"
        ? await createProjectVersion(projectId, { description: description.trim() })
        : await updateCurrentProjectVersion(projectId, { description: description.trim() });
      setStatus(result.message);
      onSaved?.(result.message);
      onClose();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="save-as-title">
        <div className="modal-heading"><h2 id="save-as-title">Save Changes</h2></div>
        <p style={{ margin: "0 0 12px", fontSize: "13px", color: "var(--muted)" }}>
          Choose how to save your current changes.
        </p>
        <div className="modal-field">
          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer", padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8, background: mode === "current" ? "var(--surface-subtle)" : "transparent", marginBottom: 8 }}>
            <input type="radio" name="save-as-mode" checked={mode === "current"} onChange={() => setMode("current")} style={{ marginTop: 3 }} />
            <span>
              <strong style={{ display: "block", fontSize: "13px" }}>Save changes in {currentLabel}</strong>
              <span style={{ fontSize: "12px", color: "var(--muted)" }}>Overwrites {currentLabel} with the current working data.</span>
            </span>
          </label>
          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer", padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8, background: mode === "new" ? "var(--surface-subtle)" : "transparent" }}>
            <input type="radio" name="save-as-mode" checked={mode === "new"} onChange={() => setMode("new")} style={{ marginTop: 3 }} />
            <span>
              <strong style={{ display: "block", fontSize: "13px" }}>Create a new version</strong>
              <span style={{ fontSize: "12px", color: "var(--muted)" }}>Snapshots the current working data as the next version and makes it active.</span>
            </span>
          </label>
        </div>
        <div className="modal-field">
          <label>Description (optional)</label>
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What changed in this version?" autoFocus />
        </div>
        {status && <div className="modal-status">{status}</div>}
        <div className="modal-actions">
          <ActionButton onClick={onClose}>Cancel</ActionButton>
          <ActionButton variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {mode === "new" ? "Create Version" : "Save Changes"}
          </ActionButton>
        </div>
      </div>
    </div>
  );
}
