import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type AppDatabase } from "../server/db/database";
import { createRepositories, type Repositories } from "../server/db/repositories";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { Environment, OneStreamBulkExportJobResult, OneStreamBulkPullJobResult, OneStreamJob, OneStreamSyncJobResult } from "../shared/environmentTypes";
import { initOneStreamBulk, startBulkExport, startBulkPull, startSync } from "../server/environments/oneStreamBulk";
import { clearJobs, createJob, findJob, getJob, resumeJob, runJob } from "../server/environments/oneStreamJobs";
import { createMockClient, getMockApplication } from "../server/connectors/onestream/mockClient";
import { createBulkPullHandler } from "../server/connectors/onestream/bulk/bulkImport";
import type { OneStreamBulkTransport } from "../server/connectors/onestream/bulk/types";

process.env.ONESTREAM_ARCHIVE = "false";

async function waitFor(jobId: string, timeoutMs = 60_000): Promise<OneStreamJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = (await findJob(jobId))!;
    if (job.status !== "queued" && job.status !== "running") return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still ${job.status}: ${job.message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("OneStream bulk pipelines (mock OneStream)", () => {
  let db: AppDatabase;
  let repos: Repositories;
  let env: Environment;

  async function createEnv(appName = "MockApp"): Promise<Environment> {
    const safe = await repos.environments.create({ name: `Mock ${appName}`, type: "mock", baseUrl: "", clientId: "", clientSecret: "", appName, createdBy: "test" });
    return (await repos.environments.getById(safe.id))!;
  }

  beforeEach(async () => {
    clearJobs();
    db = createDatabase(":memory:");
    repos = createRepositories(db);
    initOneStreamBulk(repos, defaultAppConfig);
    env = await createEnv();
  });

  afterEach(() => db.close());

  it("imports in small self-contained parts into a new project and removes the staging project", async () => {
    const started = await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: [], projectName: "Bulk Mock", membersPerPart: 2 }, "test");
    const job = await waitFor(started.id);
    expect(job.error).toBeNull();
    expect(job.status).toBe("succeeded");
    const result = job.result as OneStreamBulkPullJobResult;
    expect(result.partCount).toBeGreaterThan(2);
    expect(result.memberCount).toBe(6);
    expect(result.relationshipCount).toBe(4);

    const projects = await repos.projects.list();
    expect(projects.map((p) => p.name)).toEqual(["Bulk Mock"]);
    const dims = await repos.dimensions.listByProject(result.projectId);
    expect(dims.map((d) => d.dimensionName).sort()).toEqual(["MockAccounts", "MockEntities"]);
    const members = await repos.members.listByProject(result.projectId);
    expect(members.map((m) => m.memberKey).sort()).toEqual(["ENT_EU", "ENT_US", "NetIncome", "TotalCompany", "TotalExpense", "TotalRevenue"]);
    const versions = await repos.projectVersions.listByProject(result.projectId);
    expect(versions).toHaveLength(1);
  });

  it("reseeds an existing project atomically and records a new version", async () => {
    const first = (await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: ["MockEntities"], projectName: "P" }, "test")).id)).result as OneStreamBulkPullJobResult;
    const second = await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: [], projectId: first.projectId }, "test")).id);
    expect(second.status).toBe("succeeded");
    expect((second.result as OneStreamBulkPullJobResult).projectId).toBe(first.projectId);
    expect((await repos.dimensions.listByProject(first.projectId)).map((d) => d.dimensionName).sort()).toEqual(["MockAccounts", "MockEntities"]);
    expect((await repos.projects.list())).toHaveLength(1);
    const versions = await repos.projectVersions.listByProject(first.projectId);
    expect(versions.map((v) => v.versionNumber).sort()).toEqual([1, 2]);
  });

  it("handles a 20,000-member application with bounded parts", async () => {
    const synthetic = await createEnv("synthetic:20000");
    const started = Date.now();
    const job = await waitFor((await startBulkPull(repos, defaultAppConfig, synthetic.id, { dimensions: [], projectName: "Synthetic", membersPerPart: 5000 }, "test")).id, 120_000);
    expect(job.error).toBeNull();
    const result = job.result as OneStreamBulkPullJobResult;
    expect(result.memberCount).toBe(20_001);
    expect(result.relationshipCount).toBe(20_000);
    expect(result.partCount).toBeGreaterThanOrEqual(5);
    expect(Date.now() - started).toBeLessThan(120_000);
  }, 180_000);

  it("resumes a failed import from the last committed part without duplicating rows", async () => {
    const realBulk = createMockClient(env).bulk();
    let failOnce = true;
    const flaky: OneStreamBulkTransport = {
      ...realBulk,
      getPart: async (jobId, seq) => {
        if (seq === 2 && failOnce) {
          failOnce = false;
          throw new Error("network blip");
        }
        return realBulk.getPart(jobId, seq);
      }
    };
    const params = { dimensions: [], projectName: "Resumed", membersPerPart: 1 };
    const job = createJob({ kind: "bulk_pull", environmentId: env.id, createdBy: "test", message: "test", params });
    runJob(job.id, createBulkPullHandler(repos, defaultAppConfig, env, flaky, params, "test"));
    const failed = await waitFor(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.resumable).toBe(true);

    await resumeJob(job.id);
    const resumed = await waitFor(job.id);
    expect(resumed.error).toBeNull();
    expect(resumed.status).toBe("succeeded");
    const result = resumed.result as OneStreamBulkPullJobResult;
    const members = await repos.members.listByProject(result.projectId);
    expect(members).toHaveLength(6);
    expect(new Set(members.map((m) => m.memberKey)).size).toBe(6);
  });

  it("exports only changes: validates locally, commits in batches, then finds nothing left", async () => {
    const pulled = (await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: ["MockEntities"], projectName: "Export" }, "test")).id)).result as OneStreamBulkPullJobResult;
    const [dim] = await repos.dimensions.listByProject(pulled.projectId);
    for (let i = 1; i <= 25; i++) {
      await repos.members.create({ dimensionId: dim.id, memberKey: `ENT_NEW_${i}`, description: `New ${i}`, properties: {}, rowOrder: 100 + i, sourceRowNumber: 100 + i, isActive: true });
      await repos.relationships.create({ dimensionId: dim.id, parentKey: "TotalCompany", childKey: `ENT_NEW_${i}`, aggregationWeight: 1, percentConsol: null, percentOwnership: null, ownershipType: "", properties: {}, rowOrder: 100 + i, sourceRowNumber: 100 + i } as never);
    }
    await repos.relationships.create({ dimensionId: dim.id, parentKey: "MissingParent", childKey: "ENT_US", aggregationWeight: 1, percentConsol: null, percentOwnership: null, ownershipType: "", properties: {}, rowOrder: 999, sourceRowNumber: 999 } as never);

    const validate = await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "validate", delta: true }, "test")).id);
    const vr = validate.result as OneStreamBulkExportJobResult;
    expect(vr.report.dimensions[0]).toMatchObject({ membersNew: 25, relationshipsNew: 25 });
    expect(vr.report.dimensions[0].errors.join(" ")).toMatch(/MissingParent/);
    expect(getMockApplication(env).dimensions.get("MockEntities")!.members.has("ENT_NEW_1")).toBe(false);

    const commit = await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "commit", delta: true, batchSize: 10 }, "test")).id);
    expect(commit.error).toBeNull();
    const cr = commit.result as OneStreamBulkExportJobResult;
    expect(cr.batches).toBe(3 + 2); // 25 members in batches of 10, 25 relationships in batches of 20
    expect(cr.deploymentId).toBeTruthy();
    const osDim = getMockApplication(env).dimensions.get("MockEntities")!;
    expect(osDim.members.has("ENT_NEW_25")).toBe(true);
    expect(osDim.parents.get("ENT_NEW_25")).toEqual(["TotalCompany"]);

    const again = await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "validate", delta: true }, "test")).id);
    const ar = again.result as OneStreamBulkExportJobResult;
    expect(ar.report.dimensions[0]).toMatchObject({ membersNew: 0, relationshipsNew: 0 });
  });

  it("three-way sync: previews safe changes, conflicts, deletions and local work, then applies choices", async () => {
    const osDim = getMockApplication(env).dimensions.get("MockAccounts")!;
    osDim.members.set("Obsolete", { name: "Obsolete", description: "Old" });
    osDim.parents.set("Obsolete", ["NetIncome"]);
    const pulled = (await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectName: "Synced" }, "test")).id)).result as OneStreamBulkPullJobResult;
    const [dim] = await repos.dimensions.listByProject(pulled.projectId);

    // Local work in the project (not exported).
    await repos.members.deleteByKeys(dim.id, ["TotalExpense"]);
    await repos.members.create({ dimensionId: dim.id, memberKey: "TotalExpense", description: "Mine", properties: {}, rowOrder: 2, sourceRowNumber: 3, isActive: true });
    await repos.members.create({ dimensionId: dim.id, memberKey: "LocalOnly", description: "Local", properties: {}, rowOrder: 60, sourceRowNumber: 61, isActive: true });
    // Changes made directly in OneStream.
    osDim.members.get("TotalRevenue")!.description = "Revenue (renamed in OneStream)";
    osDim.members.set("OtherIncome", { name: "OtherIncome", description: "Other Income" });
    osDim.parents.set("OtherIncome", ["NetIncome"]);
    osDim.members.get("TotalExpense")!.description = "Theirs";
    osDim.members.delete("Obsolete");
    osDim.parents.delete("Obsolete");

    const preview = await waitFor((await startSync(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectId: pulled.projectId, apply: false }, "test")).id);
    expect(preview.error).toBeNull();
    const pr = (preview.result as OneStreamSyncJobResult).dimensions[0];
    expect((preview.result as OneStreamSyncJobResult).firstSync).toBe(false);
    expect(pr.safe.sort()).toEqual(["OtherIncome", "TotalRevenue"]);
    expect(pr.conflicts.map((c) => c.member)).toEqual(["TotalExpense"]);
    expect(pr.conflicts[0]).toMatchObject({ mine: { description: "Mine" }, theirs: { description: "Theirs" } });
    expect(pr.deletions).toEqual(["Obsolete"]);
    expect(pr.local).toEqual(["LocalOnly"]);
    expect((await repos.members.listByProject(pulled.projectId)).some((m) => m.memberKey === "OtherIncome")).toBe(false);

    const sync = await waitFor((await startSync(repos, defaultAppConfig, env.id, {
      dimensions: ["MockAccounts"], projectId: pulled.projectId, apply: true,
      resolutions: { MockAccounts: { TotalExpense: "theirs" } }, applyDeletions: true
    }, "test")).id);
    expect(sync.error).toBeNull();
    const members = await repos.members.listByProject(pulled.projectId);
    expect(members.map((m) => m.memberKey).sort()).toEqual(["LocalOnly", "NetIncome", "OtherIncome", "TotalExpense", "TotalRevenue"]);
    expect(members.find((m) => m.memberKey === "TotalRevenue")!.description).toBe("Revenue (renamed in OneStream)");
    expect(members.find((m) => m.memberKey === "TotalExpense")!.description).toBe("Theirs");
    const rels = await repos.relationships.listByProject(pulled.projectId);
    expect(rels.some((r) => r.parentKey === "NetIncome" && r.childKey === "OtherIncome")).toBe(true);

    const quiet = (await waitFor((await startSync(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectId: pulled.projectId, apply: false }, "test")).id)).result as OneStreamSyncJobResult;
    expect(quiet.dimensions[0]).toMatchObject({ safeCount: 0, conflictCount: 0, deletionCount: 0, local: ["LocalOnly"] });
  });

  it("keeps local edits on conflicts by default and without a baseline compares against the project", async () => {
    const pulled = (await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectName: "First" }, "test")).id)).result as OneStreamBulkPullJobResult;
    db.exec("DELETE FROM onestream_fingerprints");
    const [dim] = await repos.dimensions.listByProject(pulled.projectId);
    await repos.members.create({ dimensionId: dim.id, memberKey: "LocalOnly", description: "Not exported yet", properties: {}, rowOrder: 50, sourceRowNumber: 50, isActive: true });
    const osDim = getMockApplication(env).dimensions.get("MockAccounts")!;
    osDim.members.get("TotalRevenue")!.description = "Changed in OneStream";
    osDim.members.set("NewInOs", { name: "NewInOs", description: "New" });
    osDim.parents.set("NewInOs", ["NetIncome"]);

    const sync = await waitFor((await startSync(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectId: pulled.projectId, apply: true }, "test")).id);
    expect(sync.error).toBeNull();
    const result = sync.result as OneStreamSyncJobResult;
    expect(result.firstSync).toBe(true);
    expect(result.dimensions[0]).toMatchObject({ safeCount: 2, conflictCount: 0, deletionCount: 0, local: ["LocalOnly"] });
    const members = await repos.members.listByProject(pulled.projectId);
    expect(members.map((m) => m.memberKey).sort()).toEqual(["LocalOnly", "NetIncome", "NewInOs", "TotalExpense", "TotalRevenue"]);
    expect(members.find((m) => m.memberKey === "TotalRevenue")!.description).toBe("Changed in OneStream");
  });
  it("mirror export moves members: adds the new parent link and removes the old one", async () => {
    const pulled = (await waitFor((await startBulkPull(repos, defaultAppConfig, env.id, { dimensions: ["MockAccounts"], projectName: "Mirror" }, "test")).id)).result as OneStreamBulkPullJobResult;
    const [dim] = await repos.dimensions.listByProject(pulled.projectId);
    // Move TotalExpense from NetIncome to TotalRevenue in DimBuilder.
    await repos.relationships.deleteByChildKeys(dim.id, ["TotalExpense"]);
    await repos.relationships.create({ dimensionId: dim.id, parentKey: "TotalRevenue", childKey: "TotalExpense", aggregationWeight: 1, percentConsol: null, percentOwnership: null, ownershipType: "", properties: {}, rowOrder: 9, sourceRowNumber: 9 } as never);
    // A member that exists only in OneStream.
    const osDim = getMockApplication(env).dimensions.get("MockAccounts")!;
    osDim.members.set("OsExtra", { name: "OsExtra", description: "Extra" });
    osDim.parents.set("OsExtra", ["NetIncome"]);

    const validate = (await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "validate", delta: true, mirror: true }, "test")).id)).result as OneStreamBulkExportJobResult;
    expect(validate.report.dimensions[0]).toMatchObject({ relationshipsNew: 1, relationshipsRemoved: 2 });
    expect(osDim.parents.get("TotalExpense")).toEqual(["NetIncome"]);

    const commit = await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "commit", delta: true, mirror: true }, "test")).id);
    expect(commit.error).toBeNull();
    expect(osDim.parents.get("TotalExpense")).toEqual(["TotalRevenue"]);
    expect(osDim.parents.get("OsExtra")).toEqual([]);
    expect(osDim.members.has("OsExtra")).toBe(true);
    expect((commit.result as OneStreamBulkExportJobResult).report.dimensions[0].relationshipsRemoved).toBe(2);

    const addOnly = (await waitFor((await startBulkExport(repos, defaultAppConfig, env.id, { projectId: pulled.projectId, mode: "validate", delta: true, mirror: false }, "test")).id)).result as OneStreamBulkExportJobResult;
    expect(addOnly.report.dimensions[0].relationshipsRemoved ?? 0).toBe(0);
  });

  it("allows only one bulk job per environment and persists jobs", async () => {
    const synthetic = await createEnv("synthetic:5000");
    const first = await startBulkPull(repos, defaultAppConfig, synthetic.id, { dimensions: [], membersPerPart: 500 }, "test");
    await expect(startSync(repos, defaultAppConfig, synthetic.id, { dimensions: ["SyntheticUD"], apply: false }, "test")).rejects.toThrow(/Another OneStream job/);
    await waitFor(first.id, 120_000);
    const row = await repos.oneStreamJobs.get(first.id);
    expect(row?.status).toBe("succeeded");
    expect(getJob(first.id)?.status).toBe("succeeded");
  }, 180_000);
});
