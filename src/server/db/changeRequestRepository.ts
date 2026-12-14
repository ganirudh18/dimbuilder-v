import { nanoid } from "nanoid";
import type {
  ChangeRequestItem,
  ChangeRequestItemMode,
  ChangeRequestItemStatus,
  ChangeRequestRow,
  ChangeRequestRowKind,
  ChangeRequestRowOperation,
  ChangeRequestRowSnapshot,
  ChangeRequestStatus,
  ChangeRequestSummary
} from "../../shared/changeRequestTypes";
import type { DbClient } from "./dbClient";

/** Tables behind maker-checker change requests (migration 015_change_requests). */

function now(): string {
  return new Date().toISOString();
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

function placeholders(values: unknown[]): string {
  return values.map(() => "?").join(", ");
}

async function inChunks<T>(values: string[], run: (batch: string[]) => Promise<T[]>, size = 400): Promise<T[]> {
  const unique = [...new Set(values)];
  const out: T[] = [];
  for (let i = 0; i < unique.length; i += size) out.push(...await run(unique.slice(i, i + size)));
  return out;
}

export interface ChangeRequestItemRecord extends Omit<ChangeRequestItem, "linkedItemIds" | "rowCount" | "dimensionName"> {}

export interface ChangeRequestRowRecord extends Omit<ChangeRequestRow, "after"> {
  createdBy: string;
}

function mapItem(row: Record<string, unknown>): ChangeRequestItemRecord {
  return {
    id: String(row.id),
    changeSetId: String(row.change_set_id),
    projectId: String(row.project_id),
    dimensionId: String(row.dimension_id ?? ""),
    action: String(row.action),
    label: String(row.label ?? ""),
    mode: String(row.mode ?? "in_place") as ChangeRequestItemMode,
    status: String(row.status ?? "pending") as ChangeRequestItemStatus,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    decidedBy: row.decided_by ? String(row.decided_by) : null,
    decidedAt: row.decided_at ? String(row.decided_at) : null,
    decisionComment: String(row.decision_comment ?? "")
  };
}

function mapRow(row: Record<string, unknown>): ChangeRequestRowRecord {
  return {
    id: String(row.id),
    changeSetId: String(row.change_set_id),
    itemId: String(row.item_id ?? ""),
    projectId: String(row.project_id),
    dimensionId: String(row.dimension_id),
    kind: String(row.kind) as ChangeRequestRowKind,
    entityId: String(row.entity_id),
    operation: String(row.operation) as ChangeRequestRowOperation,
    label: String(row.label ?? ""),
    before: parseJson<ChangeRequestRowSnapshot | null>(row.before_json, null),
    status: String(row.status ?? "pending") as ChangeRequestItemStatus,
    createdBy: String(row.created_by)
  };
}

export function mapChangeRequestSummary(row: Record<string, unknown>, counts?: { itemCount: number; pendingItemCount: number }): ChangeRequestSummary {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    status: String(row.request_status ?? row.status) as ChangeRequestStatus,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    submittedAt: row.submitted_at ? String(row.submitted_at) : null,
    decidedBy: row.decided_by ? String(row.decided_by) : null,
    decidedAt: row.decided_at ? String(row.decided_at) : null,
    decisionComment: String(row.decision_comment ?? ""),
    itemCount: counts?.itemCount ?? 0,
    pendingItemCount: counts?.pendingItemCount ?? 0
  };
}

/** change_sets.status only allows the release change-set values; keep it roughly in step. */
function legacyStatusFor(status: ChangeRequestStatus): string {
  if (status === "approved" || status === "partially_approved") return "approved";
  if (status === "rejected") return "rejected";
  return "draft";
}

