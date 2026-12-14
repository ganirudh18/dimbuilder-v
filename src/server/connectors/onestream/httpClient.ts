import { nanoid } from "nanoid";
import type {
  ConnectionTestResult,
  DeploymentDimensionResult,
  DiagnoseResult,
  DiagnoseStep,
  Environment,
  OneStreamDimensionInfo,
  OneStreamLoadMode,
  OneStreamLoadReport,
  PullResult
} from "../../../shared/environmentTypes";
import type { OneStreamApiClient, ProgressCallback, PushResult } from "./types";
import type { ExtractStepResult, OneStreamBulkTransport, OneStreamJobDimStatus } from "./bulk/types";
import { blobExists, buildBlobUrl, buildTimestampedBlobPath, downloadBlob, uploadBlob } from "./blobTransport";
import { callMetadataService, callMetadataServiceJson, chunkPayload } from "./dataProviderClient";
import {
  clearSession,
  logon,
  openApplication,
  postOneStreamJson,
  resolveApiBaseUrl,
  resolveBearerToken,
  resolveWebServerUrl,
  withSession,
  type OneStreamSession
} from "./restSession";

/**
 * Real HTTP client for the OneStream REST API.
 *
 * Default transport ("adapter"): every operation is a synchronous
 * DataProvider/GetAdoDataSetForAdapter call to the DimBuilder_MetadataService Business Rule
 * (see dataProviderClient.ts). Import returns OneStream's native metadata XML
 * (MetadataExtract.ExtractXml) in the response; export uploads gzipped XML in chunks and asks
 * the rule to validate or apply it. OneStream never needs outbound network access.
 *
 * Legacy transport ("blob"): environments that still have an Azure Blob SAS URL configured
 * keep the original ExecuteSequence + Blob polling flow.
 */

interface ListDimensionsRow {
  name?: string;
  dimType?: string;
  description?: string;
  memberCount?: number | null;
}

function usesBlobTransport(env: Environment): boolean {
  return Boolean(env.blobContainerSasUrl && env.extractSequenceName);
}

function normalizeDimensions(rows: ListDimensionsRow[]): OneStreamDimensionInfo[] {
  return rows
    .filter((row) => row.name)
    .map((row) => ({
      name: String(row.name),
      dimensionType: String(row.dimType ?? ""),
      description: String(row.description ?? ""),
      memberCount: row.memberCount === null || row.memberCount === undefined ? null : Number(row.memberCount)
    }))
    .sort((a, b) => a.dimensionType.localeCompare(b.dimensionType) || a.name.localeCompare(b.name));
}

function countDimensionsInXml(xml: string): number {
  return (xml.match(/<dimension[\s>]/gi) ?? []).length;
}

function toDeploymentResults(report: OneStreamLoadReport, dimensionTypes: string[]): DeploymentDimensionResult[] {
  if (report.dimensions.length === 0) {
    return dimensionTypes.map((dt) => ({
      dimensionType: dt,
      dimensionName: dt,
      status: report.success ? "success" : "failed",
      message: report.errors.join("; ") || (report.success ? "Completed" : "Failed")
    }));
  }
  return report.dimensions.map((dim) => ({
    dimensionType: dim.dimensionType,
    dimensionName: dim.dimensionName,
    status: dim.errors.length ? "failed" : "success",
    message: dim.errors.length
      ? dim.errors.slice(0, 5).join("; ") + (dim.errors.length > 5 ? ` (+${dim.errors.length - 5} more)` : "")
      : `${report.mode === "validate" ? "Validated" : "Loaded"}: ${dim.membersNew} new / ${dim.membersUpdated} updated members, ` +
        `${dim.relationshipsNew} new / ${dim.relationshipsUpdated} updated relationships` +
        (dim.warnings.length ? ` (${dim.warnings.length} warnings)` : "")
  }));
}

function normalizeLoadReport(raw: Partial<OneStreamLoadReport>, mode: OneStreamLoadMode): OneStreamLoadReport {
  return {
    success: Boolean(raw.success),
    mode: raw.mode === "commit" || raw.mode === "validate" ? raw.mode : mode,
    errors: Array.isArray(raw.errors) ? raw.errors.map(String) : [],
    dimensions: Array.isArray(raw.dimensions)
      ? raw.dimensions.map((dim) => ({
          dimensionName: String(dim.dimensionName ?? ""),
          dimensionType: String(dim.dimensionType ?? ""),
          membersNew: Number(dim.membersNew ?? 0),
          membersUpdated: Number(dim.membersUpdated ?? 0),
          relationshipsNew: Number(dim.relationshipsNew ?? 0),
          relationshipsUpdated: Number(dim.relationshipsUpdated ?? 0),
          relationshipsRemoved: Number(dim.relationshipsRemoved ?? 0),
          errors: Array.isArray(dim.errors) ? dim.errors.map(String) : [],
          warnings: Array.isArray(dim.warnings) ? dim.warnings.map(String) : []
        }))
      : []
  };
}

