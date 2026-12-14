import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db/database";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { AppConfig } from "../shared/appConfigTypes";
import type { ChangeRequestDetail } from "../shared/changeRequestTypes";
import type { DimensionMemberRecord, DimensionRelationshipRecord } from "../shared/types";
import { buildApprovedView, diffSnapshots, linkedGroups } from "../server/approval/changeRequestService";
import { isAllowedMakerWrite, isApprovalAwareWrite } from "../server/approval/approvalMiddleware";

const ADMIN = "GANIRUDH";
const DEVELOPER = "SKAMMILI";

function makerCheckerConfig(): AppConfig {
  return {
    ...defaultAppConfig,
    auth: {
      ...defaultAppConfig.auth,
      enabled: true,
      strategy: "snowflake",
      defaultRole: "author",
      snowflake: { admins: [ADMIN] }
    }
  };
}

describe("maker-checker change requests", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void>;
  let projectId = "";
  let accountId = "";
  const previousDevUser = process.env.DEV_USER;

  beforeEach(async () => {
    delete process.env.DEV_USER;
    const db = createDatabase(":memory:");
    const app = createApp(db, makerCheckerConfig());
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    const project = await call<{ id: string }>(ADMIN, "POST", "/api/projects", { name: "Maker Checker" });
    projectId = project.body.id;
    const dimensions = await call<Array<{ id: string; dimensionType: string }>>(ADMIN, "GET", `/api/projects/${projectId}/dimensions`);
    accountId = dimensions.body.find((dimension) => dimension.dimensionType === "Account")!.id;
  });

  afterEach(async () => {
    await closeServer();
    if (previousDevUser === undefined) delete process.env.DEV_USER;
    else process.env.DEV_USER = previousDevUser;
  });

  async function call<T = any>(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (user) headers["Sf-Context-Current-User"] = user;
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* plain text (XML/CSV) */ }
    return { status: res.status, body: parsed as T };
  }

  async function addMember(user: string, key: string) {
    return call<DimensionMemberRecord & { changeRequest?: { id: string; itemId: string } }>(user, "POST", `/api/projects/${projectId}/dimensions/${accountId}/members`, {
      memberKey: key,
      properties: { Account: key, Description: `${key} description` }
    });
  }

  async function addRelationship(user: string, parentKey: string, childKey: string) {
    return call<DimensionRelationshipRecord & { changeRequest?: { id: string } }>(user, "POST", `/api/projects/${projectId}/dimensions/${accountId}/relationships`, {
      parentKey,
      childKey,
      properties: { Parent: parentKey, Child: childKey }
    });
  }

  async function member(id: string): Promise<DimensionMemberRecord | undefined> {
    const res = await call<{ rows: DimensionMemberRecord[] }>(ADMIN, "GET", `/api/projects/${projectId}/dimensions/${accountId}/members?ids=${id}`);
    return res.body.rows[0];
  }

  async function relationshipsOf(): Promise<DimensionRelationshipRecord[]> {
    const res = await call<{ rows: DimensionRelationshipRecord[] }>(ADMIN, "GET", `/api/projects/${projectId}/dimensions/${accountId}/relationships?limit=1000`);
    return res.body.rows;
  }

  async function draftOf(user: string): Promise<ChangeRequestDetail> {
    const summary = await call<{ draft: { id: string } | null }>(user, "GET", `/api/change-requests/summary?projectId=${projectId}`);
    expect(summary.body.draft).not.toBeNull();
    return (await call<ChangeRequestDetail>(user, "GET", `/api/change-requests/${summary.body.draft!.id}`)).body;
  }

  async function exportXml(options: { preview?: boolean } = {}): Promise<string> {
    const res = await call<string>(ADMIN, "GET", `/api/export/${projectId}/xml?dimensionId=${accountId}${options.preview ? "&preview=true" : ""}`);
    expect(res.status).toBe(200);
    return String(res.body);
  }

  it("identifies users from the Snowflake ingress header and assigns admin vs developer roles", async () => {
    expect((await call(ADMIN, "GET", "/api/auth/me")).body.role).toBe("admin");
    expect((await call(DEVELOPER, "GET", "/api/auth/me")).body.role).toBe("author");
    expect((await call("someone_else", "GET", "/api/auth/me")).body).toMatchObject({ id: "SOMEONE_ELSE", role: "author" });
    expect((await call(null, "GET", "/api/auth/me")).status).toBe(401);
    expect((await call(null, "GET", `/api/projects/${projectId}/dimensions`)).status).toBe(401);
  });

  it("applies admin edits directly but stages developer edits as a pending change request", async () => {
    const parent = await addMember(ADMIN, "Revenue");
    expect(parent.status).toBe(201);
    expect(parent.body.approvalStatus).toBe("approved");
    expect(parent.body.changeRequest).toBeUndefined();

    const staged = await addMember(DEVELOPER, "NewAccount");
    expect(staged.status).toBe(201);
    expect(staged.body.approvalStatus).toBe("pending_create");
    expect(staged.body.changeRequest?.id).toBeTruthy();

    const draft = await draftOf(DEVELOPER);
    expect(draft.request.status).toBe("draft");
    expect(draft.items).toHaveLength(1);
    expect(draft.rows[0]).toMatchObject({ kind: "member", operation: "create", entityId: staged.body.id });

    // Pending rows never leave the app: downloads export the approved view, the preview shows the working copy.
    expect(await exportXml()).not.toContain("NewAccount");
    expect(await exportXml({ preview: true })).toContain("NewAccount");
  });

  it("approval makes a developer's edits live and exportable", async () => {
    const revenue = await addMember(ADMIN, "Revenue");
    await addMember(ADMIN, "Sales");
    await addMember(ADMIN, "Services");
    const rel = await addRelationship(ADMIN, "Revenue", "Sales");
    expect(rel.body.approvalStatus).toBe("approved");

    const edit = await call<DimensionMemberRecord>(DEVELOPER, "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Total revenue (edited)" }
    });
    expect(edit.status).toBe(200);
    expect(edit.body.approvalStatus).toBe("pending_update");

    const move = await call(DEVELOPER, "PATCH", `/api/projects/${projectId}/relationships/${rel.body.id}`, {
      parentKey: "Services",
      childKey: "Sales",
      properties: { Parent: "Services", Child: "Sales" }
    });
    expect(move.status).toBe(200);
    const moved = (await relationshipsOf()).find((r) => r.id === rel.body.id)!;
    expect(moved.approvalStatus).toBe("pending_move");
    expect(moved.originalParentKey).toBe("Revenue");

    const approvedXml = await exportXml();
    expect(approvedXml).not.toContain("Total revenue (edited)");

    const draft = await draftOf(DEVELOPER);
    expect(draft.items).toHaveLength(2);
    expect((await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/approve`, {})).status).toBe(403);
    const submitted = await call<ChangeRequestDetail>(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, { note: "Reorganise revenue" });
    expect(submitted.status).toBe(200);
    expect(submitted.body.request.status).toBe("submitted");

    const inbox = await call<Array<{ id: string }>>(ADMIN, "GET", `/api/change-requests?projectId=${projectId}&status=submitted`);
    expect(inbox.body.map((request) => request.id)).toContain(draft.request.id);
    const notifications = await call<Array<{ subject: string }>>(ADMIN, "GET", "/api/workflows/notifications");
    expect(notifications.body.some((n) => n.subject.includes("Approval needed"))).toBe(true);

    const approved = await call<ChangeRequestDetail>(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, { comment: "Looks good" });
    expect(approved.status).toBe(200);
    expect(approved.body.request.status).toBe("approved");

    expect((await member(revenue.body.id))!.approvalStatus).toBe("approved");
    const live = (await relationshipsOf()).find((r) => r.id === rel.body.id)!;
    expect(live).toMatchObject({ parentKey: "Services", approvalStatus: "approved", originalParentKey: null });
    expect(await exportXml()).toContain("Total revenue (edited)");
  });

  it("declining restores every row to its original state and requires a reason", async () => {
    const revenue = await addMember(ADMIN, "Revenue");
    const sales = await addMember(ADMIN, "Sales");
    const rel = await addRelationship(ADMIN, "Revenue", "Sales");

    await call(DEVELOPER, "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "TotalRevenue",
      properties: { ...revenue.body.properties, Account: "TotalRevenue" }
    });
    const del = await call(DEVELOPER, "DELETE", `/api/projects/${projectId}/members/${sales.body.id}`);
    expect(del.status).toBe(200);
    // Deleted only on approval: the row stays visible, flagged.
    expect((await member(sales.body.id))!.approvalStatus).toBe("pending_delete");
    expect((await relationshipsOf()).find((r) => r.id === rel.body.id)!.approvalStatus).toBe("pending_delete");

    const draft = await draftOf(DEVELOPER);
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});

    expect((await call(ADMIN, "POST", `/api/change-requests/${draft.request.id}/reject`, {})).status).toBe(400);
    const rejected = await call<ChangeRequestDetail>(ADMIN, "POST", `/api/change-requests/${draft.request.id}/reject`, { comment: "Keep the old names" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.request.status).toBe("rejected");
    expect(rejected.body.request.decisionComment).toBe("Keep the old names");

    expect(await member(revenue.body.id)).toMatchObject({ memberKey: "Revenue", approvalStatus: "approved" });
    expect(await member(sales.body.id)).toMatchObject({ memberKey: "Sales", approvalStatus: "approved", isActive: true });
    expect((await relationshipsOf()).find((r) => r.id === rel.body.id)).toMatchObject({ parentKey: "Revenue", childKey: "Sales", approvalStatus: "approved" });

    const developerNotes = await call<Array<{ subject: string; body: string }>>(DEVELOPER, "GET", "/api/workflows/notifications");
    expect(developerNotes.body.some((n) => n.body.includes("Keep the old names"))).toBe(true);
  });

  it("supports deciding change by change", async () => {
    await addMember(DEVELOPER, "First");
    await addMember(DEVELOPER, "Second");
    const draft = await draftOf(DEVELOPER);
    expect(draft.items).toHaveLength(2);
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});

    const [first, second] = draft.items;
    const partial = await call<ChangeRequestDetail>(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, { itemIds: [first.id] });
    expect(partial.body.request.status).toBe("submitted");
    expect(partial.body.items.find((item) => item.id === first.id)!.status).toBe("approved");

    const done = await call<ChangeRequestDetail>(ADMIN, "POST", `/api/change-requests/${draft.request.id}/reject`, { itemIds: [second.id], comment: "Not needed" });
    expect(done.body.request.status).toBe("partially_approved");
    const firstRow = draft.rows.find((row) => row.itemId === first.id)!;
    const secondRow = draft.rows.find((row) => row.itemId === second.id)!;
    expect((await member(firstRow.entityId))!.approvalStatus).toBe("approved");
    expect(await member(secondRow.entityId)).toBeUndefined();
  });

  it("locks rows that are pending in another request", async () => {
    const revenue = await addMember(ADMIN, "Revenue");
    await call(DEVELOPER, "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Developer edit" }
    });

    const adminEdit = await call(ADMIN, "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Admin edit" }
    });
    expect(adminEdit.status).toBe(409);
    expect(adminEdit.body.code).toBe("PENDING_APPROVAL");

    const otherDeveloper = await call("ANOTHER_DEV", "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Other edit" }
    });
    expect(otherDeveloper.status).toBe(409);
    expect((await member(revenue.body.id))!.properties.Description).toBe("Developer edit");
  });

  it("drops changes that cancel out and lets the developer withdraw changes", async () => {
    const created = await addMember(DEVELOPER, "Temp");
    const deleted = await call(DEVELOPER, "DELETE", `/api/projects/${projectId}/members/${created.body.id}`);
    expect(deleted.status).toBe(200);
    const summary = await call<{ draft: { pendingItemCount: number } | null }>(DEVELOPER, "GET", `/api/change-requests/summary?projectId=${projectId}`);
    expect(summary.body.draft?.pendingItemCount ?? 0).toBe(0);
    expect(await member(created.body.id)).toBeUndefined();

    const revenue = await addMember(ADMIN, "Revenue");
    await call(DEVELOPER, "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Will be withdrawn" }
    });
    const draft = await draftOf(DEVELOPER);
    const withdrawn = await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/withdraw`, {});
    expect(withdrawn.status).toBe(200);
    expect(await member(revenue.body.id)).toMatchObject({ approvalStatus: "approved", properties: expect.objectContaining({ Description: "Revenue description" }) });
  });

  it("defers broad actions until approval and blocks admin-only actions for developers", async () => {
    const rename = await call(DEVELOPER, "PATCH", `/api/projects/${projectId}/dimensions/${accountId}`, { dimensionName: "Accounts_Renamed" });
    expect(rename.status).toBe(202);
    expect(rename.body.queuedForApproval).toBe(true);
    const before = await call<Array<{ id: string; dimensionName: string }>>(ADMIN, "GET", `/api/projects/${projectId}/dimensions`);
    expect(before.body.find((d) => d.id === accountId)!.dimensionName).not.toBe("Accounts_Renamed");

    const draft = await draftOf(DEVELOPER);
    expect(draft.items[0]).toMatchObject({ mode: "deferred", status: "pending" });
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});
    expect((await call(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, {})).status).toBe(200);
    const after = await call<Array<{ id: string; dimensionName: string }>>(ADMIN, "GET", `/api/projects/${projectId}/dimensions`);
    expect(after.body.find((d) => d.id === accountId)!.dimensionName).toBe("Accounts_Renamed");

    expect((await call(DEVELOPER, "DELETE", `/api/projects/${projectId}`)).status).toBe(403);
    expect((await call(DEVELOPER, "POST", `/api/projects/${projectId}/versions`, {})).status).toBe(403);
    expect((await call(DEVELOPER, "POST", `/api/projects/${projectId}/waivers`, {})).status).toBe(403);
    // Developers can still start their own new projects and run validation.
    expect((await call(DEVELOPER, "POST", "/api/projects", { name: "Developer sandbox" })).status).toBe(201);
    expect((await call(DEVELOPER, "POST", `/api/validation/${projectId}/run`, {})).status).toBe(200);
  });

  it("keeps the change-request workflow out of the generic workflow engine", async () => {
    await addMember(DEVELOPER, "ViaWorkflow");
    const draft = await draftOf(DEVELOPER);
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});
    const instances = await call<Array<{ id: string; changeSetId: string }>>(ADMIN, "GET", `/api/workflows/instances?projectId=${projectId}`);
    const instance = instances.body.find((i) => i.changeSetId === draft.request.id)!;
    expect(instance).toBeDefined();
    // The existing workflow approve endpoint routes to the change-request decision (rows get applied).
    const approved = await call<{ changeRequest: ChangeRequestDetail }>(ADMIN, "POST", `/api/workflows/instances/${instance.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body.changeRequest.request.status).toBe("approved");
    expect((await member(draft.rows[0].entityId))!.approvalStatus).toBe("approved");
  });

  it("records the real user in the audit log", async () => {
    await addMember(ADMIN, "Audited");
    await addMember(DEVELOPER, "AuditedDev");
    const log = await call<Array<{ userId: string; action: string }>>(ADMIN, "GET", `/api/projects/${projectId}/audit-log`);
    expect(log.body.some((entry) => entry.action === "member.create" && entry.userId === ADMIN)).toBe(true);
    expect(log.body.some((entry) => entry.action === "member.create" && entry.userId === DEVELOPER)).toBe(true);
  });

  it("stores a developer's import into an existing project and replays the file on approval", async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<OneStreamXF version="9.3.0.0">
  <metadataRoot>
    <dimensions>
      <dimension type="Account" name="Accounts" description="Account metadata">
        <members>
          <member name="ImportedRevenue" description="Imported by developer" />
        </members>
        <relationships>
          <relationship parent="Root" child="ImportedRevenue" aggregationWeight="1" />
        </relationships>
      </dimension>
    </dimensions>
  </metadataRoot>
</OneStreamXF>`;
    const form = new FormData();
    form.append("projectId", projectId);
    form.append("file", new Blob([xml], { type: "application/xml" }), "reseed.xml");
    const queued = await fetch(`${baseUrl}/api/import/xml`, { method: "POST", headers: { "Sf-Context-Current-User": DEVELOPER }, body: form });
    expect(queued.status).toBe(202);

    const projectSearch = async () => (await call<{ results: Array<{ memberKey: string }> }>(ADMIN, "GET", `/api/projects/${projectId}/members/search?q=ImportedRevenue`)).body.results;
    expect(await projectSearch()).toHaveLength(0);

    const draft = await draftOf(DEVELOPER);
    expect(draft.items[0]).toMatchObject({ mode: "deferred", action: "import.xml" });
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});
    const approved = await call(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect((await projectSearch()).map((m) => m.memberKey)).toContain("ImportedRevenue");
  });

  it("will not replace a whole project while other pending changes exist in it", async () => {
    const revenue = await addMember(ADMIN, "Revenue");
    // Another developer's in-place edit is pending in the same project.
    await call("ANOTHER_DEV", "PATCH", `/api/projects/${projectId}/members/${revenue.body.id}`, {
      memberKey: "Revenue",
      properties: { ...revenue.body.properties, Description: "Other developer" }
    });
    const snapshot = await call<{ id: string }>(ADMIN, "POST", `/api/projects/${projectId}/snapshots`, { name: "Before" });
    expect(snapshot.status).toBe(201);

    const queued = await call(DEVELOPER, "POST", `/api/projects/${projectId}/snapshots/${snapshot.body.id}/restore`, {});
    expect(queued.status).toBe(202);
    const draft = await draftOf(DEVELOPER);
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});
    const blocked = await call(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("OTHER_PENDING_CHANGES");

    // Admin direct restores are blocked the same way.
    expect((await call(ADMIN, "POST", `/api/projects/${projectId}/snapshots/${snapshot.body.id}/restore`, {})).status).toBe(409);
  });

  it("blocks OneStream commits while submitted requests wait for a decision", async () => {
    const env = await call<{ id: string }>(ADMIN, "POST", "/api/environments", { name: "Mock OneStream", type: "mock" });
    expect(env.status).toBe(201);
    await addMember(DEVELOPER, "Waiting");
    const draft = await draftOf(DEVELOPER);
    await call(DEVELOPER, "POST", `/api/change-requests/${draft.request.id}/submit`, {});

    // Developers can never export to OneStream.
    expect((await call(DEVELOPER, "POST", `/api/environments/${env.body.id}/deploy-jobs`, { projectId, mode: "commit" })).status).toBe(403);
    // workflows.requireApprovalForDeploy: the admin must decide submitted requests before committing.
    const blocked = await call(ADMIN, "POST", `/api/environments/${env.body.id}/deploy-jobs`, { projectId, mode: "commit" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("CHANGE_REQUESTS_PENDING");
    // Validate-only runs are still allowed.
    expect((await call(ADMIN, "POST", `/api/environments/${env.body.id}/deploy-jobs`, { projectId, mode: "validate" })).status).toBe(202);

    await call(ADMIN, "POST", `/api/change-requests/${draft.request.id}/approve`, {});
    expect((await call(ADMIN, "POST", `/api/environments/${env.body.id}/deploy-jobs`, { projectId, mode: "commit" })).status).toBe(202);
  });
});

