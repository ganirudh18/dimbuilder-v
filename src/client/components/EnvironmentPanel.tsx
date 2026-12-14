import { Activity, ArrowDownToLine, CheckCircle2, Clock, Cloud, Pencil, Plus, RefreshCw, Rocket, ShieldCheck, Stethoscope, Trash2, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ConnectionTestResult,
  CreateEnvironmentInput,
  DiagnoseResult,
  EnvironmentSafe,
  OneStreamBulkExportJobResult,
  OneStreamBulkPullJobResult,
  OneStreamDeployJobResult,
  OneStreamJob,
  OneStreamLoadMode,
  OneStreamLoadReport,
  OneStreamPullJobResult,
  OneStreamSyncJobResult
} from "../../shared/environmentTypes";
import {
  cancelOneStreamJob,
  commitEnvironmentPull,
  createEnvironment,
  createSyncSchedule,
  deleteEnvironment,
  deleteSyncSchedule,
  diagnoseEnvironment,
  fetchDeployments,
  fetchEnvironments,
  fetchOneStreamDimensions,
  estimateOneStreamPullBytes,
  ONESTREAM_BULK_THRESHOLD_BYTES,
  startBulkPullJob,
  fetchSyncSchedules,
  startBulkExportJob,
  startDeployJob,
  startPullJob,
  startSyncJob,
  testEnvironmentConnection,
  updateEnvironment,
  waitForOneStreamJob,
  type OneStreamSyncSchedule
} from "../api/environments";
import { fetchChangeRequestOverview, fetchDimensions, fetchPendingRows } from "../api/client";
import { ActionButton, Panel, StatusBadge } from "./ui";
import { ConfirmDialog } from "./ConfirmDialog";

const SCHEDULE_OPTIONS = [
  { cron: "*/5 * * * *", label: "Every 5 minutes" },
  { cron: "*/15 * * * *", label: "Every 15 minutes" },
  { cron: "0 * * * *", label: "Every hour" },
  { cron: "0 */4 * * *", label: "Every 4 hours" },
  { cron: "0 6 * * *", label: "Daily at 06:00" },
  { cron: "0 6 * * 1-5", label: "Weekdays at 06:00" }
];

function scheduleLabel(cron?: string): string {
  return SCHEDULE_OPTIONS.find((o) => o.cron === cron)?.label ?? cron ?? "";
}

function SyncPreview({
  result, resolutions, onResolve, applyDeletions, onApplyDeletionsChange, busy, onApply
}: {
  result: OneStreamSyncJobResult;
  resolutions: Record<string, Record<string, "mine" | "theirs">>;
  onResolve: (dimension: string, member: string, choice: "mine" | "theirs") => void;
  applyDeletions: boolean;
  onApplyDeletionsChange: (value: boolean) => void;
  busy: boolean;
  onApply: () => void;
}) {
  const dims = result.dimensions.filter((d) => d.safeCount + d.conflictCount + d.deletionCount + d.localCount > 0);
  const total = (key: "safeCount" | "conflictCount" | "deletionCount" | "localCount") => dims.reduce((n, d) => n + d[key], 0);
  const names = (list: string[], count: number) => `${list.slice(0, 10).join(", ")}${count > 10 ? `, ... (+${count - 10})` : ""}`;
  const side = (s: { description: string; parents: string[] } | null) => s ? `"${s.description || "(no description)"}" under ${s.parents.join(", ") || "(no parent)"}` : "deleted";
  const nothingToApply = total("safeCount") + total("conflictCount") + total("deletionCount") === 0;

  return (
    <div style={{ marginTop: 14, padding: 12, border: "2px solid var(--primary)", borderRadius: "var(--radius-sm)", fontSize: 12 }}>
      <h4 style={{ margin: "0 0 4px 0" }}>Sync preview: this project vs. OneStream</h4>
      <p style={{ margin: "0 0 8px 0", color: "var(--muted)" }}>
        {result.firstSync
          ? "First sync: compared with what this project contains. Members only in this project are treated as your work and kept."
          : "Compared with OneStream as of the last import, export or sync. Nothing has been changed yet."}
      </p>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
        <StatusBadge tone="info">{total("safeCount")} from OneStream</StatusBadge>
        <StatusBadge tone={total("conflictCount") ? "danger" : "neutral"}>{total("conflictCount")} conflicts</StatusBadge>
        <StatusBadge tone={total("deletionCount") ? "warning" : "neutral"}>{total("deletionCount")} deleted in OneStream</StatusBadge>
        <StatusBadge tone="neutral">{total("localCount")} local (kept)</StatusBadge>
      </div>
      {dims.length === 0 && <div>Everything matches OneStream.</div>}
      {dims.map((d) => (
        <div key={d.dimensionName} style={{ borderTop: "1px solid var(--border)", padding: "6px 0" }}>
          <strong>{d.dimensionName}</strong>
          {d.safeCount > 0 && <div>Will update from OneStream: {names(d.safe, d.safeCount)}</div>}
          {d.localCount > 0 && <div style={{ color: "var(--muted)" }}>Your changes, kept: {names(d.local, d.localCount)}</div>}
          {d.deletionCount > 0 && <div>Deleted in OneStream: {names(d.deletions, d.deletionCount)}</div>}
          {d.conflicts.map((c) => {
            const choice = resolutions[d.dimensionName]?.[c.member] ?? "mine";
            return (
              <div key={c.member} style={{ display: "flex", gap: 8, alignItems: "center", padding: "2px 0" }}>
                <StatusBadge tone="danger">conflict</StatusBadge>
                <span><b>{c.member}</b>: mine {side(c.mine)} &bull; OneStream {side(c.theirs)}</span>
                <select value={choice} onChange={(e) => onResolve(d.dimensionName, c.member, e.target.value as "mine" | "theirs")}>
                  <option value="mine">Keep mine</option>
                  <option value="theirs">Take OneStream</option>
                </select>
              </div>
            );
          })}
        </div>
      ))}
      {!nothingToApply && (
        <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 8 }}>
          {total("deletionCount") > 0 && (
            <label style={{ display: "flex", gap: 4, alignItems: "center" }}>
              <input type="checkbox" checked={applyDeletions} onChange={(e) => onApplyDeletionsChange(e.target.checked)} />
              Also delete the {total("deletionCount")} member(s) removed in OneStream
            </label>
          )}
          <ActionButton variant="primary" disabled={busy} onClick={onApply}>Apply to this project</ActionButton>
        </div>
      )}
    </div>
  );
}

