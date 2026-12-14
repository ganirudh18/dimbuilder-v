import { gzipSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSubstitutionPairs,
  chunkPayload,
  decodeResultRows,
  encodeArg
} from "../server/connectors/onestream/dataProviderClient";
import { createHttpClient } from "../server/connectors/onestream/httpClient";
import { buildApiUrl, resolveApiBaseUrl, resolveWebServerUrl } from "../server/connectors/onestream/restSession";
import type { Environment } from "../shared/environmentTypes";

function env(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env1",
    name: "OS Cloud",
    type: "onestream",
    baseUrl: "https://tenant.onestreamcloud.com/OneStreamWeb",
    apiBaseUrl: "",
    authMode: "pat",
    personalAccessToken: "pat-token",
    patExpiresAt: "",
    adapterName: "",
    clientId: "",
    clientSecret: "",
    tenantId: "",
    appName: "General_Demo",
    azureAdScope: "",
    blobContainerSasUrl: "",
    loadSequenceName: "",
    extractSequenceName: "",
    isActive: true,
    createdBy: "test",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: `${Date.now()}-${Math.random()}`,
    ...overrides
  };
}

describe("OneStream REST URLs", () => {
  it("derives the OneStreamApi root from the OneStreamWeb URL", () => {
    expect(resolveApiBaseUrl(env())).toBe("https://tenant.onestreamcloud.com/OneStreamApi");
    expect(resolveApiBaseUrl(env({ apiBaseUrl: "https://api.example.com/OneStreamApi/" }))).toBe("https://api.example.com/OneStreamApi");
    expect(resolveWebServerUrl(env({ baseUrl: "", apiBaseUrl: "https://t.onestreamcloud.com/OneStreamApi" }))).toBe("https://t.onestreamcloud.com/OneStreamWeb");
    expect(buildApiUrl(env(), "Authentication/Logon")).toBe(
      "https://tenant.onestreamcloud.com/OneStreamApi/api/Authentication/Logon?api-version=7.2.0"
    );
  });
});

describe("DimBuilder adapter protocol", () => {
  it("base64url-encodes every substitution value so separators cannot break the pair list", () => {
    const pairs = buildSubstitutionPairs("ExportDimensions", ["Dim, [A]=B\nDim2"]);
    expect(pairs).toBe(
      `DB_Op=[${encodeArg("ExportDimensions")}],DB_Arg1=[${encodeArg("Dim, [A]=B\nDim2")}],DB_Arg2=[],DB_Arg3=[]`
    );
    expect(pairs.match(/,/g)).toHaveLength(3);
  });

  it("reassembles chunked gzip rows in Seq order", () => {
    const xml = "<OneStreamXF><dimensions><dimension name=\"A\"/></dimensions></OneStreamXF>";
    const encoded = gzipSync(Buffer.from(xml)).toString("base64");
    const mid = Math.floor(encoded.length / 2);
    const rows = [
      { Seq: 1, Encoding: "gzip-base64", Data: encoded.slice(mid), Error: "" },
      { Seq: 0, Encoding: "gzip-base64", Data: encoded.slice(0, mid), Error: "" }
    ];
    expect(decodeResultRows(rows, "ExportDimensions")).toBe(xml);
  });

  it("surfaces the Business Rule error", () => {
    expect(() => decodeResultRows([{ Seq: 0, Encoding: "text", Data: "", Error: "Dimension 'X' was not found" }], "ExportDimensions"))
      .toThrow(/Dimension 'X' was not found/);
    expect(() => decodeResultRows([], "Ping")).toThrow(/no data from the DimBuilder adapter/);
  });

  it("chunks uploads as gzip+base64url that round-trips", () => {
    const xml = "<x>" + "member".repeat(50_000) + "</x>";
    const chunks = chunkPayload(xml, 1000);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => /^[A-Za-z0-9_-]*$/.test(c))).toBe(true);
    expect(gunzipSync(Buffer.from(chunks.join(""), "base64url")).toString()).toBe(xml);
  });
});

