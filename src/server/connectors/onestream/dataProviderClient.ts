import { constants as zlibConstants, gunzipSync, gzipSync } from "node:zlib";
import { DEFAULT_ONESTREAM_ADAPTER_NAME, type Environment } from "../../../shared/environmentTypes";
import { OneStreamRequestError, postOneStreamJson, type OneStreamSession } from "./restSession";

/**
 * Wire protocol between dimbuilder and the DimBuilder_MetadataService Business Rule, carried over
 * the documented REST endpoint DataProvider/GetAdoDataSetForAdapter (synchronous JSON - no Blob,
 * no polling, no outbound calls from OneStream).
 *
 * Request: one Dashboard Data Adapter (default "DimBuilder_Api") whose Method Query passes the
 * substitution variables below to the Business Rule. Every value is base64url(UTF-8) so commas,
 * brackets and quotes in dimension names or payloads can never break the
 * "Name1=[Value1],Name2=[Value2]" pair format:
 *   DB_Op    operation name (ListDimensions | ExportDimensions | PutChunk | Apply | Ping)
 *   DB_Arg1  operation argument 1
 *   DB_Arg2  operation argument 2
 *   DB_Arg3  operation argument 3
 *
 * Response: data table "Result" with columns Seq (int), Encoding ("gzip-base64" | "text"),
 * Data (string), Error (string). The payload is the concatenation of Data in Seq order, so a
 * large XML extract can be split across rows. A non-empty Error on any row fails the call.
 *
 * Keep in sync with onestream-business-rules/DimBuilder_MetadataService.vb.
 */

export const RESULT_TABLE = "Result";
/** Base64url characters per PutChunk call (gzipped XML, so ~10x more XML per chunk). */
export const UPLOAD_CHUNK_SIZE = 120_000;

const ADAPTER_TIMEOUT_MS = 5 * 60_000;

export type MetadataServiceOp =
  | "Ping" | "ListDimensions" | "ExportDimensions" | "PutChunk" | "Apply"
  | "StartJob" | "ExtractStep" | "JobStatus" | "GetPart" | "Cleanup";

export function encodeArg(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function buildSubstitutionPairs(op: MetadataServiceOp, args: string[] = []): string {
  const pairs: Array<[string, string]> = [["DB_Op", op]];
  for (let i = 0; i < 3; i++) {
    pairs.push([`DB_Arg${i + 1}`, encodeArg(args[i] ?? "")]);
  }
  // DB_Op is a fixed identifier; encode it too so the BR can decode every value uniformly.
  return pairs.map(([name, value]) => `${name}=[${name === "DB_Op" ? encodeArg(value) : value}]`).join(",");
}

interface ResultRow {
  Seq?: number | string;
  Encoding?: string;
  Data?: string;
  Error?: string;
}

/** Reassembles the Result table into the payload text, throwing the BR's error if it reported one. */
export function decodeResultRows(rows: ResultRow[], op: string): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new OneStreamRequestError(
      `${op}: OneStream returned no data from the DimBuilder adapter. Check that the Data Adapter exists in the Default workspace ` +
        `with the documented Method Query and that the DimBuilder_MetadataService Business Rule is compiled.`,
      null,
      op
    );
  }
  const error = rows.map((row) => String(row.Error ?? "").trim()).find(Boolean);
  if (error) {
    throw new OneStreamRequestError(`${op}: OneStream Business Rule error - ${error}`, null, op);
  }
  const ordered = [...rows].sort((a, b) => Number(a.Seq ?? 0) - Number(b.Seq ?? 0));
  const encoding = String(ordered[0].Encoding ?? "text").toLowerCase();
  const joined = ordered.map((row) => String(row.Data ?? "")).join("");
  if (encoding === "gzip-base64") {
    // .NET's GZipStream can emit zero bytes for an empty payload (e.g. a dimension with no members).
    if (joined.trim().length === 0) return "";
    const buffer = Buffer.from(joined, "base64");
    try {
      return gunzipSync(buffer).toString("utf8");
    } catch (err) {
      // .NET may also write a header-only stream without the gzip trailer; read what is there.
      try {
        return gunzipSync(buffer, { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8");
      } catch {
        throw new OneStreamRequestError(
          `${op}: could not decompress OneStream response (${joined.length} chars): ${err instanceof Error ? err.message : String(err)}`,
          null,
          op
        );
      }
    }
  }
  return joined;
}

export async function callMetadataService(
  env: Environment,
  session: OneStreamSession,
  op: MetadataServiceOp,
  args: string[] = []
): Promise<string> {
  const json = await postOneStreamJson<Record<string, unknown>>(
    env,
    "DataProvider/GetAdoDataSetForAdapter",
    session.bearerToken,
    {
      IsSystemLevel: false,
      AdapterName: env.adapterName || DEFAULT_ONESTREAM_ADAPTER_NAME,
      ResultDataTableName: RESULT_TABLE,
      CustomSubstVarsAsCommaSeparatedPairs: buildSubstitutionPairs(op, args),
      SI: session.appSi
    },
    `DimBuilder adapter ${op}`,
    ADAPTER_TIMEOUT_MS
  );
  // OneStream answers 200 with a JSON null body when the adapter is missing.
  const rows = (json && typeof json === "object"
    ? (json[RESULT_TABLE] ?? Object.values(json).find(Array.isArray))
    : undefined) as ResultRow[] | undefined;
  return decodeResultRows(rows ?? [], op);
}

export async function callMetadataServiceJson<T>(
  env: Environment,
  session: OneStreamSession,
  op: MetadataServiceOp,
  args: string[] = []
): Promise<T> {
  const text = await callMetadataService(env, session, op, args);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new OneStreamRequestError(`${op}: expected JSON from the Business Rule but got: ${text.slice(0, 200)}`, null, op);
  }
}

/** gzip + base64url the payload and split it into PutChunk-sized pieces. */
export function chunkPayload(payload: string, chunkSize = UPLOAD_CHUNK_SIZE): string[] {
  const encoded = gzipSync(Buffer.from(payload, "utf8")).toString("base64url");
  const chunks: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += chunkSize) {
    chunks.push(encoded.slice(offset, offset + chunkSize));
  }
  return chunks.length ? chunks : [""];
}