const defaultEnvForm: CreateEnvironmentInput = {
  name: "",
  type: "onestream",
  authMode: "pat",
  baseUrl: "https://partner-spauldingridge.onestreamcloud.com/OneStreamWeb",
  apiBaseUrl: "",
  appName: "",
  personalAccessToken: "",
  patExpiresAt: "",
  adapterName: "DimBuilder_Api",
  tenantId: "",
  clientId: "",
  clientSecret: "",
  azureAdScope: "",
  blobContainerSasUrl: "",
  loadSequenceName: "",
  extractSequenceName: ""
};

/** Mirrors the server's derivation so admins see which REST root will be used. */
function derivedApiUrl(baseUrl: string, apiBaseUrl?: string): string {
  if (apiBaseUrl) return apiBaseUrl.replace(/\/+$/, "");
  const base = baseUrl.replace(/\/+$/, "");
  if (!base) return "";
  if (/\/OneStreamWeb$/i.test(base)) return base.replace(/\/OneStreamWeb$/i, "/OneStreamApi");
  return /\/OneStreamApi$/i.test(base) ? base : `${base}/OneStreamApi`;
}

function patExpiryTone(patExpiresAt: string): { label: string; tone: "success" | "warning" | "danger" | "neutral" } {
  if (!patExpiresAt) return { label: "PAT expiry not set", tone: "neutral" };
  const days = Math.floor((Date.parse(patExpiresAt) - Date.now()) / 86_400_000);
  if (Number.isNaN(days)) return { label: `PAT expires ${patExpiresAt}`, tone: "neutral" };
  if (days < 0) return { label: "PAT expired", tone: "danger" };
  if (days <= 14) return { label: `PAT expires in ${days} day${days === 1 ? "" : "s"}`, tone: "warning" };
  return { label: `PAT valid until ${patExpiresAt}`, tone: "success" };
}

function envToForm(env: EnvironmentSafe): CreateEnvironmentInput {
  return {
    name: env.name,
    type: env.type,
    authMode: env.authMode,
    baseUrl: env.baseUrl,
    apiBaseUrl: env.apiBaseUrl,
    appName: env.appName,
    personalAccessToken: "",
    patExpiresAt: env.patExpiresAt,
    adapterName: env.adapterName,
    tenantId: env.tenantId,
    clientId: env.clientId,
    clientSecret: "",
    azureAdScope: env.azureAdScope,
    loadSequenceName: env.loadSequenceName,
    extractSequenceName: env.extractSequenceName
  };
}

