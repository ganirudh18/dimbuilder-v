import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { createDatabase, type AppDatabase } from "../server/db/database";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { AppConfig } from "../shared/appConfigTypes";
import type { DimensionRecord, ProjectVersionRecord } from "../shared/types";
import { computeVersionDiff, selectDimensionDiff, type VersionDiffItem } from "../shared/versionDiff";

function dim(id: string, dimensionName: string, dimensionType = "Account"): DimensionRecord {
  return {
    id, projectId: "p", sheetName: dimensionName, dimensionType: dimensionType as DimensionRecord["dimensionType"], dimensionName,
    description: "", accessGroup: "", maintenanceGroup: "", inheritedDimension: "", sortOrder: 1, metadata: {},
    createdAt: "", updatedAt: ""
  };
}

describe("computeVersionDiff", () => {
  const base = {
    dimensions: [dim("a1", "Accounts"), dim("e1", "Entities", "Entity")],
    members: [
      { dimensionId: "a1", memberKey: "Cash", description: "Cash", memberType: "Asset" },
      { dimensionId: "a1", memberKey: "Old", description: "", memberType: "Asset" },
      { dimensionId: "e1", memberKey: "US", description: "", memberType: "" }
    ],
    relationships: [{ dimensionId: "a1", parentKey: "Root", childKey: "Old" }]
  };
  // Ids are regenerated on reseed, so the compare version uses new dimension ids.
  const target = {
    dimensions: [dim("a2", "Accounts"), dim("e2", "Entities", "Entity")],
    members: [
      { dimensionId: "a2", memberKey: "Cash", description: "Cash and equivalents", memberType: "Asset" },
      { dimensionId: "a2", memberKey: "New", description: "New one", memberType: "Asset" },
      { dimensionId: "e2", memberKey: "US", description: "", memberType: "" }
    ],
    relationships: [{ dimensionId: "a2", parentKey: "Root", childKey: "New" }]
  };

  it("matches dimensions by name across versions and reports member, property and hierarchy changes", () => {
    const items = computeVersionDiff(base, target);
    const summary = items.map((i: VersionDiffItem) => `${i.changeType}:${i.objectKey}`).sort();
    expect(summary).toEqual([
      "Member Added:New",
      "Member Deleted:Old",
      "Property Modified:Cash",
      "Relationship Added:Root ➔ New",
      "Relationship Deleted:Root ➔ Old"
    ]);
    expect(items.every((i) => i.dimensionId === "a2")).toBe(true);
  });

  it("narrows to the selected workspace dimension", () => {
    const items = computeVersionDiff(base, target);
    expect(selectDimensionDiff(items, target.dimensions, dim("live-e", "Entities", "Entity"))).toEqual([]);
    expect(selectDimensionDiff(items, target.dimensions, dim("live-a", "Accounts"))).toHaveLength(5);
    expect(selectDimensionDiff(items, target.dimensions, undefined)).toHaveLength(5);
  });
});

describe("project versions API", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void>;
  let db: AppDatabase;
  let token = "";
  let projectId = "";

  function testConfig(): AppConfig {
    return {
      ...defaultAppConfig,
      auth: {
        ...defaultAppConfig.auth, enabled: true, strategy: "local",
        jwt: { secret: "test-secret-versions", accessTokenExpiry: "15m", refreshTokenExpiry: "7d" },
        allowSelfRegistration: false
      }
    };
  }

  const headers = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${token}` });

  beforeEach(async () => {
    db = createDatabase(":memory:");
    const server = createApp(db, testConfig()).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@test.com", password: "Password123!", displayName: "Admin" })
    });
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@test.com", password: "Password123!" })
    });
    token = ((await login.json()) as { accessToken: string }).accessToken;
    const project = await fetch(`${baseUrl}/api/projects`, { method: "POST", headers: headers(), body: JSON.stringify({ name: "Versions" }) });
    projectId = ((await project.json()) as { id: string }).id;
  });

  afterEach(async () => {
    await closeServer();
    db.close();
  });

  it("lists version metadata without snapshot payloads and compares versions on the server", async () => {
    const created = await fetch(`${baseUrl}/api/projects/${projectId}/versions`, { method: "POST", headers: headers(), body: JSON.stringify({ description: "second" }) });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { version: ProjectVersionRecord };
    expect(createdBody.version.versionNumber).toBe(2);

    const list = await fetch(`${baseUrl}/api/projects/${projectId}/versions`, { headers: headers() });
    const versions = (await list.json()) as ProjectVersionRecord[];
    expect(versions.map((v) => v.versionNumber)).toEqual([2, 1]);
    expect(versions.every((v) => v.snapshot === undefined)).toBe(true);

    const compare = await fetch(`${baseUrl}/api/projects/${projectId}/versions/compare?base=1&target=2`, { headers: headers() });
    expect(compare.status).toBe(200);
    const result = (await compare.json()) as { items: VersionDiffItem[]; base: ProjectVersionRecord; target: ProjectVersionRecord };
    expect(result.base.versionNumber).toBe(1);
    expect(result.target.versionNumber).toBe(2);
    expect(result.items).toEqual([]);

    const restore = await fetch(`${baseUrl}/api/projects/${projectId}/versions/1/restore`, { method: "POST", headers: headers() });
    expect(restore.status).toBe(200);
    expect(((await restore.json()) as { project: { versionNumber: number } }).project.versionNumber).toBe(1);
  });

  it("rejects invalid or unknown compare requests", async () => {
    expect((await fetch(`${baseUrl}/api/projects/${projectId}/versions/compare?base=x&target=2`, { headers: headers() })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/projects/${projectId}/versions/compare?base=1&target=99`, { headers: headers() })).status).toBe(404);
  });
});