// ---------------------------------------------------------------------------------------------
// Legacy Azure Blob transport (ExecuteSequence + Blob polling)
// ---------------------------------------------------------------------------------------------

async function executeSequence(env: Environment, session: OneStreamSession, sequenceName: string, positionalArgs: string[]): Promise<void> {
  // Extender rules read CustomSubString1..4 positionally (see DimBuilder_MetadataLoad.vb).
  const substitution = positionalArgs.map((value, i) => `CustomSubString${i + 1}=[${value}]`).join(",");
  await postOneStreamJson(
    env,
    "DataManagement/ExecuteSequence",
    session.bearerToken,
    { SI: session.appSi, SequenceName: sequenceName, CustomSubstVarsAsCommaSeparatedPairs: substitution },
    `ExecuteSequence("${sequenceName}")`,
    5 * 60_000
  );
}

async function waitForBlob(containerSasUrl: string, blobPath: string, maxAttempts = 60, delayMs = 2000): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (await blobExists(containerSasUrl, blobPath)) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`Timed out waiting for expected blob at "${blobPath}" - the Data Management Sequence may have failed silently.`);
}

async function pullViaBlob(env: Environment, session: OneStreamSession, dimensionNames: string[]): Promise<string> {
  const destinationPath = buildTimestampedBlobPath("pull", env.id, "xml");
  const destinationUrl = buildBlobUrl(env.blobContainerSasUrl, destinationPath);
  await executeSequence(env, session, env.extractSequenceName, [dimensionNames.join(";"), destinationUrl]);
  await waitForBlob(env.blobContainerSasUrl, destinationPath);
  return downloadBlob(env.blobContainerSasUrl, destinationPath);
}

async function pushViaBlob(env: Environment, session: OneStreamSession, xml: string, dimensionTypes: string[], mode: OneStreamLoadMode): Promise<OneStreamLoadReport> {
  if (!env.loadSequenceName) throw new Error("This environment has no loadSequenceName configured.");
  const sourcePath = buildTimestampedBlobPath("push", env.id, "xml");
  await uploadBlob(env.blobContainerSasUrl, sourcePath, xml);
  const resultPath = buildTimestampedBlobPath("push", env.id, "json");
  await executeSequence(env, session, env.loadSequenceName, [
    dimensionTypes.join(";"),
    mode === "commit" ? "COMMIT" : "DRY_RUN",
    buildBlobUrl(env.blobContainerSasUrl, sourcePath),
    buildBlobUrl(env.blobContainerSasUrl, resultPath)
  ]);
  await waitForBlob(env.blobContainerSasUrl, resultPath);
  const resultText = await downloadBlob(env.blobContainerSasUrl, resultPath);
  try {
    const legacy = JSON.parse(resultText) as { success?: boolean; errors?: string[] };
    return normalizeLoadReport({ success: legacy.success, errors: legacy.errors, dimensions: [] }, mode);
  } catch {
    return normalizeLoadReport({ success: false, errors: ["Could not parse the Business Rule's result JSON."] }, mode);
  }
}

// ---------------------------------------------------------------------------------------------

function assertMetadataXml(xml: string): void {
  const trimmed = xml.trim();
  if (!trimmed) throw new Error("OneStream returned an empty metadata extract.");
  if (/^<error[\s>]/i.test(trimmed)) {
    throw new Error(`OneStream Business Rule reported an error: ${trimmed.replace(/<[^>]+>/g, " ").trim().slice(0, 400)}`);
  }
  if (!/<dimension[\s>]/i.test(trimmed)) {
    throw new Error("The OneStream extract contained no <dimension> elements. Check the selected dimension names.");
  }
}