export function createChangeRequestRepository(client: DbClient) {
  async function countsFor(changeSetIds: string[]): Promise<Map<string, { itemCount: number; pendingItemCount: number }>> {
    const rows = await inChunks(changeSetIds, (batch) => client.query<Record<string, unknown>>(
      `SELECT change_set_id, status, COUNT(*) AS n FROM change_request_items
       WHERE change_set_id IN (${placeholders(batch)}) GROUP BY change_set_id, status`,
      batch
    ));
    const counts = new Map<string, { itemCount: number; pendingItemCount: number }>();
    for (const row of rows) {
      const id = String(row.change_set_id);
      const entry = counts.get(id) ?? { itemCount: 0, pendingItemCount: 0 };
      const n = Number(row.n ?? 0);
      if (row.status !== "withdrawn") entry.itemCount += n;
      if (row.status === "pending") entry.pendingItemCount += n;
      counts.set(id, entry);
    }
    return counts;
  }

  async function summaries(rows: Record<string, unknown>[]): Promise<ChangeRequestSummary[]> {
    const counts = await countsFor(rows.map((row) => String(row.id)));
    return rows.map((row) => mapChangeRequestSummary(row, counts.get(String(row.id))));
  }

  return {
    // --- Requests (change_sets rows with is_edit_proposal = 1) ---
    async findDraft(projectId: string, userId: string): Promise<ChangeRequestSummary | null> {
      const rows = await client.query<Record<string, unknown>>(
        `SELECT * FROM change_sets WHERE project_id = ? AND created_by = ? AND is_edit_proposal = 1 AND request_status = 'draft'
         ORDER BY created_at DESC`,
        [projectId, userId]
      );
      return rows.length ? (await summaries([rows[0]]))[0] : null;
    },
    async getRequest(changeSetId: string): Promise<ChangeRequestSummary | null> {
      const row = await client.queryOne<Record<string, unknown>>(
        "SELECT * FROM change_sets WHERE id = ? AND is_edit_proposal = 1",
        [changeSetId]
      );
      return row ? (await summaries([row]))[0] : null;
    },
    async listRequests(filters: { projectId?: string; createdBy?: string; statuses?: ChangeRequestStatus[] } = {}): Promise<ChangeRequestSummary[]> {
      const where = ["is_edit_proposal = 1", "request_status IS NOT NULL"];
      const params: unknown[] = [];
      if (filters.projectId) { where.push("project_id = ?"); params.push(filters.projectId); }
      if (filters.createdBy) { where.push("created_by = ?"); params.push(filters.createdBy); }
      if (filters.statuses?.length) { where.push(`request_status IN (${placeholders(filters.statuses)})`); params.push(...filters.statuses); }
      const rows = await client.query<Record<string, unknown>>(
        `SELECT * FROM change_sets WHERE ${where.join(" AND ")} ORDER BY COALESCE(submitted_at, updated_at) DESC`,
        params
      );
      return summaries(rows);
    },
    async createRequest(input: { projectId: string; name: string; description?: string; createdBy: string }): Promise<ChangeRequestSummary> {
      const id = nanoid();
      const timestamp = now();
      await client.exec(
        `INSERT INTO change_sets (
          id, project_id, baseline_id, diff_run_id, dimension_id, is_edit_proposal,
          name, description, status, request_status, target_environment, created_by, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, NULL, 1, ?, ?, 'draft', 'draft', '', ?, ?, ?)`,
        [id, input.projectId, input.name, input.description ?? "", input.createdBy, timestamp, timestamp]
      );
      const created = await this.getRequest(id);
      if (!created) throw new Error("Failed to create change request.");
      return created;
    },
    async updateRequest(changeSetId: string, input: {
      status?: ChangeRequestStatus;
      name?: string;
      description?: string;
      submittedAt?: string | null;
      decidedBy?: string | null;
      decidedAt?: string | null;
      decisionComment?: string;
    }): Promise<void> {
      const fields: string[] = [];
      const values: unknown[] = [];
      if (input.status !== undefined) {
        fields.push("request_status = ?", "status = ?");
        values.push(input.status, legacyStatusFor(input.status));
      }
      if (input.name !== undefined) { fields.push("name = ?"); values.push(input.name); }
      if (input.description !== undefined) { fields.push("description = ?"); values.push(input.description); }
      if (input.submittedAt !== undefined) { fields.push("submitted_at = ?"); values.push(input.submittedAt); }
      if (input.decidedBy !== undefined) { fields.push("decided_by = ?"); values.push(input.decidedBy); }
      if (input.decidedAt !== undefined) { fields.push("decided_at = ?"); values.push(input.decidedAt); }
      if (input.decisionComment !== undefined) { fields.push("decision_comment = ?"); values.push(input.decisionComment); }
      fields.push("updated_at = ?");
      values.push(now(), changeSetId);
      await client.exec(`UPDATE change_sets SET ${fields.join(", ")} WHERE id = ?`, values);
    },
    async deleteRequest(changeSetId: string): Promise<void> {
      await client.transaction(async (tx) => {
        await tx.exec("DELETE FROM change_request_row_items WHERE item_id IN (SELECT id FROM change_request_items WHERE change_set_id = ?)", [changeSetId]);
        await tx.exec("DELETE FROM change_request_payloads WHERE item_id IN (SELECT id FROM change_request_items WHERE change_set_id = ?)", [changeSetId]);
        await tx.exec("DELETE FROM change_request_rows WHERE change_set_id = ?", [changeSetId]);
        await tx.exec("DELETE FROM change_request_items WHERE change_set_id = ?", [changeSetId]);
        await tx.exec("DELETE FROM change_sets WHERE id = ?", [changeSetId]);
      });
    },

    // --- Items ---
    async createItem(input: {
      changeSetId: string;
      projectId: string;
      dimensionId?: string;
      action: string;
      label: string;
      mode: ChangeRequestItemMode;
      payload?: Record<string, unknown>;
      createdBy: string;
    }): Promise<ChangeRequestItemRecord> {
      const id = nanoid();
      const timestamp = now();
      await client.exec(
        `INSERT INTO change_request_items (
          id, change_set_id, project_id, dimension_id, action, label, mode, status, payload_json,
          created_by, created_at, updated_at, decision_comment
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '')`,
        [id, input.changeSetId, input.projectId, input.dimensionId ?? "", input.action, input.label, input.mode,
          JSON.stringify(input.payload ?? {}), input.createdBy, timestamp, timestamp]
      );
      await client.exec("UPDATE change_sets SET updated_at = ? WHERE id = ?", [timestamp, input.changeSetId]);
      return (await this.getItem(id))!;
    },
    async getItem(itemId: string): Promise<ChangeRequestItemRecord | null> {
      const row = await client.queryOne<Record<string, unknown>>("SELECT * FROM change_request_items WHERE id = ?", [itemId]);
      return row ? mapItem(row) : null;
    },
    async listItems(changeSetId: string): Promise<ChangeRequestItemRecord[]> {
      return (await client.query<Record<string, unknown>>(
        "SELECT * FROM change_request_items WHERE change_set_id = ? ORDER BY created_at, id",
        [changeSetId]
      )).map(mapItem);
    },
    async setItemStatus(itemIds: string[], status: ChangeRequestItemStatus, decision?: { decidedBy: string; comment?: string }): Promise<void> {
      const timestamp = now();
      await inChunks(itemIds, async (batch) => {
        await client.exec(
          `UPDATE change_request_items SET status = ?, decided_by = ?, decided_at = ?, decision_comment = ?, updated_at = ?
           WHERE id IN (${placeholders(batch)})`,
          [status, decision?.decidedBy ?? null, decision ? timestamp : null, decision?.comment ?? "", timestamp, ...batch]
        );
        return [];
      });
    },
    async setItemPayload(itemId: string, payload: Record<string, unknown>): Promise<void> {
      await client.exec("UPDATE change_request_items SET payload_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify(payload), now(), itemId]);
    },
    async deleteItems(itemIds: string[]): Promise<void> {
      await inChunks(itemIds, async (batch) => {
        await client.exec(`DELETE FROM change_request_row_items WHERE item_id IN (${placeholders(batch)})`, batch);
        await client.exec(`DELETE FROM change_request_payloads WHERE item_id IN (${placeholders(batch)})`, batch);
        await client.exec(`DELETE FROM change_request_items WHERE id IN (${placeholders(batch)})`, batch);
        return [];
      });
    },

    // --- Rows (one per touched member/relationship per request) ---
    async listRows(changeSetId: string): Promise<ChangeRequestRowRecord[]> {
      return (await client.query<Record<string, unknown>>(
        "SELECT * FROM change_request_rows WHERE change_set_id = ? ORDER BY created_at, id",
        [changeSetId]
      )).map(mapRow);
    },
    async listRowItemLinks(changeSetId: string): Promise<Array<{ rowId: string; itemId: string }>> {
      return (await client.query<Record<string, unknown>>(
        `SELECT l.row_id, l.item_id FROM change_request_row_items l
         JOIN change_request_rows r ON r.id = l.row_id
         WHERE r.change_set_id = ?`,
        [changeSetId]
      )).map((row) => ({ rowId: String(row.row_id), itemId: String(row.item_id) }));
    },
    /** Pending rows for the given entity ids in any request (used for locking and merging). */
    async listPendingRowsForEntities(entityIds: string[]): Promise<ChangeRequestRowRecord[]> {
      return inChunks(entityIds, async (batch) => (await client.query<Record<string, unknown>>(
        `SELECT * FROM change_request_rows WHERE status = 'pending' AND entity_id IN (${placeholders(batch)})`,
        batch
      )).map(mapRow));
    },
    async listPendingRowsForDimensions(dimensionIds: string[]): Promise<ChangeRequestRowRecord[]> {
      return inChunks(dimensionIds, async (batch) => (await client.query<Record<string, unknown>>(
        `SELECT * FROM change_request_rows WHERE status = 'pending' AND dimension_id IN (${placeholders(batch)})`,
        batch
      )).map(mapRow));
    },
    async listPendingRowsForProject(projectId: string): Promise<ChangeRequestRowRecord[]> {
      return (await client.query<Record<string, unknown>>(
        "SELECT * FROM change_request_rows WHERE status = 'pending' AND project_id = ?",
        [projectId]
      )).map(mapRow);
    },
    async createRow(input: {
      changeSetId: string;
      projectId: string;
      dimensionId: string;
      kind: ChangeRequestRowKind;
      entityId: string;
      operation: ChangeRequestRowOperation;
      label: string;
      before: ChangeRequestRowSnapshot | null;
      createdBy: string;
    }): Promise<string> {
      const id = nanoid();
      const timestamp = now();
      await client.exec(
        `INSERT INTO change_request_rows (
          id, change_set_id, project_id, dimension_id, kind, entity_id, operation, label, before_json,
          status, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [id, input.changeSetId, input.projectId, input.dimensionId, input.kind, input.entityId, input.operation,
          input.label, input.before ? JSON.stringify(input.before) : null, input.createdBy, timestamp, timestamp]
      );
      return id;
    },
    async updateRow(rowId: string, input: { operation?: ChangeRequestRowOperation; label?: string }): Promise<void> {
      const fields: string[] = [];
      const values: unknown[] = [];
      if (input.operation) { fields.push("operation = ?"); values.push(input.operation); }
      if (input.label !== undefined) { fields.push("label = ?"); values.push(input.label); }
      fields.push("updated_at = ?");
      values.push(now(), rowId);
      await client.exec(`UPDATE change_request_rows SET ${fields.join(", ")} WHERE id = ?`, values);
    },
    async setRowStatus(rowIds: string[], status: ChangeRequestItemStatus): Promise<void> {
      const timestamp = now();
      await inChunks(rowIds, async (batch) => {
        await client.exec(
          `UPDATE change_request_rows SET status = ?, updated_at = ? WHERE id IN (${placeholders(batch)})`,
          [status, timestamp, ...batch]
        );
        return [];
      });
    },
    async deleteRows(rowIds: string[]): Promise<void> {
      await inChunks(rowIds, async (batch) => {
        await client.exec(`DELETE FROM change_request_row_items WHERE row_id IN (${placeholders(batch)})`, batch);
        await client.exec(`DELETE FROM change_request_rows WHERE id IN (${placeholders(batch)})`, batch);
        return [];
      });
    },
    async linkRow(rowId: string, itemId: string): Promise<void> {
      const existing = await client.queryOne(
        "SELECT row_id FROM change_request_row_items WHERE row_id = ? AND item_id = ?",
        [rowId, itemId]
      );
      if (existing) return;
      await client.exec("INSERT INTO change_request_row_items (row_id, item_id) VALUES (?, ?)", [rowId, itemId]);
    },

    // --- Deferred payloads ---
    async savePayload(itemId: string, data: string): Promise<string> {
      const id = nanoid();
      await client.exec(
        "INSERT INTO change_request_payloads (id, item_id, data, created_at) VALUES (?, ?, ?, ?)",
        [id, itemId, data, now()]
      );
      return id;
    },
    async getPayload(payloadId: string): Promise<string | null> {
      const row = await client.queryOne<Record<string, unknown>>("SELECT data FROM change_request_payloads WHERE id = ?", [payloadId]);
      return row ? String(row.data) : null;
    }
  };
}

export type ChangeRequestRepository = ReturnType<typeof createChangeRequestRepository>;