function LoadReportSummary({ report }: { report: OneStreamLoadReport }) {
  return (
    <div style={{ fontSize: 12 }}>
      {report.errors.map((err) => (
        <div key={err} style={{ color: "var(--danger)" }}>{err}</div>
      ))}
      {report.dimensions.map((dim) => (
        <div key={`${dim.dimensionType}-${dim.dimensionName}`} style={{ padding: "4px 0", borderBottom: "1px solid var(--border)" }}>
          <strong>{dim.dimensionName}</strong> ({dim.dimensionType}):{" "}
          {dim.membersNew} new / {dim.membersUpdated} updated members, {dim.relationshipsNew} new / {dim.relationshipsUpdated} updated relationships{dim.relationshipsRemoved ? `, ${dim.relationshipsRemoved} old links removed` : ""}
          {dim.errors.slice(0, 10).map((err) => (
            <div key={err} style={{ color: "var(--danger)" }}>{err}</div>
          ))}
          {dim.errors.length > 10 && <div style={{ color: "var(--danger)" }}>+{dim.errors.length - 10} more errors</div>}
          {dim.warnings.slice(0, 5).map((warning) => (
            <div key={warning} style={{ color: "#e0972b" }}>{warning}</div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function EnvironmentPanel({ projectId }: { projectId?: string }) {
  const [environments, setEnvironments] = useState<EnvironmentSafe[]>([]);
  const [deployments, setDeployments] = useState<{ id: string; environmentId: string; status: string; createdAt: string }[]>([]);
  const [status, setStatus] = useState("Loading...");
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({});
  const [diagnoseResults, setDiagnoseResults] = useState<Record<string, DiagnoseResult>>({});
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<CreateEnvironmentInput>(defaultEnvForm);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmCommitEnvId, setConfirmCommitEnvId] = useState<string | null>(null);

  const [pullJob, setPullJob] = useState<OneStreamJob | null>(null);
  const [committingPull, setCommittingPull] = useState(false);
  const [deployJob, setDeployJob] = useState<OneStreamJob | null>(null);
  const [exportStyle, setExportStyle] = useState<"mirror" | "add" | "full">("mirror");
  const [syncJob, setSyncJob] = useState<OneStreamJob | null>(null);
  const [syncEnvId, setSyncEnvId] = useState<string | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, Record<string, "mine" | "theirs">>>({});
  const [applyDeletions, setApplyDeletions] = useState(false);
  const [schedules, setSchedules] = useState<Record<string, OneStreamSyncSchedule[]>>({});
  const [scheduleCron, setScheduleCron] = useState("*/5 * * * *");
  const [scheduleApply, setScheduleApply] = useState(false);
  /** Maker-checker: pending developer changes (never exported) and requests waiting for review. */
  const [approvalNotice, setApprovalNotice] = useState<{ pendingRows: number; awaitingReview: number } | null>(null);

  useEffect(() => {
    if (!projectId) {
      setApprovalNotice(null);
      return;
    }
    let cancelled = false;
    void Promise.all([fetchPendingRows({ projectId }), fetchChangeRequestOverview(projectId)])
      .then(([rows, overview]) => {
        if (!cancelled) setApprovalNotice({ pendingRows: rows.length, awaitingReview: overview.awaitingReview });
      })
      .catch(() => {
        if (!cancelled) setApprovalNotice(null);
      });
    return () => { cancelled = true; };
  }, [projectId, deployJob?.status]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [envs, deps] = await Promise.all([
          fetchEnvironments(),
          projectId ? fetchDeployments({ projectId }) : Promise.resolve([])
        ]);
        if (cancelled) return;
        setEnvironments(envs);
        setDeployments(deps as typeof deployments);
        setStatus(envs.length ? `${envs.length} environment${envs.length === 1 ? "" : "s"}` : "No environments configured");
      } catch (err) {
        if (!cancelled) setStatus(err instanceof Error ? err.message : "Failed to load");
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [projectId]);

  function setEnvBusy(id: string, label: string | null) {
    setBusy((prev) => {
      const next = { ...prev };
      if (label) next[id] = label;
      else delete next[id];
      return next;
    });
  }

  function openCreate() {
    setEditingId(null);
    setForm(defaultEnvForm);
    setShowForm(true);
  }

  function openEdit(env: EnvironmentSafe) {
    setEditingId(env.id);
    setForm(envToForm(env));
    setShowForm(true);
  }

  async function handleSave() {
    try {
      if (editingId) {
        const { personalAccessToken, clientSecret, ...rest } = form;
        const updated = await updateEnvironment(editingId, {
          ...rest,
          // Blank secret fields keep the stored values.
          ...(personalAccessToken ? { personalAccessToken } : {}),
          ...(clientSecret ? { clientSecret } : {})
        });
        setEnvironments((prev) => prev.map((e) => (e.id === editingId ? updated : e)));
        setStatus("Environment updated");
      } else {
        const created = await createEnvironment(form);
        setEnvironments((prev) => [...prev, created]);
        setStatus("Environment created - run Diagnose to verify the connection");
      }
      setShowForm(false);
      setEditingId(null);
      setForm(defaultEnvForm);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Save failed");
    }
  }

  async function handleDelete(id: string) {
    try {
      await deleteEnvironment(id);
      setEnvironments((prev) => prev.filter((e) => e.id !== id));
      setStatus("Environment deleted");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Delete failed");
    }
  }

  async function handleTest(id: string) {
    setEnvBusy(id, "Testing...");
    try {
      const result = await testEnvironmentConnection(id);
      setTestResults((prev) => ({ ...prev, [id]: result }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: { success: false, message: err instanceof Error ? err.message : "Test failed", latencyMs: 0, testedAt: new Date().toISOString() }
      }));
    } finally {
      setEnvBusy(id, null);
    }
  }

  async function handleDiagnose(id: string) {
    setEnvBusy(id, "Diagnosing...");
    try {
      const result = await diagnoseEnvironment(id);
      setDiagnoseResults((prev) => ({ ...prev, [id]: result }));
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Diagnose failed");
    } finally {
      setEnvBusy(id, null);
    }
  }

  async function handlePull(envId: string) {
    setEnvBusy(envId, "Pulling...");
    setPullJob(null);
    try {
      // Large applications go through the staged bulk import (commits directly, resumable).
      const osDims = await fetchOneStreamDimensions(envId);
      if (estimateOneStreamPullBytes(osDims) > ONESTREAM_BULK_THRESHOLD_BYTES) {
        const bulk = await waitForOneStreamJob(await startBulkPullJob(envId, { dimensions: [], projectId: projectId || undefined }), (job) => {
          setPullJob(job);
          if (job.status === "running" || job.status === "queued") setStatus(`OneStream (large import): ${job.message}`);
        }, { timeoutMs: 24 * 60 * 60_000 });
        setStatus(bulk.status === "succeeded"
          ? `Imported ${(bulk.result as OneStreamBulkPullJobResult).memberCount.toLocaleString()} members from OneStream ${projectId ? "into this project" : "into a new project"}.`
          : `${bulk.error ?? "Import failed"}${bulk.resumable ? " - resume it from the Import dialog or retry." : ""}`);
        return;
      }
      const finished = await waitForOneStreamJob(await startPullJob(envId, []), (job) => {
        setPullJob(job);
        if (job.status === "running" || job.status === "queued") setStatus(`OneStream: ${job.message}`);
      });
      setStatus(finished.status === "succeeded"
        ? "Pulled metadata from OneStream. Review the preview below, then commit."
        : finished.error ?? "Pull failed");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Pull failed");
    } finally {
      setEnvBusy(envId, null);
    }
  }

  async function handleCommitPull() {
    if (!pullJob || pullJob.status !== "succeeded") return;
    setCommittingPull(true);
    try {
      await commitEnvironmentPull(pullJob.environmentId, { jobId: pullJob.id, projectId: projectId || undefined });
      setStatus(projectId ? "Imported OneStream metadata into this project." : "Imported OneStream metadata into a new project.");
      setPullJob(null);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Commit to project failed");
    } finally {
      setCommittingPull(false);
    }
  }

  async function handleDeploy(envId: string, mode: OneStreamLoadMode) {
    if (!projectId) return;
    setEnvBusy(envId, mode === "validate" ? "Validating..." : "Exporting...");
    setDeployJob(null);
    try {
      const started = exportStyle !== "full"
        ? await startBulkExportJob(envId, { projectId, mode, delta: true, mirror: exportStyle === "mirror" })
        : await startDeployJob(envId, { projectId, mode });
      const finished = await waitForOneStreamJob(started, (job) => {
        setDeployJob(job);
        if (job.status === "running" || job.status === "queued") setStatus(`OneStream: ${job.message}`);
      }, { timeoutMs: 24 * 60 * 60_000 });
      if (finished.status === "failed" || finished.status === "cancelled") {
        setStatus(finished.status === "cancelled" ? "Export cancelled." : finished.error ?? `${mode === "validate" ? "Validation" : "Export"} failed`);
      } else {
        const result = finished.result as OneStreamDeployJobResult | OneStreamBulkExportJobResult;
        const skipped = "skippedUnchanged" in result && result.skippedUnchanged ? ` ${result.skippedUnchanged.toLocaleString()} unchanged item(s) skipped.` : "";
        setStatus((result.report.success
          ? mode === "validate" ? "Validation passed against live OneStream - ready to export." : "Exported to OneStream successfully."
          : "OneStream reported problems - see the report below.") + skipped);
        if (mode === "commit" && result.deploymentId) {
          setDeployments((prev) => [{ id: result.deploymentId as string, environmentId: envId, status: result.report.success ? "success" : "failed", createdAt: finished.updatedAt }, ...prev]);
        }
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Export failed");
    } finally {
      setEnvBusy(envId, null);
    }
  }

  async function projectDimensionNames(): Promise<string[]> {
    if (!projectId) return [];
    return (await fetchDimensions(projectId)).map((d) => d.dimensionName).filter(Boolean);
  }

  async function handleSync(envId: string, apply: boolean, options: { resolutions?: Record<string, Record<string, "mine" | "theirs">>; applyDeletions?: boolean } = {}) {
    if (!projectId) return;
    setEnvBusy(envId, apply ? "Applying OneStream changes..." : "Comparing with OneStream...");
    setSyncJob(null);
    setSyncEnvId(envId);
    try {
      const dimensions = await projectDimensionNames();
      if (dimensions.length === 0) throw new Error("This project has no dimensions to compare.");
      const finished = await waitForOneStreamJob(await startSyncJob(envId, { dimensions, projectId, apply, ...options }), (job) => {
        setSyncJob(job);
        if (job.status === "running" || job.status === "queued") setStatus(`OneStream: ${job.message}`);
      }, { timeoutMs: 24 * 60 * 60_000 });
      if (finished.status !== "succeeded") {
        setStatus(finished.error ?? "Sync did not complete");
        return;
      }
      const result = finished.result as OneStreamSyncJobResult;
      const sum = (key: "safeCount" | "conflictCount" | "deletionCount" | "localCount") => result.dimensions.reduce((n, d) => n + d[key], 0);
      setResolutions({});
      setApplyDeletions(false);
      setStatus(result.applied
        ? `Synced: ${result.membersPulled.toLocaleString()} member(s) updated from OneStream${result.membersDeleted ? `, ${result.membersDeleted} deleted` : ""}. Your local changes were kept.`
        : sum("safeCount") + sum("conflictCount") + sum("deletionCount") === 0
          ? `Up to date with OneStream.${sum("localCount") ? ` ${sum("localCount")} local change(s) are waiting to be exported.` : ""}`
          : `Review below: ${sum("safeCount")} OneStream change(s), ${sum("conflictCount")} conflict(s), ${sum("deletionCount")} deletion(s).`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setEnvBusy(envId, null);
    }
  }

  async function loadSchedules(envId: string) {
    if (!projectId) return;
    try {
      const list = await fetchSyncSchedules(envId, projectId);
      setSchedules((prev) => ({ ...prev, [envId]: list }));
    } catch {
      // Schedules are optional; ignore load failures.
    }
  }

  async function handleCreateSchedule(envId: string) {
    if (!projectId) return;
    try {
      const dimensions = await projectDimensionNames();
      await createSyncSchedule(envId, { projectId, dimensions, apply: scheduleApply, cron: scheduleCron.trim() });
      setStatus(`Scheduled ${scheduleApply ? "sync" : "drift check"} (${scheduleCron.trim()}).`);
      await loadSchedules(envId);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not create the schedule");
    }
  }

  async function handleDeleteSchedule(envId: string, scheduleId: string) {
    await deleteSyncSchedule(envId, scheduleId);
    await loadSchedules(envId);
  }

  useEffect(() => {
    if (!projectId) return;
    for (const env of environments) void loadSchedules(env.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, environments.length]);

  const pullResult = pullJob?.status === "succeeded" && pullJob.kind === "pull" ? (pullJob.result as OneStreamPullJobResult) : null;
  const deployResult = deployJob?.status === "succeeded" ? (deployJob.result as OneStreamDeployJobResult | OneStreamBulkExportJobResult) : null;
  const syncResult = syncJob?.status === "succeeded" ? (syncJob.result as OneStreamSyncJobResult) : null;
  const runningJob = [deployJob, syncJob].find((job) => job && (job.status === "running" || job.status === "queued") && job.kind !== "deploy") ?? null;
  const isPat = (form.authMode ?? "pat") === "pat";

  return (
    <Panel title="OneStream & Cloud Environments">
      <div className="admin-section-card">
        <div className="admin-section-header">
          <h4 className="admin-section-title">
            <Cloud size={16} />
            <span>Configured Environments ({environments.length})</span>
          </h4>
          <ActionButton onClick={() => (showForm ? setShowForm(false) : openCreate())}>
            <Plus size={14} /> {showForm ? "Cancel" : "Add Environment"}
          </ActionButton>
        </div>

        {status && <div className="modal-status" style={{ marginBottom: 12 }}>{status}</div>}
        {approvalNotice && (approvalNotice.pendingRows > 0 || approvalNotice.awaitingReview > 0) && (
          <div className="cr-banner" role="status">
            Only approved metadata is exported.
            {approvalNotice.pendingRows > 0 && ` ${approvalNotice.pendingRows} pending developer change(s) will be left out (their original values are sent).`}
            {approvalNotice.awaitingReview > 0 && ` ${approvalNotice.awaitingReview} change request(s) are waiting for your review - decide them before committing to OneStream.`}
          </div>
        )}

        {showForm && (
          <div className="admin-form-card">
            <h5 style={{ margin: "0 0 12px 0", fontSize: 13, fontWeight: 700 }}>{editingId ? "Edit Environment" : "Configure New Environment"}</h5>
            <div className="admin-form-grid">
              <div className="admin-form-field">
                <label>Environment Name</label>
                <input placeholder="e.g. OS Cloud - General_Demo" value={form.name} onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))} />
              </div>
              <div className="admin-form-field">
                <label>Connection Type</label>
                <select value={form.type} onChange={(e) => setForm((prev) => ({ ...prev, type: e.target.value as "mock" | "onestream" }))}>
                  <option value="onestream">OneStream (Real Connection)</option>
                  <option value="mock">Mock (Offline Testing)</option>
                </select>
              </div>
              <div className="admin-form-field" style={{ gridColumn: "1 / -1" }}>
                <label>OneStream Web Server URL</label>
                <input
                  placeholder="https://tenant.onestreamcloud.com/OneStreamWeb"
                  value={form.baseUrl}
                  onChange={(e) => setForm((prev) => ({ ...prev, baseUrl: e.target.value }))}
                />
              </div>
              <div className="admin-form-field" style={{ gridColumn: "1 / -1" }}>
                <label>REST API URL (optional)</label>
                <input
                  placeholder={derivedApiUrl(form.baseUrl) || "https://tenant.onestreamcloud.com/OneStreamApi"}
                  value={form.apiBaseUrl ?? ""}
                  onChange={(e) => setForm((prev) => ({ ...prev, apiBaseUrl: e.target.value }))}
                />
                <small style={{ color: "var(--muted)" }}>Will use: {derivedApiUrl(form.baseUrl, form.apiBaseUrl) || "(enter a URL)"}</small>
              </div>
              <div className="admin-form-field">
                <label>OneStream Application Name</label>
                <input placeholder="e.g. General_Demo" value={form.appName ?? ""} onChange={(e) => setForm((prev) => ({ ...prev, appName: e.target.value }))} />
              </div>
              <div className="admin-form-field">
                <label>Authentication</label>
                <select value={form.authMode ?? "pat"} onChange={(e) => setForm((prev) => ({ ...prev, authMode: e.target.value as "pat" | "azure_ad" }))}>
                  <option value="pat">OneStream Personal Access Token</option>
                  <option value="azure_ad">Azure AD (client credentials)</option>
                </select>
              </div>
              {isPat ? (
                <>
                  <div className="admin-form-field">
                    <label>Personal Access Token</label>
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={editingId ? "Leave blank to keep the stored token" : "Paste the PAT from OneStream's Identity & Access portal"}
                      value={form.personalAccessToken ?? ""}
                      onChange={(e) => setForm((prev) => ({ ...prev, personalAccessToken: e.target.value }))}
                    />
                  </div>
                  <div className="admin-form-field">
                    <label>PAT Expiry Date</label>
                    <input type="date" value={form.patExpiresAt ?? ""} onChange={(e) => setForm((prev) => ({ ...prev, patExpiresAt: e.target.value }))} />
                  </div>
                </>
              ) : (
                <>
                  <div className="admin-form-field">
                    <label>Azure Tenant ID</label>
                    <input value={form.tenantId ?? ""} onChange={(e) => setForm((prev) => ({ ...prev, tenantId: e.target.value }))} />
                  </div>
                  <div className="admin-form-field">
                    <label>Azure Client ID</label>
                    <input value={form.clientId} onChange={(e) => setForm((prev) => ({ ...prev, clientId: e.target.value }))} />
                  </div>
                  <div className="admin-form-field">
                    <label>Azure Client Secret</label>
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={editingId ? "Leave blank to keep the stored secret" : ""}
                      value={form.clientSecret}
                      onChange={(e) => setForm((prev) => ({ ...prev, clientSecret: e.target.value }))}
                    />
                  </div>
                  <div className="admin-form-field">
                    <label>Azure AD Scope</label>
                    <input placeholder="api://<client-id>/.default" value={form.azureAdScope ?? ""} onChange={(e) => setForm((prev) => ({ ...prev, azureAdScope: e.target.value }))} />
                  </div>
                </>
              )}
              <div className="admin-form-field">
                <label>DimBuilder Dashboard Adapter</label>
                <input placeholder="DimBuilder_Api" value={form.adapterName ?? ""} onChange={(e) => setForm((prev) => ({ ...prev, adapterName: e.target.value }))} />
              </div>
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <ActionButton variant="primary" onClick={() => void handleSave()}>
                {editingId ? "Save Changes" : "Save Environment"}
              </ActionButton>
              <ActionButton onClick={() => { setShowForm(false); setEditingId(null); }}>Cancel</ActionButton>
            </div>
          </div>
        )}

        {environments.map((env) => {
          const expiry = env.authMode === "pat" ? patExpiryTone(env.patExpiresAt) : null;
          const envBusy = busy[env.id];
          const diag = diagnoseResults[env.id];
          return (
            <div key={env.id} className="env-card">
              <div className="env-card-header">
                <div className="env-card-title">
                  <strong style={{ fontSize: 14 }}>{env.name}</strong>
                  <StatusBadge tone={env.isActive ? "success" : "neutral"}>{env.isActive ? "active" : "inactive"}</StatusBadge>
                  <span style={{ fontSize: 11, color: "var(--muted)" }}>({env.type})</span>
                  {expiry && <StatusBadge tone={expiry.tone}>{expiry.label}</StatusBadge>}
                  {env.authMode === "pat" && !env.hasPersonalAccessToken && <StatusBadge tone="danger">no PAT stored</StatusBadge>}
                </div>
              </div>

              <div className="env-card-details">
                <div>
                  <strong>OneStream:</strong> {env.baseUrl || "(no URL)"} &bull; App: <code>{env.appName || "N/A"}</code>
                </div>
                <div>
                  <strong>API:</strong> <code>{derivedApiUrl(env.baseUrl, env.apiBaseUrl) || "N/A"}</code> &bull; Auth: {env.authMode === "pat" ? "Personal Access Token" : "Azure AD"} &bull; Adapter: <code>{env.adapterName || "DimBuilder_Api"}</code>
                </div>
              </div>

              {testResults[env.id] && (
                <div
                  style={{
                    fontSize: 12,
                    padding: "6px 10px",
                    borderRadius: 4,
                    background: testResults[env.id].success ? "rgba(46,156,88,0.1)" : "rgba(214,69,69,0.1)",
                    color: testResults[env.id].success ? "var(--success)" : "var(--danger)"
                  }}
                >
                  {testResults[env.id].message} ({testResults[env.id].latencyMs}ms)
                </div>
              )}

              {diag && (
                <div style={{ fontSize: 12, padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 4, marginTop: 6 }}>
                  {diag.steps.map((step) => (
                    <div key={step.step} style={{ display: "flex", gap: 6, alignItems: "flex-start", padding: "2px 0" }}>
                      {step.ok ? <CheckCircle2 size={14} color="var(--success)" /> : <XCircle size={14} color="var(--danger)" />}
                      <span><strong>{step.step}</strong> ({step.latencyMs}ms): {step.message}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="env-actions-row">
                <ActionButton disabled={Boolean(envBusy)} onClick={() => void handleTest(env.id)}>
                  <RefreshCw size={12} /> Test Login
                </ActionButton>
                <ActionButton disabled={Boolean(envBusy)} onClick={() => void handleDiagnose(env.id)}>
                  <Stethoscope size={12} /> Diagnose
                </ActionButton>
                <ActionButton disabled={Boolean(envBusy)} onClick={() => void handlePull(env.id)}>
                  <ArrowDownToLine size={12} /> Import from OneStream
                </ActionButton>
                {projectId && (
                  <>
                    <ActionButton disabled={Boolean(envBusy)} onClick={() => void handleDeploy(env.id, "validate")}>
                      <ShieldCheck size={12} /> Validate in OneStream
                    </ActionButton>
                    <ActionButton variant="primary" disabled={Boolean(envBusy)} onClick={() => setConfirmCommitEnvId(env.id)}>
                      <Rocket size={12} /> Export to OneStream
                    </ActionButton>
                  </>
                )}
                <ActionButton disabled={Boolean(envBusy)} onClick={() => openEdit(env)}>
                  <Pencil size={12} /> Edit
                </ActionButton>
                <ActionButton variant="danger" disabled={Boolean(envBusy)} onClick={() => setConfirmDeleteId(env.id)}>
                  <Trash2 size={12} /> Delete
                </ActionButton>
                {envBusy && <span style={{ fontSize: 12, color: "var(--muted)" }}>{envBusy}</span>}
              </div>

              {projectId && (
                <div className="env-actions-row" style={{ flexWrap: "wrap", alignItems: "center" }}>
                  <label style={{ fontSize: 12, display: "flex", gap: 4, alignItems: "center" }}>
                    Export:
                    <select value={exportStyle} disabled={Boolean(envBusy)} onChange={(e) => setExportStyle(e.target.value as "mirror" | "add" | "full")}>
                      <option value="mirror">Make OneStream match DimBuilder (recommended)</option>
                      <option value="add">Add &amp; update only (keep OneStream extras)</option>
                      <option value="full">Full project, add only (single upload, small projects)</option>
                    </select>
                  </label>
                  <ActionButton disabled={Boolean(envBusy)} onClick={() => void handleSync(env.id, false)}>
                    <RefreshCw size={12} /> Compare &amp; sync from OneStream
                  </ActionButton>
                  <label style={{ fontSize: 12, display: "flex", gap: 4, alignItems: "center" }}>
                    Auto-sync:
                    <select value={scheduleCron} onChange={(e) => setScheduleCron(e.target.value)}>
                      {SCHEDULE_OPTIONS.map((option) => (
                        <option key={option.cron} value={option.cron}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: 12, display: "flex", gap: 4, alignItems: "center" }}>
                    What to do:
                    <select value={scheduleApply ? "apply" : "report"} onChange={(e) => setScheduleApply(e.target.value === "apply")}>
                      <option value="report">Only report changes</option>
                      <option value="apply">Apply safe changes (conflicts &amp; deletions wait for review)</option>
                    </select>
                  </label>
                  <ActionButton disabled={Boolean(envBusy)} onClick={() => void handleCreateSchedule(env.id)}>
                    <Clock size={12} /> Schedule
                  </ActionButton>
                </div>
              )}
              {projectId && (schedules[env.id]?.length ?? 0) > 0 && (
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  {schedules[env.id].map((schedule) => (
                    <div key={schedule.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "2px 0" }}>
                      <StatusBadge tone={schedule.status === "active" ? "success" : "neutral"}>{schedule.status}</StatusBadge>
                      <span>
                        {schedule.actionConfig.apply ? "Sync" : "Drift check"} &bull; {scheduleLabel(schedule.triggerConfig.cron)} &bull; {schedule.actionConfig.dimensions?.length ?? 0} dimension(s)
                      </span>
                      <ActionButton variant="danger" onClick={() => void handleDeleteSchedule(env.id, schedule.id)}>
                        <Trash2 size={12} />
                      </ActionButton>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {pullJob && (pullJob.status === "running" || pullJob.status === "queued") && (
        <progress style={{ width: "100%", marginTop: 10 }} value={pullJob.progress.completed} max={Math.max(pullJob.progress.total, 1)} />
      )}

      {pullResult && pullJob && (
        <div style={{ marginTop: 14, padding: 12, border: "2px solid var(--primary)", borderRadius: "var(--radius-sm)", background: "var(--surface-subtle)" }}>
          <h4 style={{ margin: "0 0 6px 0", color: "var(--primary)" }}>Pulled Metadata Preview</h4>
          <p style={{ fontSize: 12, margin: 0, marginBottom: 8 }}>
            {pullResult.dimensionCount} dimension(s), {pullResult.xmlLength.toLocaleString()} characters of OneStream XML
            {pullResult.preview.warningCount ? `, ${pullResult.preview.warningCount} warning(s)` : ""}.
          </p>
          <ActionButton onClick={() => void handleCommitPull()} disabled={committingPull}>
            {committingPull ? "Importing..." : projectId ? "Commit into this project" : "Commit into a new project"}
          </ActionButton>
        </div>
      )}

      {deployJob && (deployJob.status === "running" || deployJob.status === "queued") && (
        <progress style={{ width: "100%", marginTop: 10 }} value={deployJob.progress.completed} max={Math.max(deployJob.progress.total, 1)} />
      )}
      {syncJob && (syncJob.status === "running" || syncJob.status === "queued") && (
        <progress style={{ width: "100%", marginTop: 10 }} value={syncJob.progress.completed} max={Math.max(syncJob.progress.total, 1)} />
      )}
      {runningJob && (
        <ActionButton onClick={() => void cancelOneStreamJob(runningJob.id).catch(() => undefined)}>Cancel</ActionButton>
      )}

      {syncResult && !syncResult.applied && syncEnvId && (
        <SyncPreview
          result={syncResult}
          resolutions={resolutions}
          onResolve={(dim, member, choice) => setResolutions((prev) => ({ ...prev, [dim]: { ...(prev[dim] ?? {}), [member]: choice } }))}
          applyDeletions={applyDeletions}
          onApplyDeletionsChange={setApplyDeletions}
          busy={Boolean(busy[syncEnvId])}
          onApply={() => void handleSync(syncEnvId, true, { resolutions, applyDeletions })}
        />
      )}

      {deployResult && (
        <div style={{ marginTop: 14, padding: 12, border: `2px solid ${deployResult.report.success ? "var(--success)" : "#e0972b"}`, borderRadius: "var(--radius-sm)" }}>
          <h4 style={{ margin: "0 0 6px 0" }}>
            {deployResult.mode === "validate" ? "OneStream Validation Report" : "OneStream Export Report"} &mdash;{" "}
            {deployResult.report.success ? "passed" : "issues found"}
          </h4>
          <LoadReportSummary report={deployResult.report} />
        </div>
      )}

      {deployments.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <h4 style={{ fontSize: "0.9rem", marginBottom: "0.5rem" }}>Recent Deployments</h4>
          {deployments.slice(0, 10).map((d) => (
            <div key={d.id} style={{ fontSize: 12, padding: "4px 0", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <StatusBadge tone={d.status === "success" ? "success" : d.status === "failed" ? "danger" : "info"}>{d.status}</StatusBadge>
              <span>{new Date(d.createdAt).toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={!!confirmDeleteId}
        title="Delete Environment"
        message="This will permanently remove the environment and all associated configuration. This cannot be undone."
        onConfirm={() => { if (confirmDeleteId) { void handleDelete(confirmDeleteId); setConfirmDeleteId(null); } }}
        onCancel={() => setConfirmDeleteId(null)}
      />
      <ConfirmDialog
        open={!!confirmCommitEnvId}
        title="Export to OneStream"
        message="This writes this project's members and relationships into the live OneStream application. Run 'Validate in OneStream' first. Continue?"
        confirmLabel="Export"
        confirmVariant="primary"
        onConfirm={() => { if (confirmCommitEnvId) { void handleDeploy(confirmCommitEnvId, "commit"); setConfirmCommitEnvId(null); } }}
        onCancel={() => setConfirmCommitEnvId(null)}
      />
    </Panel>
  );
}