export function createHttpClient(env: Environment): OneStreamApiClient {
  return {
    async testConnection(): Promise<ConnectionTestResult> {
      const start = Date.now();
      try {
        clearSession(env);
        await withSession(env, async () => undefined);
        return { success: true, message: `Connected and opened application "${env.appName}"`, latencyMs: Date.now() - start, testedAt: new Date().toISOString() };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : "Connection failed", latencyMs: Date.now() - start, testedAt: new Date().toISOString() };
      }
    },

    async diagnose(): Promise<DiagnoseResult> {
      const steps: DiagnoseStep[] = [];
      const record = async <T>(step: string, run: () => Promise<T>, describe: (value: T) => string): Promise<T | undefined> => {
        const start = Date.now();
        try {
          const value = await run();
          steps.push({ step, ok: true, message: describe(value), latencyMs: Date.now() - start });
          return value;
        } catch (err) {
          steps.push({ step, ok: false, message: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - start });
          return undefined;
        }
      };

      const configured = await record("Configuration", async () => {
        const api = resolveApiBaseUrl(env);
        if (!api) throw new Error("OneStream URL is missing.");
        if (!env.appName) throw new Error("OneStream application name is missing.");
        return api;
      }, (api) => `API ${api} - web ${resolveWebServerUrl(env)} - app ${env.appName} - auth ${env.authMode}`);

      const token = configured ? await record("Credentials", () => resolveBearerToken(env), () =>
        env.authMode === "pat"
          ? `Personal access token present${env.patExpiresAt ? ` (expires ${env.patExpiresAt})` : ""}`
          : "Azure AD token acquired") : undefined;

      const logonSi = token ? await record("Logon", () => logon(env, token), () => "OneStream accepted the credentials") : undefined;
      const appSi = token && logonSi ? await record("OpenApplication", () => openApplication(env, token, logonSi), () => `Opened "${env.appName}"`) : undefined;

      if (token && appSi && !usesBlobTransport(env)) {
        await record("DimBuilder adapter", () => callMetadataService(env, { bearerToken: token, appSi }, "Ping"), (text) => text || "Business Rule responded");
      }

      return { success: steps.every((s) => s.ok), steps, testedAt: new Date().toISOString() };
    },

    async listDimensions(): Promise<OneStreamDimensionInfo[]> {
      if (usesBlobTransport(env)) {
        throw new Error("Live dimension listing needs the DimBuilder adapter; this environment uses the legacy Blob transport.");
      }
      return withSession(env, async (session) =>
        normalizeDimensions(await callMetadataServiceJson<ListDimensionsRow[]>(env, session, "ListDimensions")));
    },

    async pullDimensions(dimensionNames: string[] = [], onProgress?: ProgressCallback): Promise<PullResult> {
      onProgress?.(0, 2, "Connecting to OneStream");
      const xml = await withSession(env, async (session) => {
        onProgress?.(1, 2, dimensionNames.length ? `Extracting ${dimensionNames.length} dimension(s)` : "Extracting all dimensions");
        return usesBlobTransport(env)
          ? pullViaBlob(env, session, dimensionNames)
          : callMetadataService(env, session, "ExportDimensions", [dimensionNames.join("\n")]);
      });
      assertMetadataXml(xml);
      onProgress?.(2, 2, "Extract received");
      return {
        environmentId: env.id,
        dimensionsXml: xml,
        dimensionCount: countDimensionsInXml(xml),
        pulledAt: new Date().toISOString()
      };
    },

    async pushXml(xml: string, dimensionTypes: string[], mode: OneStreamLoadMode = "commit", onProgress?: ProgressCallback): Promise<PushResult> {
      const report = await withSession(env, async (session) => {
        if (usesBlobTransport(env)) {
          onProgress?.(0, 1, "Running OneStream load sequence");
          return pushViaBlob(env, session, xml, dimensionTypes, mode);
        }
        const runId = nanoid();
        const chunks = chunkPayload(xml);
        const total = chunks.length + 1;
        for (let i = 0; i < chunks.length; i++) {
          onProgress?.(i, total, `Uploading part ${i + 1} of ${chunks.length}`);
          await callMetadataService(env, session, "PutChunk", [runId, String(i), chunks[i]]);
        }
        onProgress?.(chunks.length, total, mode === "commit" ? "Applying metadata in OneStream" : "Validating in OneStream");
        const raw = await callMetadataServiceJson<Partial<OneStreamLoadReport>>(env, session, "Apply", [runId, mode, String(chunks.length)]);
        return normalizeLoadReport(raw, mode);
      });
      onProgress?.(1, 1, "Done");
      return { success: report.success, results: toDeploymentResults(report, dimensionTypes), report };
    },

    bulk(): OneStreamBulkTransport {
      const call = (op: Parameters<typeof callMetadataService>[2], args: string[] = []) =>
        withSession(env, (session) => callMetadataService(env, session, op, args));
      const callJson = <T>(op: Parameters<typeof callMetadataService>[2], args: string[] = []) =>
        withSession(env, (session) => callMetadataServiceJson<T>(env, session, op, args));
      return {
        async startJob(jobId, dimensionNames, options) {
          await call("StartJob", [jobId, dimensionNames.join("\n"), options]);
        },
        extractStep: (jobId) => callJson<ExtractStepResult>("ExtractStep", [jobId]),
        jobStatus: (jobId) => callJson<{ totalParts: number; dims: OneStreamJobDimStatus[] }>("JobStatus", [jobId]),
        getPart: (jobId, seq) => call("GetPart", [jobId, String(seq)]),
        async cleanup(jobId) {
          await call("Cleanup", [jobId]);
        },
        async uploadFilter(jobId, lines) {
          const chunks = chunkPayload(lines.join("\n"));
          for (let i = 0; i < chunks.length; i++) {
            await call("PutChunk", [`${jobId}_f`, String(i), chunks[i]]);
          }
        },
        async applyBatch(xml, mode) {
          const runId = nanoid();
          const chunks = chunkPayload(xml);
          for (let i = 0; i < chunks.length; i++) {
            await call("PutChunk", [runId, String(i), chunks[i]]);
          }
          return normalizeLoadReport(await callJson<Partial<OneStreamLoadReport>>("Apply", [runId, mode, String(chunks.length)]), mode);
        }
      };
    }
  };
}
