import type { OneStreamLoadMode, OneStreamLoadReport } from "../../../../shared/environmentTypes";

/**
 * Low-level bulk operations against the DimBuilder_MetadataService Business Rule (see its
 * "Bulk jobs" region). Implemented over REST by httpClient.ts and in memory by mockClient.ts, so the
 * import/export/sync pipelines are testable without OneStream.
 */
export interface OneStreamJobDimStatus {
  name: string;
  status: "pending" | "running" | "done" | "error";
  parts: number;
  members: number;
  error: string;
}

export interface ExtractStepResult {
  done: boolean;
  dim?: string;
  parts?: number;
  members?: number;
  remaining: number;
}

export interface OneStreamBulkTransport {
  /** options: "mode=extract|fingerprint;perPart=N;filter=1" */
  startJob(jobId: string, dimensionNames: string[], options: string): Promise<void>;
  extractStep(jobId: string): Promise<ExtractStepResult>;
  jobStatus(jobId: string): Promise<{ totalParts: number; dims: OneStreamJobDimStatus[] }>;
  /** Returns the decoded part (OneStreamXF XML document, or JSON lines in fingerprint mode). */
  getPart(jobId: string, seq: number): Promise<string>;
  cleanup(jobId: string): Promise<void>;
  /** Uploads "dim<TAB>member" lines for a filtered (changes-only) extract. Call before startJob(filter=1). */
  uploadFilter(jobId: string, lines: string[]): Promise<void>;
  /** Uploads one export batch and applies it (existing PutChunk + Apply operations). */
  applyBatch(xml: string, mode: OneStreamLoadMode): Promise<OneStreamLoadReport>;
}

/** One line of fingerprint output: member name, description, hash of its XML, parents. */
export interface MemberFingerprint {
  d: string;
  m: string;
  h: string;
  desc: string;
  p: string[];
}
