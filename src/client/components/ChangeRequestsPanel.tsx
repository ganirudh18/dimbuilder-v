import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Clock, Send, Undo2, XCircle } from "lucide-react";
import type {
  ChangeRequestDetail,
  ChangeRequestItem,
  ChangeRequestRow,
  ChangeRequestStatus,
  ChangeRequestSummary
} from "../../shared/changeRequestTypes";
import {
  approveChangeRequest,
  fetchChangeRequest,
  fetchChangeRequests,
  recallChangeRequest,
  rejectChangeRequest,
  submitChangeRequest,
  withdrawChangeRequestItems
} from "../api/client";
import { useAuth } from "../auth/useAuth";
import { ActionButton, EmptyState, Panel, StatusBadge } from "./ui";

/**
 * Maker-checker workspace.
 * Developers: review their draft change request, withdraw individual changes, submit it for
 * approval, recall a submitted request. Admins: review submitted requests (before/after per row)
 * and approve or decline them, whole or change by change.
 */

type Tone = "neutral" | "primary" | "success" | "warning" | "danger" | "info";

const STATUS_LABEL: Record<ChangeRequestStatus, string> = {
  draft: "Draft - not submitted",
  submitted: "Waiting for approval",
  approved: "Approved",
  rejected: "Declined",
  partially_approved: "Partially approved"
};

const STATUS_TONE: Record<ChangeRequestStatus, Tone> = {
  draft: "info",
  submitted: "warning",
  approved: "success",
  rejected: "danger",
  partially_approved: "primary"
};

const ITEM_TONE: Record<string, Tone> = { pending: "warning", approved: "success", rejected: "danger", withdrawn: "neutral" };

const OPERATION_LABEL: Record<string, string> = { create: "Add", update: "Edit", move: "Move", delete: "Delete" };

type View = "open" | "history";