describe("HTTP client against a fake OneStream", () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeOneStream(handler: (op: string, args: string[]) => { rows?: unknown[]; status?: number }) {
    const calls: { url: string; body: Record<string, unknown>; auth: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url, body, auth: String((init.headers as Record<string, string>).Authorization) });
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
      if (url.includes("Authentication/Logon")) return json({ LogonSessionInfo: { XfBytes: "logon" } });
      if (url.includes("Application/OpenApplication")) return json({ Application: "General_Demo", SessionInfo: { XfBytes: "app" } });
      if (url.includes("DataProvider/GetAdoDataSetForAdapter")) {
        const pairs = Object.fromEntries(String(body.CustomSubstVarsAsCommaSeparatedPairs).split(",").map((p) => {
          const [name, value] = p.split("=[");
          return [name, Buffer.from(value.slice(0, -1), "base64url").toString("utf8")];
        }));
        const result = handler(pairs.DB_Op, [pairs.DB_Arg1, pairs.DB_Arg2, pairs.DB_Arg3]);
        return json({ Result: result.rows ?? [] }, result.status ?? 200);
      }
      return json({}, 404);
    }));
    return calls;
  }

  it("logs on with the PAT, opens the app, and pulls the extract", async () => {
    const xml = `<OneStreamXF><metadataRoot><dimensions><dimension type="Entity" name="E"/></dimensions></metadataRoot></OneStreamXF>`;
    const calls = fakeOneStream((op, args) => {
      expect(op).toBe("ExportDimensions");
      expect(args[0]).toBe("E");
      return { rows: [{ Seq: 0, Encoding: "gzip-base64", Data: gzipSync(Buffer.from(xml)).toString("base64"), Error: "" }] };
    });
    const result = await createHttpClient(env()).pullDimensions(["E"]);
    expect(result.dimensionsXml).toBe(xml);
    expect(result.dimensionCount).toBe(1);
    expect(calls[0].url).toBe("https://tenant.onestreamcloud.com/OneStreamApi/api/Authentication/Logon?api-version=7.2.0");
    expect(calls[0].body).toEqual({ BaseWebServerUrl: "https://tenant.onestreamcloud.com/OneStreamWeb" });
    expect(calls.every((c) => c.auth === "Bearer pat-token")).toBe(true);
    expect(calls[1].body).toMatchObject({ ApplicationName: "General_Demo", SI: { XfBytes: "logon" } });
    expect(calls[2].body).toMatchObject({ AdapterName: "DimBuilder_Api", IsSystemLevel: false, ResultDataTableName: "Result", SI: { XfBytes: "app" } });
  });

  it("uploads chunks then applies, mapping the load report", async () => {
    const received: string[] = [];
    fakeOneStream((op, args) => {
      if (op === "PutChunk") {
        received[Number(args[1])] = args[2];
        return { rows: [{ Seq: 0, Encoding: "text", Data: "{\"ok\":true}", Error: "" }] };
      }
      expect(op).toBe("Apply");
      expect(args[1]).toBe("validate");
      expect(Number(args[2])).toBe(received.length);
      const uploaded = gunzipSync(Buffer.from(received.join(""), "base64url")).toString();
      expect(uploaded).toContain("Revenue");
      const report = {
        success: false,
        mode: "validate",
        errors: [],
        dimensions: [{ dimensionName: "Accounts", dimensionType: "Account", membersNew: 1, membersUpdated: 0, relationshipsNew: 0, relationshipsUpdated: 0, errors: ["Relationship X -> Y: parent does not exist"], warnings: [] }]
      };
      return { rows: [{ Seq: 0, Encoding: "text", Data: JSON.stringify(report), Error: "" }] };
    });
    const result = await createHttpClient(env()).pushXml("<x>Revenue</x>", ["Account"], "validate");
    expect(result.success).toBe(false);
    expect(result.results[0]).toMatchObject({ dimensionName: "Accounts", status: "failed" });
    expect(result.report?.dimensions[0].membersNew).toBe(1);
  });

  it("reports which diagnose step fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" })));
    const diag = await createHttpClient(env()).diagnose();
    expect(diag.success).toBe(false);
    expect(diag.steps.map((s) => [s.step, s.ok])).toEqual([["Configuration", true], ["Credentials", true], ["Logon", false]]);
    expect(diag.steps[2].message).toMatch(/HTTP 401/);
  });
});
