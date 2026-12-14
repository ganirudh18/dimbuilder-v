import { useEffect, useState } from "react";
import { CheckCircle2, Clock, XCircle } from "lucide-react";
import type { WorkflowInstance } from "../../shared/workflowTypes";
import type { ChangeSetRecord } from "../../shared/types";
import {
  approveAllDimensionWorkflows,
  approveWorkflowStep,
  fetchChangeSet,
  fetchWorkflowInstances,
  rejectAllDimensionWorkflows,
  rejectWorkflowInstance,
} from "../api/client";
import { useAuth } from "../auth/useAuth";
import { ActionButton, Panel, StatusBadge } from "./ui";

/**
 * Per-dimension approval queue for developer-proposed member/relationship changes.
 * Admins see every pending proposal for this dimension with Approve/Reject controls;
 * everyone else sees only their own submissions with a read-only status badge.
 */
export function MemberApprovalsPanel({
  projectId,
  dimensionId,
  onApprovalsChanged,
}: {
  projectId: string;
  dimensionId: string;
  onApprovalsChanged?: () => void;
}) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [instances, setInstances] = useState<WorkflowInstance[]>([]);
  const [changeSets, setChangeSets] = useState<Record<string, ChangeSetRecord>>({});
  const [status, setStatus] = useState("Loading...");
  const [actingId, setActingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [showBatchReject, setShowBatchReject] = useState(false);
  const [batchRejectComment, setBatchRejectComment] = useState("");

  async function load() {
    try {
      const insts = await fetchWorkflowInstances(projectId, { dimensionId });
      setInstances(insts);
      const details = await Promise.all(
        insts.map((inst) => fetchChangeSet(projectId, inst.changeSetId).catch(() => null))
      );
      const map: Record<string, ChangeSetRecord> = {};
      for (const detail of details) {
        if (detail) map[detail.changeSet.id] = detail.changeSet;
      }
      setChangeSets(map);
      setStatus("");
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Failed to load pending approvals");
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, dimensionId]);

  const visibleInstances = isAdmin ? instances : instances.filter((inst) => inst.submittedBy === user?.id);
  const pending = visibleInstances.filter((inst) => inst.status === "in_progress");
  const decided = visibleInstances.filter((inst) => inst.status !== "in_progress");

  function statusLabel(inst: WorkflowInstance): string {
    if (inst.status === "in_progress") return "Waiting for Approval";
    if (inst.status === "approved") return "Approved";
    if (inst.status === "rejected") return "Rejected";
    return inst.status;
  }

  function statusTone(inst: WorkflowInstance): "success" | "danger" | "warning" {
    if (inst.status === "approved") return "success";
    if (inst.status === "rejected") return "danger";
    return "warning";
  }

  function describe(inst: WorkflowInstance): string {
    return changeSets[inst.changeSetId]?.name ?? "Proposed change";
  }

  async function handleApprove(instanceId: string) {
    setActingId(instanceId);
    try {
      await approveWorkflowStep(instanceId, {});
      setStatus("Approved. The change is now live.");
      await load();
      onApprovalsChanged?.();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Approve failed");
    } finally {
      setActingId(null);
    }
  }

  async function handleReject(instanceId: string) {
    setActingId(instanceId);
    try {
      await rejectWorkflowInstance(instanceId, { comment: comment.trim() || undefined });
      setStatus("Rejected.");
      setRejectingId(null);
      setComment("");
      await load();
      onApprovalsChanged?.();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Reject failed");
    } finally {
      setActingId(null);
    }
  }

  async function handleApproveAll() {
    if (pending.length === 0) return;
    setActingId("batch");
    try {
      const res = await approveAllDimensionWorkflows(projectId, dimensionId);
      setStatus(`Approved all ${res.approvedCount} pending change(s) for this dimension.`);
      await load();
      onApprovalsChanged?.();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Batch approve failed");
    } finally {
      setActingId(null);
    }
  }

  async function handleRejectAll() {
    if (pending.length === 0) return;
    setActingId("batch");
    try {
      const res = await rejectAllDimensionWorkflows(projectId, dimensionId, batchRejectComment.trim() || undefined);
      setStatus(`Rejected all ${res.rejectedCount} pending change(s) for this dimension.`);
      setShowBatchReject(false);
      setBatchRejectComment("");
      await load();
      onApprovalsChanged?.();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Batch reject failed");
    } finally {
      setActingId(null);
    }
  }

  return (
    <Panel title={isAdmin ? "Pending Approvals" : "My Submitted Changes"}>
      <p style={{ fontSize: "0.85rem", color: "var(--muted)", margin: "0 0 16px 0" }}>
        {isAdmin
          ? "Older single-change proposals for this dimension. New developer changes are grouped into change requests - review them from Change Requests in the top navigation."
          : "Older single-change proposals for this dimension. Your new changes are collected in your change request - open Change Requests in the top navigation to review and submit it."}
      </p>
      {status && <div className="modal-status" style={{ marginBottom: 14 }}>{status}</div>}

      {pending.length === 0 && decided.length === 0 && !status && (
        <div style={{ textAlign: "center", padding: "3rem 1rem", color: "var(--muted)", background: "var(--surface-subtle)", borderRadius: "var(--radius)" }}>
          <Clock size={36} style={{ marginBottom: "0.75rem", opacity: 0.4 }} />
          <p style={{ fontSize: "0.9rem", margin: 0, fontWeight: 600 }}>No changes are pending approval for this dimension.</p>
        </div>
      )}

      {pending.length > 0 && (
        <div style={{ marginBottom: "1.5rem" }}>
          {isAdmin && (
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 12,
                marginBottom: 16,
                padding: "12px 16px",
                background: "rgba(249, 115, 22, 0.08)",
                border: "1px solid rgba(249, 115, 22, 0.3)",
                borderRadius: "var(--radius-sm)",
              }}
            >
              <div>
                <strong style={{ fontSize: 13, color: "#ea580c" }}>Batch Review Actions</strong>
                <div style={{ fontSize: 11, color: "var(--muted)" }}>
                  Accept or reject all {pending.length} pending change(s) for this dimension at once
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <ActionButton
                  variant="primary"
                  disabled={actingId !== null}
                  onClick={() => void handleApproveAll()}
                >
                  <CheckCircle2 size={14} /> Accept All ({pending.length})
                </ActionButton>
                {showBatchReject ? (
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      placeholder="Batch rejection reason (optional)"
                      value={batchRejectComment}
                      onChange={(e) => setBatchRejectComment(e.target.value)}
                      style={{
                        height: 34,
                        padding: "0 10px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-strong)",
                        background: "var(--surface)",
                        fontSize: 13,
                        minWidth: 200,
                      }}
                    />
                    <ActionButton
                      variant="danger"
                      disabled={actingId !== null}
                      onClick={() => void handleRejectAll()}
                    >
                      Confirm Reject All
                    </ActionButton>
                    <ActionButton
                      onClick={() => {
                        setShowBatchReject(false);
                        setBatchRejectComment("");
                      }}
                    >
                      Cancel
                    </ActionButton>
                  </div>
                ) : (
                  <ActionButton
                    variant="danger"
                    disabled={actingId !== null}
                    onClick={() => setShowBatchReject(true)}
                  >
                    <XCircle size={14} /> Reject All ({pending.length})
                  </ActionButton>
                )}
              </div>
            </div>
          )}

          <h4 style={{ fontSize: "0.95rem", fontWeight: 700, margin: "0 0 12px 0" }}>
            Awaiting Approval ({pending.length})
          </h4>
          {pending.map((inst) => (
            <div key={inst.id} className="approval-card">
              <div className="approval-card-header">
                <div className="approval-card-title">
                  <strong>{describe(inst)}</strong>
                  <span>
                    Submitted by <code>{inst.submittedBy}</code> on {new Date(inst.submittedAt).toLocaleString()}
                  </span>
                </div>
                <StatusBadge tone="warning">
                  <Clock size={12} /> {statusLabel(inst)}
                </StatusBadge>
              </div>

              {isAdmin && (
                <div className="approval-card-actions">
                  <ActionButton
                    variant="primary"
                    disabled={actingId === inst.id || actingId === "batch"}
                    onClick={() => void handleApprove(inst.id)}
                  >
                    <CheckCircle2 size={14} /> Approve
                  </ActionButton>
                  {rejectingId === inst.id ? (
                    <>
                      <input
                        placeholder="Rejection reason (optional)"
                        value={comment}
                        onChange={(e) => setComment(e.target.value)}
                        style={{
                          height: 34,
                          padding: "0 10px",
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-strong)",
                          background: "var(--surface)",
                          fontSize: 13,
                          minWidth: 240,
                        }}
                      />
                      <ActionButton
                        variant="danger"
                        disabled={actingId === inst.id || actingId === "batch"}
                        onClick={() => void handleReject(inst.id)}
                      >
                        Confirm Reject
                      </ActionButton>
                      <ActionButton
                        onClick={() => {
                          setRejectingId(null);
                          setComment("");
                        }}
                      >
                        Cancel
                      </ActionButton>
                    </>
                  ) : (
                    <ActionButton
                      variant="danger"
                      disabled={actingId === inst.id || actingId === "batch"}
                      onClick={() => setRejectingId(inst.id)}
                    >
                      <XCircle size={14} /> Reject
                    </ActionButton>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {decided.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <h4 style={{ fontSize: "0.95rem", fontWeight: 700, margin: "0 0 12px 0" }}>Recent Decisions</h4>
          <div style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", overflow: "hidden" }}>
            {decided.slice(0, 10).map((inst, idx) => (
              <div
                key={inst.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "10px 14px",
                  borderBottom: idx < decided.length - 1 ? "1px solid var(--border)" : 0,
                  fontSize: 13,
                  background: "var(--surface)",
                }}
              >
                <div>
                  <strong style={{ color: "var(--text)" }}>{describe(inst)}</strong>
                  <div style={{ fontSize: 11, color: "var(--muted)" }}>
                    Submitted {new Date(inst.submittedAt).toLocaleDateString()}
                  </div>
                </div>
                <StatusBadge tone={statusTone(inst)}>
                  {inst.status === "approved" ? <CheckCircle2 size={12} /> : <XCircle size={12} />} {statusLabel(inst)}
                </StatusBadge>
              </div>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}