export function ChangeRequestsPanel({ projectId, onChanged }: { projectId: string; onChanged?: () => void }) {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [view, setView] = useState<View>("open");
  const [requests, setRequests] = useState<ChangeRequestSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChangeRequestDetail | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  const openStatuses: ChangeRequestStatus[] = isAdmin ? ["submitted"] : ["draft", "submitted"];
  const historyStatuses: ChangeRequestStatus[] = ["approved", "rejected", "partially_approved"];

  const loadList = useCallback(async () => {
    try {
      const list = await fetchChangeRequests({ projectId, statuses: view === "open" ? openStatuses : historyStatuses });
      setRequests(list);
      setSelectedId((current) => (current && list.some((request) => request.id === current) ? current : list[0]?.id ?? null));
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Could not load change requests");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, view, isAdmin]);

  const loadDetail = useCallback(async (id: string | null) => {
    setChecked(new Set());
    if (!id) {
      setDetail(null);
      return;
    }
    try {
      setDetail(await fetchChangeRequest(id));
    } catch (caught) {
      setDetail(null);
      setStatus(caught instanceof Error ? caught.message : "Could not load the change request");
    }
  }, []);

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => { void loadDetail(selectedId); }, [selectedId, loadDetail]);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setStatus("");
    try {
      await action();
      setStatus(success);
      setReason("");
      await loadList();
      await loadDetail(selectedId);
      onChanged?.();
    } catch (caught) {
      setStatus(caught instanceof Error ? caught.message : "Action failed");
    } finally {
      setBusy(false);
    }
  }

  const request = detail?.request ?? null;
  const pendingItems = useMemo(() => detail?.items.filter((item) => item.status === "pending") ?? [], [detail]);
  const selectedItemIds = [...checked];
  const isOwner = Boolean(request && user && request.createdBy === user.id);
  const canReview = isAdmin && request?.status === "submitted" && !isOwner;
  const canManage = isOwner && (request?.status === "draft" || request?.status === "submitted");

  function toggleItem(item: ChangeRequestItem) {
    setChecked((current) => {
      const next = new Set(current);
      const group = [item.id, ...item.linkedItemIds];
      const selecting = !next.has(item.id);
      for (const id of group) {
        if (selecting) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function toggleExpanded(itemId: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  const rowsByItem = useMemo(() => {
    const map = new Map<string, ChangeRequestRow[]>();
    for (const row of detail?.rows ?? []) {
      const list = map.get(row.itemId) ?? [];
      list.push(row);
      map.set(row.itemId, list);
    }
    return map;
  }, [detail]);

  return (
    <Panel className="change-requests-panel">
      <div className="panel-heading">
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>Change Requests</h2>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--muted)" }}>
            {isAdmin
              ? "Developer changes wait here for your decision. Nothing a developer changes reaches OneStream until you approve it."
              : "Your edits are collected in a draft change request. Submit it when you are ready; an admin approves or declines it before anything can be exported."}
          </p>
        </div>
        <div className="cr-view-toggle" role="tablist" aria-label="Change request list">
          <button type="button" role="tab" aria-selected={view === "open"} className={view === "open" ? "active" : ""} onClick={() => setView("open")}>
            {isAdmin ? "Awaiting review" : "Open"}
          </button>
          <button type="button" role="tab" aria-selected={view === "history"} className={view === "history" ? "active" : ""} onClick={() => setView("history")}>
            History
          </button>
        </div>
      </div>

      {status && <div className="modal-status" style={{ marginBottom: 12 }}>{status}</div>}

      <div className="cr-layout">
        <aside className="cr-list" aria-label="Change requests">
          {requests.length === 0 ? (
            <EmptyState title={view === "open" ? (isAdmin ? "Nothing to review" : "No open change requests") : "No decided requests yet"}>
              {view === "open" && !isAdmin
                ? "Edit members or the hierarchy and your changes will appear here as a draft."
                : "Requests appear here once they exist."}
            </EmptyState>
          ) : requests.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`cr-list-item ${item.id === selectedId ? "active" : ""}`}
              onClick={() => setSelectedId(item.id)}
            >
              <span className="cr-list-title">{item.name}</span>
              <span className="cr-list-meta">
                {item.createdBy} - {item.itemCount} change(s)
                {item.submittedAt ? ` - ${new Date(item.submittedAt).toLocaleString()}` : ""}
              </span>
              <StatusBadge tone={STATUS_TONE[item.status]}>{STATUS_LABEL[item.status]}</StatusBadge>
            </button>
          ))}
        </aside>

        <section className="cr-detail" aria-live="polite">
          {!request ? (
            <EmptyState title="Select a change request">Pick a request on the left to see its changes.</EmptyState>
          ) : (
            <>
              <div className="approval-card" style={{ borderLeftColor: request.status === "approved" ? "var(--success)" : request.status === "rejected" ? "var(--danger-text)" : "#f97316" }}>
                <div className="approval-card-header">
                  <div className="approval-card-title">
                    <strong>{request.name}</strong>
                    <span>
                      By <code>{request.createdBy}</code>
                      {request.submittedAt ? ` - submitted ${new Date(request.submittedAt).toLocaleString()}` : " - not submitted yet"}
                      {request.decidedBy ? ` - decided by ${request.decidedBy}` : ""}
                    </span>
                    {request.description && <span>Note: {request.description}</span>}
                    {request.decisionComment && <span>Admin comment: {request.decisionComment}</span>}
                  </div>
                  <StatusBadge tone={STATUS_TONE[request.status]}>
                    {request.status === "submitted" ? <Clock size={12} /> : request.status === "approved" ? <CheckCircle2 size={12} /> : null}
                    {STATUS_LABEL[request.status]}
                  </StatusBadge>
                </div>

                {canManage && request.status === "draft" && (
                  <div className="cr-actions">
                    <textarea
                      className="cr-textarea"
                      placeholder="Optional note for the admin (what and why)"
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                    />
                    <div className="approval-card-actions">
                      <ActionButton
                        variant="primary"
                        disabled={busy || pendingItems.length === 0}
                        onClick={() => void run(() => submitChangeRequest(request.id, note.trim() || undefined), "Submitted. The admin has been notified.").then(() => setNote(""))}
                      >
                        <Send size={14} /> Submit for approval ({pendingItems.length})
                      </ActionButton>
                      <ActionButton
                        disabled={busy || selectedItemIds.length === 0}
                        onClick={() => void run(() => withdrawChangeRequestItems(request.id, selectedItemIds), "Selected changes were undone.")}
                      >
                        <Undo2 size={14} /> Undo selected
                      </ActionButton>
                      <ActionButton
                        variant="danger"
                        disabled={busy}
                        onClick={() => {
                          if (!window.confirm("Undo every change in this draft? This cannot be reversed.")) return;
                          void run(() => withdrawChangeRequestItems(request.id), "Draft discarded and all its changes undone.");
                        }}
                      >
                        Discard draft
                      </ActionButton>
                    </div>
                  </div>
                )}

                {canManage && request.status === "submitted" && (
                  <div className="approval-card-actions">
                    <ActionButton disabled={busy} onClick={() => void run(() => recallChangeRequest(request.id), "Recalled to draft. You can keep editing and submit again.")}>
                      Recall to draft
                    </ActionButton>
                    <ActionButton
                      disabled={busy || selectedItemIds.length === 0}
                      onClick={() => void run(() => withdrawChangeRequestItems(request.id, selectedItemIds), "Selected changes were undone.")}
                    >
                      <Undo2 size={14} /> Undo selected
                    </ActionButton>
                  </div>
                )}

                {canReview && (
                  <div className="cr-actions">
                    <div className="approval-card-actions">
                      <ActionButton
                        variant="primary"
                        disabled={busy}
                        onClick={() => void run(
                          () => approveChangeRequest(request.id, selectedItemIds.length ? { itemIds: selectedItemIds } : {}),
                          selectedItemIds.length ? "Selected changes approved." : "All changes approved and live."
                        )}
                      >
                        <CheckCircle2 size={14} /> {selectedItemIds.length ? `Approve selected (${selectedItemIds.length})` : `Approve all (${pendingItems.length})`}
                      </ActionButton>
                    </div>
                    <textarea
                      className="cr-textarea"
                      placeholder="Reason for declining (required to decline)"
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                    <div className="approval-card-actions">
                      <ActionButton
                        variant="danger"
                        disabled={busy || !reason.trim()}
                        onClick={() => void run(
                          () => rejectChangeRequest(request.id, { comment: reason.trim(), ...(selectedItemIds.length ? { itemIds: selectedItemIds } : {}) }),
                          selectedItemIds.length ? "Selected changes declined and undone." : "Change request declined; its changes were undone."
                        )}
                      >
                        <XCircle size={14} /> {selectedItemIds.length ? `Decline selected (${selectedItemIds.length})` : `Decline all (${pendingItems.length})`}
                      </ActionButton>
                    </div>
                  </div>
                )}
                {isAdmin && isOwner && request.status === "submitted" && (
                  <div className="modal-status">This is your own request; another admin has to decide it.</div>
                )}
              </div>

              <h3 className="cr-section-title">Changes ({detail?.items.length ?? 0})</h3>
              {(detail?.items.length ?? 0) === 0 && <EmptyState title="No changes">This request has no changes.</EmptyState>}
              <ul className="cr-items">
                {detail?.items.map((item) => {
                  const rows = rowsByItem.get(item.id) ?? [];
                  const selectable = item.status === "pending" && (canReview || canManage);
                  const open = expanded.has(item.id);
                  return (
                    <li key={item.id} className={`cr-item ${item.status}`}>
                      <div className="cr-item-header">
                        {selectable && (
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.label}`}
                            checked={checked.has(item.id)}
                            onChange={() => toggleItem(item)}
                          />
                        )}
                        <button type="button" className="cr-expand" onClick={() => toggleExpanded(item.id)} aria-expanded={open} aria-label={open ? "Hide details" : "Show details"}>
                          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                        <div className="cr-item-text">
                          <strong>{item.label}</strong>
                          <span>
                            {item.dimensionName ? `${item.dimensionName} - ` : ""}
                            {item.mode === "deferred" ? "Applied only when approved" : `${item.rowCount} row(s) flagged in place`}
                            {item.linkedItemIds.length > 0 ? ` - decided together with ${item.linkedItemIds.length} related change(s)` : ""}
                          </span>
                          {item.decisionComment && item.status !== "pending" && <span>Comment: {item.decisionComment}</span>}
                        </div>
                        <StatusBadge tone={ITEM_TONE[item.status] ?? "neutral"}>{item.status}</StatusBadge>
                      </div>
                      {open && (
                        <div className="cr-item-body">
                          {item.mode === "deferred" ? (
                            <DeferredSummary item={item} />
                          ) : rows.length === 0 ? (
                            <span className="cr-muted">No row details.</span>
                          ) : (
                            <table className="cr-diff">
                              <thead>
                                <tr><th>Change</th><th>Row</th><th>Field</th><th>Before</th><th>After</th></tr>
                              </thead>
                              <tbody>
                                {rows.flatMap((row) => diffRow(row).map((line, index) => (
                                  <tr key={`${row.id}-${index}`}>
                                    {index === 0 ? <td>{OPERATION_LABEL[row.operation] ?? row.operation}</td> : <td />}
                                    {index === 0 ? <td>{row.kind === "member" ? "Member" : "Relationship"} {row.label}</td> : <td />}
                                    <td>{line.field}</td>
                                    <td className="cr-before">{line.before}</td>
                                    <td className="cr-after">{line.after}</td>
                                  </tr>
                                )))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>
      </div>
    </Panel>
  );
}

function DeferredSummary({ item }: { item: ChangeRequestItem }) {
  const entries = Object.entries(item.payload).filter(([key]) => !["kind", "payloadId", "replacesProject"].includes(key));
  return (
    <div className="cr-muted">
      {item.payload.replacesProject === true && <p style={{ margin: "0 0 6px" }}>Replaces the project's metadata when approved. Other pending changes in the project must be decided first.</p>}
      {entries.length > 0 && (
        <pre className="cr-payload">{JSON.stringify(Object.fromEntries(entries), null, 2)}</pre>
      )}
    </div>
  );
}

function display(value: unknown): string {
  if (value === undefined || value === null || value === "") return "-";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Field-level before/after lines for one changed row. */
export function diffRow(row: Pick<ChangeRequestRow, "kind" | "operation" | "before" | "after">): Array<{ field: string; before: string; after: string }> {
  const before = (row.before ?? {}) as unknown as Record<string, unknown>;
  const after = (row.after ?? {}) as unknown as Record<string, unknown>;
  if (row.operation === "delete") {
    return [{ field: row.kind === "member" ? "Member" : "Parent -> Child", before: row.kind === "member" ? display(before.memberKey) : `${display(before.parentKey)} -> ${display(before.childKey)}`, after: "(deleted)" }];
  }
  if (row.operation === "create" && !row.before) {
    return [{ field: row.kind === "member" ? "Member" : "Parent -> Child", before: "(new)", after: row.kind === "member" ? display(after.memberKey) : `${display(after.parentKey)} -> ${display(after.childKey)}` }];
  }
  const lines: Array<{ field: string; before: string; after: string }> = [];
  const topFields = row.kind === "member"
    ? [["memberKey", "Name"], ["description", "Description"], ["isActive", "Active"]]
    : [["parentKey", "Parent"], ["childKey", "Child"], ["aggregationWeight", "Aggregation Weight"], ["ownershipType", "Ownership Type"]];
  for (const [key, label] of topFields) {
    if (display(before[key]) !== display(after[key])) lines.push({ field: label, before: display(before[key]), after: display(after[key]) });
  }
  const beforeProps = (before.properties ?? {}) as Record<string, unknown>;
  const afterProps = (after.properties ?? {}) as Record<string, unknown>;
  const shown = new Set(lines.map((line) => line.field));
  for (const key of new Set([...Object.keys(beforeProps), ...Object.keys(afterProps)])) {
    if (shown.has(key)) continue;
    if (display(beforeProps[key]) !== display(afterProps[key])) lines.push({ field: key, before: display(beforeProps[key]), after: display(afterProps[key]) });
  }
  return lines.length ? lines : [{ field: "-", before: "(unchanged)", after: "(unchanged)" }];
}