describe("maker-checker building blocks", () => {
  const baseMember = (id: string, key: string, extra: Partial<DimensionMemberRecord> = {}): DimensionMemberRecord => ({
    id, dimensionId: "d1", memberKey: key, description: "", properties: {}, rowOrder: 1, sourceRowNumber: 0,
    isActive: true, approvalStatus: "approved", createdAt: "t", updatedAt: "t", ...extra
  });
  const baseRel = (id: string, parentKey: string, childKey: string, extra: Partial<DimensionRelationshipRecord> = {}): DimensionRelationshipRecord => ({
    id, dimensionId: "d1", parentKey, childKey, aggregationWeight: 1, percentConsol: null, percentOwnership: null,
    ownershipType: "", properties: {}, rowOrder: 1, sourceRowNumber: 0, approvalStatus: "approved", createdAt: "t", updatedAt: "t", ...extra
  });

  it("buildApprovedView swaps pending rows for their originals and drops pending additions", () => {
    const members = [
      baseMember("m1", "Kept"),
      baseMember("m2", "Renamed", { approvalStatus: "pending_update" }),
      baseMember("m3", "Added", { approvalStatus: "pending_create" })
    ];
    const relationships = [baseRel("r1", "NewParent", "Kept", { approvalStatus: "pending_move" })];
    const view = buildApprovedView(members, relationships, [
      { kind: "member", entityId: "m2", before: baseMember("m2", "Original") },
      { kind: "member", entityId: "m3", before: null },
      { kind: "relationship", entityId: "r1", before: baseRel("r1", "OldParent", "Kept") }
    ]);
    expect(view.members.map((m) => m.memberKey)).toEqual(["Kept", "Original"]);
    expect(view.relationships[0].parentKey).toBe("OldParent");
    expect(view.pendingCount).toBe(3);
  });

  it("diffSnapshots classifies creates, updates, moves and soft deletes", () => {
    const before = {
      members: new Map([["m1", baseMember("m1", "A")], ["m2", baseMember("m2", "B")]]),
      relationships: new Map([["r1", baseRel("r1", "A", "B")]]),
      takenAt: "t"
    };
    const after = {
      members: new Map([["m1", baseMember("m1", "A2")], ["m2", baseMember("m2", "B", { isActive: false })], ["m3", baseMember("m3", "C")]]),
      relationships: new Map([["r1", baseRel("r1", "X", "B")]]),
      takenAt: "t"
    };
    const ops = Object.fromEntries(diffSnapshots(before, after).map((change) => [change.entityId, change.operation]));
    expect(ops).toEqual({ m1: "update", m2: "delete", m3: "create", r1: "move" });
  });

  it("linkedGroups ties together items that touched the same row", () => {
    const groups = linkedGroups(["a", "b", "c"], [
      { rowId: "row1", itemId: "a" },
      { rowId: "row1", itemId: "b" },
      { rowId: "row2", itemId: "c" }
    ]);
    expect([...groups.get("a")!].sort()).toEqual(["a", "b"]);
    expect([...groups.get("c")!]).toEqual(["c"]);
  });

  it("classifies developer write endpoints", () => {
    expect(isApprovalAwareWrite("PATCH", "/projects/p1/members/m1")).toBe(true);
    expect(isApprovalAwareWrite("POST", "/import/xml")).toBe(true);
    expect(isAllowedMakerWrite("POST", "/projects")).toBe(true);
    expect(isAllowedMakerWrite("POST", "/validation/p1/run")).toBe(true);
    expect(isAllowedMakerWrite("DELETE", "/projects/p1")).toBe(false);
    expect(isApprovalAwareWrite("DELETE", "/projects/p1")).toBe(false);
    expect(isAllowedMakerWrite("POST", "/environments/e1/deploy")).toBe(false);
  });
});
