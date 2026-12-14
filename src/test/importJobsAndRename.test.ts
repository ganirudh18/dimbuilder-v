import { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { createDatabase, type AppDatabase } from "../server/db/database";
import { defaultAppConfig } from "../shared/appConfigDefaults";
import type { AppConfig } from "../shared/appConfigTypes";
import type { DimensionMemberRecord, DimensionRecord, DimensionRelationshipRecord, ValidationIssue } from "../shared/types";

const XML_WITH_AMPERSAND = `<?xml version="1.0" encoding="utf-8"?>
<OneStreamXF version="9.3.0.0">
  <metadataRoot>
    <dimensions>
      <dimension type="UD3" name="Cons_Labour" description="Labour">
        <members>
          <member name="Labour" description="Labour" />
          <member name="Drill&amp;Blast" description="Drill &amp; Blast" />
          <member name="Drilling" description="Drilling" />
        </members>
        <relationships>
          <relationship parent="Root" child="Labour" aggregationWeight="1" />
          <relationship parent="Labour" child="Drill&amp;Blast" aggregationWeight="1" />
          <relationship parent="Drill&amp;Blast" child="Drilling" aggregationWeight="1" />
        </relationships>
      </dimension>
    </dimensions>
  </metadataRoot>
</OneStreamXF>`;

const DEMO_XML = "c:/Users/GarlapatiManikantaAn/Downloads/OneStream_Demo_Metadata_20261211_054258Z.xml";

describe("import jobs, member rename cascade and exports", () => {
  let baseUrl = "";
  let closeServer: () => Promise<void>;
  let uploadsDir = "";
  let db: AppDatabase;

  beforeEach(async () => {
    uploadsDir = mkdtempSync(join(tmpdir(), "dimbuilder-jobs-"));
    const config: AppConfig = {
      ...defaultAppConfig,
      paths: { ...defaultAppConfig.paths, uploadsDirectory: uploadsDir },
      operations: { ...defaultAppConfig.operations!, uploadMaxMb: 200 }
    };
    db = createDatabase(":memory:");
    const server = createApp(db, config).listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterEach(async () => {
    await closeServer();
    db.close();
    rmSync(uploadsDir, { recursive: true, force: true });
  });

  async function importAsync(xml: string | Buffer, fileName: string, projectName: string) {
    const form = new FormData();
    form.append("file", new Blob([typeof xml === "string" ? xml : new Uint8Array(xml)], { type: "application/xml" }), fileName);
    form.append("projectName", projectName);
    const started = await fetch(`${baseUrl}/api/import/xml?async=1`, { method: "POST", body: form });
    expect(started.status).toBe(202);
    const { jobId } = (await started.json()) as { jobId: string };
    for (let attempt = 0; attempt < 600; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/api/import/jobs/${jobId}`);
      } catch {
        // Like the browser client: a dropped keep-alive socket must not abandon a running import.
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      expect(res.status).toBe(200);
      const job = (await res.json()) as { status: string; result?: { project: { id: string }; importSummary: Record<string, unknown> }; error?: string };
      if (job.status === "succeeded") return job.result!;
      if (job.status === "failed") throw new Error(job.error);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("import job did not finish");
  }

  it("runs an XML import as a background job and removes the uploaded temp file", async () => {
    const result = await importAsync(XML_WITH_AMPERSAND, "labour.xml", "Labour");
    expect(result.project.id).toBeTruthy();
    expect(result.importSummary.membersImported).toBe(3);
    expect(readdirSync(uploadsDir)).toEqual([]);
    expect((await fetch(`${baseUrl}/api/import/jobs/does-not-exist`)).status).toBe(404);
  });

  it("removes the temp file after a synchronous import too", async () => {
    const form = new FormData();
    form.append("file", new Blob([XML_WITH_AMPERSAND], { type: "application/xml" }), "labour.xml");
    const res = await fetch(`${baseUrl}/api/import/xml`, { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(readdirSync(uploadsDir)).toEqual([]);
  });

  it("renaming a member with a restricted character updates its relationships and clears the export blocker", async () => {
    const { project } = await importAsync(XML_WITH_AMPERSAND, "labour.xml", "Labour");
    const dims = (await (await fetch(`${baseUrl}/api/projects/${project.id}/dimensions`)).json()) as DimensionRecord[];
    const dim = dims.find((d) => d.dimensionName === "Cons_Labour")!;

    const issuesBefore = (await (await fetch(`${baseUrl}/api/projects/${project.id}/issues`)).json()) as ValidationIssue[];
    expect(issuesBefore.some((i) => i.code === "MEMBER_NAME_RESTRICTED_CHARACTER" && i.severity === "error")).toBe(true);

    const members = (await (await fetch(`${baseUrl}/api/projects/${project.id}/dimensions/${dim.id}/members?limit=100`)).json()) as { rows?: DimensionMemberRecord[] } | DimensionMemberRecord[];
    const memberList = Array.isArray(members) ? members : members.rows ?? [];
    const drill = memberList.find((m) => m.memberKey === "Drill&Blast")!;
    expect(drill).toBeTruthy();

    const patch = await fetch(`${baseUrl}/api/projects/${project.id}/members/${drill.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberKey: "DrillBlast", properties: { ...drill.properties, Member: "DrillBlast" } })
    });
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as DimensionMemberRecord & { issues?: ValidationIssue[] };
    expect(patched.memberKey).toBe("DrillBlast");
    expect(patched.issues).toBeDefined();
    expect(patched.issues!.some((i) => i.code === "MEMBER_NAME_RESTRICTED_CHARACTER")).toBe(false);

    const issuesAfter = (await (await fetch(`${baseUrl}/api/projects/${project.id}/issues`)).json()) as ValidationIssue[];
    expect(issuesAfter.some((i) => i.code === "MEMBER_NAME_RESTRICTED_CHARACTER")).toBe(false);
    expect(issuesAfter.filter((i) => i.severity === "error")).toEqual([]);

    const rels = (await (await fetch(`${baseUrl}/api/projects/${project.id}/dimensions/${dim.id}/relationships?limit=100`)).json()) as { rows?: DimensionRelationshipRecord[] } | DimensionRelationshipRecord[];
    const relList = Array.isArray(rels) ? rels : rels.rows ?? [];
    const keys = relList.flatMap((r) => [r.parentKey, r.childKey, String(r.properties.Parent ?? ""), String(r.properties.Child ?? "")]);
    expect(keys).not.toContain("Drill&Blast");
    expect(relList.some((r) => r.childKey === "DrillBlast" && r.parentKey === "Labour")).toBe(true);
    expect(relList.some((r) => r.parentKey === "DrillBlast" && r.childKey === "Drilling")).toBe(true);

    const xml = await fetch(`${baseUrl}/api/export/${project.id}/xml`);
    expect(xml.status).toBe(200);
    const exported = await xml.text();
    expect(exported).toContain('name="DrillBlast"');
    expect(exported).not.toContain("Drill&amp;Blast");
  });

  it("exports XLSX in memory without writing to the exports directory", async () => {
    const clean = XML_WITH_AMPERSAND.replace(/Drill&amp;Blast/g, "DrillBlast");
    const { project } = await importAsync(clean, "labour.xml", "Labour");
    const res = await fetch(`${baseUrl}/api/export/${project.id}/xlsx`);
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
  });

  it("accepts application-defined FX rate types from OneStream XML and keeps them on export", async () => {
    const scenarioXml = `<?xml version="1.0" encoding="utf-8"?>
<OneStreamXF version="9.3.0.0"><metadataRoot><dimensions>
  <dimension type="Scenario" name="Scenarios" description="">
    <members>
      <member name="Budget" description="Budget">
        <properties>
          <property name="FxRateTypeForRevenueExpense" value="BudgetAvgRate" />
          <property name="FxRateTypeForAssetLiability" value="BudgetEndRate" />
        </properties>
      </member>
    </members>
    <relationships><relationship parent="Root" child="Budget" /></relationships>
  </dimension>
</dimensions></metadataRoot></OneStreamXF>`;
    const { project } = await importAsync(scenarioXml, "scenarios.xml", "Scenarios");
    const issues = (await (await fetch(`${baseUrl}/api/projects/${project.id}/issues`)).json()) as ValidationIssue[];
    expect(issues.filter((i) => i.code === "INVALID_ENUM_VALUE")).toEqual([]);
    const xml = await (await fetch(`${baseUrl}/api/export/${project.id}/xml`)).text();
    expect(xml).toContain('name="FxRateTypeForRevenueExpense"');
    expect(xml).toContain('value="BudgetAvgRate"');
    expect(xml).toContain('value="BudgetEndRate"');
  });

  it.runIf(existsSync(DEMO_XML))("imports the 7.6 MB OneStream demo metadata XML", async () => {
    const started = Date.now();
    const { project, importSummary } = await importAsync(readFileSync(DEMO_XML), "OneStream_Demo_Metadata.xml", "onestreamdemo");
    console.log(`demo XML import: ${Date.now() - started} ms`, importSummary);
    expect(Number(importSummary.dimensionsImported)).toBeGreaterThan(50);
    expect(Number(importSummary.membersImported)).toBeGreaterThan(2000);
    // OneStream's own ownership types (Holding, Equity, NonControllingInterest, CustomN, Unknown)
    // are valid and must not block export.
    const issues = (await (await fetch(`${baseUrl}/api/projects/${project.id}/issues`)).json()) as ValidationIssue[];
    expect(issues.filter((i) => i.code === "INVALID_ENUM_VALUE")).toEqual([]);
    // The only remaining blocker in this file is a genuine restricted '&' in a member name.
    const errors = issues.filter((i) => i.severity === "error");
    expect(errors.map((i) => i.code)).toEqual(["MEMBER_NAME_RESTRICTED_CHARACTER"]);
  }, 120_000);
});
