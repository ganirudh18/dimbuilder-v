import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { createDatabase } from "../server/db/database";
import { createRepositories, type Repositories } from "../server/db/repositories";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { AppConfig } from "../shared/appConfigTypes";
import type { AppDatabase } from "../server/db/database";

function envConfig(): AppConfig {
  return {
    ...defaultAppConfig,
    auth: {
      ...defaultAppConfig.auth,
      enabled: true,
      strategy: "local",
      jwt: {
        secret: "test-secret-for-env-tests",
        accessTokenExpiry: "15m",
        refreshTokenExpiry: "7d"
      },
      allowSelfRegistration: false
    }
  };
}

describe("environments & deployments", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void>;
  let db: AppDatabase;
  let repos: Repositories;
  let adminToken = "";
  let viewerToken = "";

  beforeEach(async () => {
    const config = envConfig();
    db = createDatabase(":memory:");
    repos = createRepositories(db);
    const app = createApp(db, config);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    // Register admin (first user)
    await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@test.com", password: "Password123!", displayName: "Admin" })
    });
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@test.com", password: "Password123!" })
    });
    const adminData = await adminLogin.json() as { accessToken: string };
    adminToken = adminData.accessToken;

    // Create viewer user
    await fetch(`${baseUrl}/api/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ email: "viewer@test.com", password: "Password123!", displayName: "Viewer", role: "viewer" })
    });
    const viewerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "viewer@test.com", password: "Password123!" })
    });
    const viewerData = await viewerLogin.json() as { accessToken: string };
    viewerToken = viewerData.accessToken;
  });

  afterEach(async () => {
    await closeServer();
    db.close();
  });

  function adminHeaders() {
    return { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` };
  }

  function viewerHeaders() {
    return { "Content-Type": "application/json", Authorization: `Bearer ${viewerToken}` };
  }

  describe("CRUD", () => {
    it("creates an environment and does not return clientSecret", async () => {
      const res = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Test Env", type: "mock", baseUrl: "http://localhost", clientId: "cid", clientSecret: "secret123" })
      });
      expect(res.status).toBe(201);
      const env = await res.json() as Record<string, unknown>;
      expect(env.name).toBe("Test Env");
      expect(env.type).toBe("mock");
      expect(env.clientId).toBe("cid");
      expect(env).not.toHaveProperty("clientSecret");
    });

    it("lists environments without credentials", async () => {
      await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Env A", type: "mock", baseUrl: "", clientId: "", clientSecret: "s3cr3t" })
      });

      const res = await fetch(`${baseUrl}/api/environments`, { headers: adminHeaders() });
      expect(res.status).toBe(200);
      const envs = await res.json() as Record<string, unknown>[];
      expect(envs.length).toBe(1);
      expect(envs[0]).not.toHaveProperty("clientSecret");
    });

    it("updates an environment", async () => {
      const createRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Original", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const created = await createRes.json() as { id: string };

      const patchRes = await fetch(`${baseUrl}/api/environments/${created.id}`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Updated" })
      });
      expect(patchRes.status).toBe(200);
      const updated = await patchRes.json() as { name: string };
      expect(updated.name).toBe("Updated");
    });

    it("deletes an environment", async () => {
      const createRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "ToDelete", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const created = await createRes.json() as { id: string };

      const delRes = await fetch(`${baseUrl}/api/environments/${created.id}`, {
        method: "DELETE",
        headers: adminHeaders()
      });
      expect(delRes.status).toBe(200);

      const listRes = await fetch(`${baseUrl}/api/environments`, { headers: adminHeaders() });
      const envs = await listRes.json() as unknown[];
      expect(envs.length).toBe(0);
    });
  });

  describe("auth guards", () => {
    it("blocks viewer from creating environments", async () => {
      const res = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: viewerHeaders(),
        body: JSON.stringify({ name: "X", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      expect(res.status).toBe(403);
    });

    it("blocks viewer from listing environments", async () => {
      const res = await fetch(`${baseUrl}/api/environments`, { headers: viewerHeaders() });
      expect(res.status).toBe(403);
    });
  });

  describe("test connection", () => {
    it("tests mock connection successfully", async () => {
      const createRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "MockConn", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const env = await createRes.json() as { id: string };

      const testRes = await fetch(`${baseUrl}/api/environments/${env.id}/test-connection`, {
        method: "POST",
        headers: adminHeaders()
      });
      expect(testRes.status).toBe(200);
      const result = await testRes.json() as { success: boolean; message: string; latencyMs: number };
      expect(result.success).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe("pull", () => {
    it("pulls dimensions from mock environment", async () => {
      const createRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "PullEnv", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const env = await createRes.json() as { id: string };

      const pullRes = await fetch(`${baseUrl}/api/environments/${env.id}/pull`, {
        method: "POST",
        headers: adminHeaders()
      });
      expect(pullRes.status).toBe(200);
      const result = await pullRes.json() as { dimensionsXml: string; dimensionCount: number; preview: { importSummary: { dimensionsImported?: number } } };
      // Mock now returns OneStream's native extract format, which the importer actually parses.
      expect(result.dimensionsXml).toContain("<metadataRoot>");
      expect(result.dimensionCount).toBe(2);
      expect(result.preview.importSummary.dimensionsImported).toBe(2);
    });

    it("lists live dimensions, pulls selected ones as a background job, and commits by job id", async () => {
      const createRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "JobEnv", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const env = await createRes.json() as { id: string };

      const dimsRes = await fetch(`${baseUrl}/api/environments/${env.id}/dimensions`, { headers: adminHeaders() });
      expect(dimsRes.status).toBe(200);
      const dims = await dimsRes.json() as { name: string; dimensionType: string }[];
      expect(dims.map((d) => d.name)).toEqual(expect.arrayContaining(["MockAccounts", "MockEntities"]));

      const startRes = await fetch(`${baseUrl}/api/environments/${env.id}/pull-jobs`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ dimensions: ["MockEntities"] })
      });
      expect(startRes.status).toBe(202);
      let job = await startRes.json() as { id: string; status: string; result: { dimensionCount: number } | null; error: string | null };
      for (let i = 0; i < 50 && (job.status === "queued" || job.status === "running"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        job = await (await fetch(`${baseUrl}/api/environments/jobs/${job.id}`, { headers: adminHeaders() })).json() as typeof job;
      }
      expect(job.error).toBeNull();
      expect(job.status).toBe("succeeded");
      expect(job.result?.dimensionCount).toBe(1);
      expect(JSON.stringify(job)).not.toContain("<metadataRoot>"); // XML stays server-side

      const commitRes = await fetch(`${baseUrl}/api/environments/${env.id}/pull/commit`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ jobId: job.id })
      });
      expect(commitRes.status).toBe(200);
      const committed = await commitRes.json() as { project: { id: string } };
      const projectDims = await repos.dimensions.listByProject(committed.project.id);
      expect(projectDims.map((d) => d.dimensionName)).toEqual(["MockEntities"]);
      const members = await repos.members.listByProject(committed.project.id);
      expect(members.map((m) => m.memberKey).sort()).toEqual(["ENT_EU", "ENT_US", "TotalCompany"]);
    });

    it("diagnoses a mock environment and rejects non-https OneStream URLs", async () => {
      const mockRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "DiagEnv", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const mockEnv = await mockRes.json() as { id: string };
      const diag = await (await fetch(`${baseUrl}/api/environments/${mockEnv.id}/diagnose`, { method: "POST", headers: adminHeaders() })).json() as { success: boolean; steps: unknown[] };
      expect(diag.success).toBe(true);
      expect(diag.steps.length).toBeGreaterThan(0);

      const badRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Bad", type: "onestream", baseUrl: "http://example.com/OneStreamWeb", clientId: "", clientSecret: "" })
      });
      expect(badRes.status).toBe(400);
    });

    it("stores a PAT encrypted and never returns it", async () => {
      const res = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({
          name: "PatEnv",
          type: "onestream",
          baseUrl: "https://tenant.onestreamcloud.com/OneStreamWeb",
          appName: "General_Demo",
          authMode: "pat",
          personalAccessToken: "PAT-VALUE-123",
          clientId: "",
          clientSecret: ""
        })
      });
      expect(res.status).toBe(201);
      const created = await res.json() as Record<string, unknown>;
      expect(JSON.stringify(created)).not.toContain("PAT-VALUE-123");
      expect(created.hasPersonalAccessToken).toBe(true);
      const row = db.prepare("SELECT personal_access_token FROM environments WHERE id = ?").get(String(created.id)) as { personal_access_token: string };
      expect(row.personal_access_token.startsWith("enc:v1:")).toBe(true);
      const full = await repos.environments.getById(String(created.id));
      expect(full?.personalAccessToken).toBe("PAT-VALUE-123");

      // Blank PAT on update keeps the stored token.
      await fetch(`${baseUrl}/api/environments/${String(created.id)}`, {
        method: "PATCH",
        headers: adminHeaders(),
        body: JSON.stringify({ personalAccessToken: "", appName: "General_Demo2" })
      });
      expect((await repos.environments.getById(String(created.id)))?.personalAccessToken).toBe("PAT-VALUE-123");
    });
  });

  describe("deploy jobs", () => {
    it("validates then commits a project to a mock environment", async () => {
      const projectRes = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Deploy Job Project" })
      });
      const project = await projectRes.json() as { id: string };
      const dim = await repos.dimensions.create({
        projectId: project.id, sheetName: "Account", dimensionType: "Account", dimensionName: "Account",
        description: "", accessGroup: "", maintenanceGroup: "", inheritedDimension: "", sortOrder: 0, metadata: {}
      });
      await repos.members.create({ dimensionId: dim.id, memberKey: "Revenue", description: "Revenue", properties: {}, rowOrder: 0, sourceRowNumber: 1, isActive: true });
      const env = await (await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "DeployJobEnv", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      })).json() as { id: string };

      async function runDeploy(mode: "validate" | "commit") {
        const start = await fetch(`${baseUrl}/api/environments/${env.id}/deploy-jobs`, {
          method: "POST",
          headers: adminHeaders(),
          body: JSON.stringify({ projectId: project.id, mode })
        });
        expect(start.status).toBe(202);
        let job = await start.json() as { id: string; status: string; result: { mode: string; deploymentId: string | null; report: { success: boolean } } | null };
        for (let i = 0; i < 50 && (job.status === "queued" || job.status === "running"); i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          job = await (await fetch(`${baseUrl}/api/environments/jobs/${job.id}`, { headers: adminHeaders() })).json() as typeof job;
        }
        return job;
      }

      const validated = await runDeploy("validate");
      expect(validated.status).toBe("succeeded");
      expect(validated.result?.report.success).toBe(true);
      expect(validated.result?.deploymentId).toBeNull();

      const committed = await runDeploy("commit");
      expect(committed.status).toBe("succeeded");
      expect(committed.result?.deploymentId).toBeTruthy();
      const history = await (await fetch(`${baseUrl}/api/environments/deployments?projectId=${project.id}`, { headers: adminHeaders() })).json() as unknown[];
      expect(history.length).toBe(1);
    });
  });

  describe("deploy", () => {
    it("deploys project XML to mock environment and records history", async () => {
      // Create a project with a dimension
      const projectRes = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "Deploy Test Project" })
      });
      const project = await projectRes.json() as { id: string };

      // Import some data via workbook or manual — create dimension directly via repos
      const dim = await repos.dimensions.create({
        projectId: project.id,
        sheetName: "Account",
        dimensionType: "Account",
        dimensionName: "Account",
        description: "",
        accessGroup: "",
        maintenanceGroup: "",
        inheritedDimension: "",
        sortOrder: 0,
        metadata: {}
      });

      await repos.members.create({
        dimensionId: dim.id, memberKey: "Revenue", description: "Revenue", properties: {}, rowOrder: 0, sourceRowNumber: 1, isActive: true
      });

      // Create mock environment
      const envRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "DeployEnv", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const env = await envRes.json() as { id: string };

      // Deploy
      const deployRes = await fetch(`${baseUrl}/api/environments/${env.id}/deploy`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ projectId: project.id, dimensionIds: [dim.id], comment: "Initial deploy" })
      });
      expect(deployRes.status).toBe(201);
      const deployment = await deployRes.json() as { id: string; status: string; dimensionResults: { dimensionType: string; status: string }[]; comment: string };
      expect(deployment.status).toBe("success");
      expect(deployment.comment).toBe("Initial deploy");
      expect(deployment.dimensionResults.length).toBe(1);
      expect(deployment.dimensionResults[0].dimensionType).toBe("Account");
      expect(deployment.dimensionResults[0].status).toBe("success");

      // Verify deployment history
      const historyRes = await fetch(`${baseUrl}/api/environments/deployments?projectId=${project.id}`, {
        headers: adminHeaders()
      });
      expect(historyRes.status).toBe(200);
      const history = await historyRes.json() as unknown[];
      expect(history.length).toBe(1);

      // Verify deployment detail
      const detailRes = await fetch(`${baseUrl}/api/environments/deployments/${deployment.id}`, {
        headers: adminHeaders()
      });
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as { id: string; xmlPayload: string; dimensionResults: unknown[] };
      expect(detail.xmlPayload).toContain("Revenue");
      expect(detail.dimensionResults.length).toBe(1);
    });

    it("returns 404 for non-existent project", async () => {
      const envRes = await fetch(`${baseUrl}/api/environments`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ name: "E", type: "mock", baseUrl: "", clientId: "", clientSecret: "" })
      });
      const env = await envRes.json() as { id: string };

      const deployRes = await fetch(`${baseUrl}/api/environments/${env.id}/deploy`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ projectId: "nonexistent" })
      });
      expect(deployRes.status).toBe(404);
    });
  });
});
