import type { ConnectionTestResult, DiagnoseResult, Environment, OneStreamDimensionInfo, OneStreamLoadMode, PullResult } from "../../../shared/environmentTypes";
import type { OneStreamApiClient, ProgressCallback, PushResult } from "./types";
import { buildMockApplication, buildSyntheticApplication, createMockBulkTransport, type MockApplication } from "./bulk/mockBulk";
import type { OneStreamBulkTransport } from "./bulk/types";

// Bulk state lives per environment so an export followed by a pull sees its own changes.
const mockApplications = new Map<string, { app: MockApplication; transport: OneStreamBulkTransport }>();

function mockBulkFor(env: Environment): OneStreamBulkTransport {
  let entry = mockApplications.get(env.id);
  if (!entry) {
    const synthetic = /^synthetic:(\d+)$/i.exec(env.appName ?? "");
    const app = synthetic
      ? buildSyntheticApplication(Number(synthetic[1]))
      : buildMockApplication([
          { name: "MockAccounts", type: "Account", members: [["NetIncome", "Net Income"], ["TotalRevenue", "Total Revenue", "NetIncome"], ["TotalExpense", "Total Expense", "NetIncome"]] },
          { name: "MockEntities", type: "Entity", members: [["TotalCompany", "Total Company"], ["ENT_US", "US entity", "TotalCompany"], ["ENT_EU", "EU entity", "TotalCompany"]] }
        ]);
    entry = { app, transport: createMockBulkTransport(app) };
    mockApplications.set(env.id, entry);
  }
  return entry.transport;
}

/** Test helper: the in-memory OneStream application behind a mock environment. */
export function getMockApplication(env: Environment): MockApplication {
  mockBulkFor(env);
  return mockApplications.get(env.id)!.app;
}

// Same shape as OneStream's native MetadataExtract.ExtractXml output (and tests/fixtures/onestream/xml).
const SAMPLE_DIMENSIONS: Record<string, { type: string; xml: string; memberCount: number }> = {
  MockAccounts: {
    type: "Account",
    memberCount: 3,
    xml: `      <dimension type="Account" name="MockAccounts" description="Mock account dimension" accessGroup="Everyone" maintenanceGroup="Everyone" inheritedDim="">
        <members>
          <member name="NetIncome" description="Net Income" />
          <member name="TotalRevenue" description="Total Revenue" />
          <member name="TotalExpense" description="Total Expense" />
        </members>
        <relationships>
          <relationship parent="NetIncome" child="TotalRevenue" aggregationWeight="1" />
          <relationship parent="NetIncome" child="TotalExpense" aggregationWeight="-1" />
        </relationships>
      </dimension>`
  },
  MockEntities: {
    type: "Entity",
    memberCount: 3,
    xml: `      <dimension type="Entity" name="MockEntities" description="Mock entity dimension" accessGroup="Everyone" maintenanceGroup="Everyone" inheritedDim="">
        <members>
          <member name="TotalCompany" description="Total Company" />
          <member name="ENT_US" description="US entity" />
          <member name="ENT_EU" description="EU entity" />
        </members>
        <relationships>
          <relationship parent="TotalCompany" child="ENT_US" aggregationWeight="1" />
          <relationship parent="TotalCompany" child="ENT_EU" aggregationWeight="1" />
        </relationships>
      </dimension>`
  }
};

function buildSampleXml(dimensionNames: string[]): string {
  const selected = dimensionNames.length ? dimensionNames.filter((name) => SAMPLE_DIMENSIONS[name]) : Object.keys(SAMPLE_DIMENSIONS);
  return `<?xml version="1.0" encoding="utf-8"?>
<OneStreamXF version="9.3.0.0">
  <metadataRoot>
    <dimensions>
${selected.map((name) => SAMPLE_DIMENSIONS[name].xml).join("\n")}
    </dimensions>
  </metadataRoot>
</OneStreamXF>`;
}

export function createMockClient(env: Environment): OneStreamApiClient {
  return {
    async testConnection(): Promise<ConnectionTestResult> {
      return {
        success: true,
        message: `Mock connection to "${env.name}" successful`,
        latencyMs: 42,
        testedAt: new Date().toISOString()
      };
    },

    async diagnose(): Promise<DiagnoseResult> {
      return {
        success: true,
        steps: ["Configuration", "Credentials", "Logon", "OpenApplication", "DimBuilder adapter"].map((step) => ({
          step,
          ok: true,
          message: "Mock environment",
          latencyMs: 1
        })),
        testedAt: new Date().toISOString()
      };
    },

    async listDimensions(): Promise<OneStreamDimensionInfo[]> {
      if (/^synthetic:/i.test(env.appName ?? "")) {
        return [...getMockApplication(env).dimensions.values()].map((dim) => ({
          name: dim.name,
          dimensionType: dim.type,
          description: "Synthetic dimension",
          memberCount: dim.members.size
        }));
      }
      return Object.entries(SAMPLE_DIMENSIONS).map(([name, dim]) => ({
        name,
        dimensionType: dim.type,
        description: `Mock ${dim.type} dimension`,
        memberCount: dim.memberCount
      }));
    },

    async pullDimensions(dimensionNames: string[] = [], onProgress?: ProgressCallback): Promise<PullResult> {
      onProgress?.(1, 1, "Mock extract");
      const xml = buildSampleXml(dimensionNames);
      return {
        environmentId: env.id,
        dimensionsXml: xml,
        dimensionCount: (xml.match(/<dimension[\s>]/g) ?? []).length,
        pulledAt: new Date().toISOString()
      };
    },

    async pushXml(_xml: string, dimensionTypes: string[], mode: OneStreamLoadMode = "commit"): Promise<PushResult> {
      return {
        success: true,
        results: dimensionTypes.map((dt) => ({
          dimensionType: dt,
          dimensionName: dt,
          status: "success" as const,
          message: `${mode === "validate" ? "Validated" : "Deployed"} ${dt} in mock environment`
        })),
        report: {
          success: true,
          mode,
          errors: [],
          dimensions: dimensionTypes.map((dt) => ({
            dimensionName: dt,
            dimensionType: dt,
            membersNew: 0,
            membersUpdated: 0,
            relationshipsNew: 0,
            relationshipsUpdated: 0,
            errors: [],
            warnings: []
          }))
        }
      };
    },

    bulk(): OneStreamBulkTransport {
      return mockBulkFor(env);
    }
  };
}
