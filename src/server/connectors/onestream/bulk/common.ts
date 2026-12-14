import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { JobContext, JobProgress } from "../../../environments/oneStreamJobs";
import type { MemberFingerprint, OneStreamBulkTransport } from "./types";

/** Members per self-contained part written by the OneStream rule (bounded parse memory per part). */
export const DEFAULT_MEMBERS_PER_PART = 5000;
/** Members per export batch (one PutChunk+Apply round trip each; keeps every OneStream call short). */
export const DEFAULT_EXPORT_BATCH_SIZE = 500;
/** Above this, imports skip the inline version snapshot and archive the source parts instead. */
export const SNAPSHOT_MEMBER_LIMIT = 200_000;
/** Average bytes of OneStream metadata XML per member, measured on General_Demo (3.7 KB). */
export const BYTES_PER_MEMBER_ESTIMATE = 3700;
/** Pulls estimated above this size go through the bulk (paged) pipeline. */
export const BULK_THRESHOLD_BYTES = 20 * 1024 * 1024;

/**
 * Runs (or resumes) a OneStream-side bulk job: StartJob once, then ExtractStep until every
 * dimension is done. Returns the total part count. OneStream keeps its own per-dimension status, so
 * resuming after a DimBuilder restart continues with the remaining dimensions.
 */
export async function runOneStreamExtract(
  bulk: OneStreamBulkTransport,
  ctx: JobContext,
  input: { osJobId: string; dimensions: string[]; options: string; filterLines?: string[] },
  progress: JobProgress,
  phaseWeight = { start: 0, end: 30 }
): Promise<number> {
  const checkpoint = ctx.checkpoint as { osStarted?: boolean };
  if (!checkpoint.osStarted) {
    if (input.filterLines) await bulk.uploadFilter(input.osJobId, input.filterLines);
    await bulk.startJob(input.osJobId, input.dimensions, input.options);
    await ctx.saveCheckpoint({ ...ctx.checkpoint, osStarted: true });
  }
  const total = Math.max(input.dimensions.length, 1);
  for (;;) {
    ctx.throwIfCancelled();
    const status = await bulk.jobStatus(input.osJobId);
    const done = status.dims.filter((d) => d.status === "done").length;
    const failed = status.dims.find((d) => d.status === "error");
    if (failed) throw new Error(`OneStream could not extract dimension '${failed.name}': ${failed.error}`);
    progress(phaseWeight.start + Math.round(((phaseWeight.end - phaseWeight.start) * done) / total), 100,
      `Extracting in OneStream: ${done} of ${status.dims.length} dimension(s), ${status.totalParts} part(s)`);
    if (status.dims.every((d) => d.status === "done")) return status.totalParts;
    const step = await bulk.extractStep(input.osJobId);
    if (step.done && !step.dim) return (await bulk.jobStatus(input.osJobId)).totalParts;
  }
}

/** Where downloaded parts are archived. In SPCS this is the APP_FILES stage volume (/app/data). */
export function archiveRoot(): string | null {
  if (process.env.ONESTREAM_ARCHIVE === "false") return null;
  if (process.env.ONESTREAM_ARCHIVE_DIRECTORY) return process.env.ONESTREAM_ARCHIVE_DIRECTORY;
  const metadataDir = process.env.METADATA_DIRECTORY ?? join(process.cwd(), "data", "metadata");
  return join(dirname(metadataDir), "onestream-archive");
}

/** Best-effort archive of a part (gzip). Never fails the job; returns the job's archive folder. */
export async function archivePart(jobId: string, seq: number, content: string, kind = "part"): Promise<string | null> {
  const root = archiveRoot();
  if (!root) return null;
  const folder = join(root, jobId);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${kind}-${String(seq).padStart(6, "0")}.xml.gz`), gzipSync(Buffer.from(content, "utf8")));
    return folder;
  } catch {
    return null;
  }
}

export function parseFingerprintLines(text: string): MemberFingerprint[] {
  const result: MemberFingerprint[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as Partial<MemberFingerprint>;
    result.push({ d: String(parsed.d ?? ""), m: String(parsed.m ?? ""), h: String(parsed.h ?? ""), desc: String(parsed.desc ?? ""), p: Array.isArray(parsed.p) ? parsed.p.map(String) : [] });
  }
  return result;
}

/** Fetches a fingerprint job's parts and groups them by dimension name. */
export async function fetchFingerprints(
  bulk: OneStreamBulkTransport,
  ctx: JobContext,
  osJobId: string,
  dimensions: string[],
  progress: JobProgress,
  phase = { start: 0, end: 40 }
): Promise<Map<string, Map<string, MemberFingerprint>>> {
  // Fingerprints are cheap to recompute, so they use their own throwaway checkpoint instead of the
  // caller's (whose osStarted flag belongs to a different OneStream job).
  let localCheckpoint: Record<string, unknown> = {};
  const local: JobContext = {
    jobId: ctx.jobId,
    params: ctx.params,
    get checkpoint() {
      return localCheckpoint;
    },
    async saveCheckpoint(checkpoint) {
      localCheckpoint = checkpoint;
    },
    throwIfCancelled: () => ctx.throwIfCancelled()
  };
  const totalParts = await runOneStreamExtract(bulk, local, { osJobId, dimensions, options: "mode=fingerprint" }, progress,
    { start: phase.start, end: Math.round((phase.start + phase.end) / 2) });
  const byDimension = new Map<string, Map<string, MemberFingerprint>>(dimensions.map((d) => [d, new Map()]));
  for (let seq = 0; seq < totalParts; seq++) {
    ctx.throwIfCancelled();
    for (const fp of parseFingerprintLines(await bulk.getPart(osJobId, seq))) {
      if (!byDimension.has(fp.d)) byDimension.set(fp.d, new Map());
      byDimension.get(fp.d)!.set(fp.m, fp);
    }
    progress(Math.round((phase.start + phase.end) / 2) + Math.round(((phase.end - phase.start) / 2) * ((seq + 1) / Math.max(totalParts, 1))), 100,
      `Reading OneStream fingerprints: part ${seq + 1} of ${totalParts}`);
  }
  await bulk.cleanup(osJobId).catch(() => undefined);
  return byDimension;
}

const FINGERPRINT_PART_BYTES = 4 * 1024 * 1024;

/** gzip+base64 encoded JSON lines, split into parts that fit comfortably in one table row. */
export function encodeFingerprints(fingerprints: Iterable<MemberFingerprint>): string[] {
  const encoded = gzipSync(Buffer.from([...fingerprints].map((fp) => JSON.stringify(fp)).join("\n"), "utf8")).toString("base64");
  const parts: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += FINGERPRINT_PART_BYTES) parts.push(encoded.slice(offset, offset + FINGERPRINT_PART_BYTES));
  return parts.length ? parts : [""];
}

export function decodeFingerprints(parts: string[]): Map<string, MemberFingerprint> {
  const joined = parts.join("");
  const result = new Map<string, MemberFingerprint>();
  if (!joined) return result;
  for (const fp of parseFingerprintLines(gunzipSync(Buffer.from(joined, "base64")).toString("utf8"))) result.set(fp.m, fp);
  return result;
}

export function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
