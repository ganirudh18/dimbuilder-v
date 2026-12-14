import { createHash } from "node:crypto";
import type { OneStreamLoadMode, OneStreamLoadReport } from "../../../../shared/environmentTypes";
import type { ExtractStepResult, OneStreamBulkTransport, OneStreamJobDimStatus } from "./types";

/**
 * In-memory stand-in for the DimBuilder_MetadataService Business Rule. It mirrors the rule's bulk
 * behaviour (one dimension per ExtractStep, self-contained OneStreamXF parts of N members,
 * fingerprint lines, member filters, validate/commit with real state changes) so the pipelines can be
 * tested end to end - including at scale with synthetic applications - without OneStream.
 */

export interface MockMember {
  name: string;
  description: string;
}

export interface MockDimension {
  name: string;
  type: string;
  members: Map<string, MockMember>;
  /** child -> parents */
  parents: Map<string, string[]>;
}

export interface MockApplication {
  dimensions: Map<string, MockDimension>;
}

interface MockJob {
  dims: string[];
  statuses: OneStreamJobDimStatus[];
  options: Map<string, string>;
  parts: string[];
  filter: Map<string, Set<string>> | null;
}

export function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function memberXml(dimType: string, member: MockMember): string {
  return `<member name="${escapeXml(member.name)}" description="${escapeXml(member.description)}" />`;
}

export function buildMockApplication(definition: Array<{ name: string; type: string; members: Array<[string, string, string?]> }>): MockApplication {
  const dimensions = new Map<string, MockDimension>();
  for (const dim of definition) {
    const members = new Map<string, MockMember>();
    const parents = new Map<string, string[]>();
    for (const [name, description, parent] of dim.members) {
      members.set(name, { name, description });
      if (parent) parents.set(name, [...(parents.get(name) ?? []), parent]);
    }
    dimensions.set(dim.name, { name: dim.name, type: dim.type, members, parents });
  }
  return { dimensions };
}

/** A flat UD dimension with N members under one root - for scale tests (appName "synthetic:N"). */
export function buildSyntheticApplication(memberCount: number): MockApplication {
  const members: Array<[string, string, string?]> = [["SyntheticRoot", "Synthetic root"]];
  for (let i = 1; i <= memberCount; i++) {
    members.push([`SYN_${String(i).padStart(7, "0")}`, `Synthetic member ${i}`, i % 100 === 1 ? "SyntheticRoot" : `SYN_${String(Math.floor((i - 1) / 100) * 100 + 1).padStart(7, "0")}`]);
  }
  return buildMockApplication([{ name: "SyntheticUD", type: "UD1", members }]);
}

function parseOptions(options: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const pair of options.split(";")) {
    const eq = pair.indexOf("=");
    if (eq > 0) result.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return result;
}

function documentXml(dim: MockDimension, members: MockMember[], relationships: Array<[string, string]>): string {
  return `<?xml version="1.0" encoding="utf-8"?><OneStreamXF version="9.3.0.0"><metadataRoot><dimensions>` +
    `<dimension type="${escapeXml(dim.type)}" name="${escapeXml(dim.name)}" description="" accessGroup="Everyone" maintenanceGroup="Everyone" inheritedDim="">` +
    `<members>${members.map((m) => memberXml(dim.type, m)).join("")}</members>` +
    `<relationships>${relationships.map(([p, c]) => `<relationship parent="${escapeXml(p)}" child="${escapeXml(c)}" aggregationWeight="1" />`).join("")}</relationships>` +
    `</dimension></dimensions></metadataRoot></OneStreamXF>`;
}

export function createMockBulkTransport(app: MockApplication): OneStreamBulkTransport & { calls: { applyBatch: number; getPart: number } } {
  const jobs = new Map<string, MockJob>();
  const filters = new Map<string, string[]>();
  const calls = { applyBatch: 0, getPart: 0 };

  function extractDimension(job: MockJob, dim: MockDimension): { parts: number; members: number } {
    const perPart = Math.max(Number(job.options.get("perPart") ?? 5000), 1);
    const filter = job.filter?.get(dim.name) ?? null;
    const startParts = job.parts.length;
    let memberCount = 0;

    if (job.options.get("mode") === "fingerprint") {
      let lines: string[] = [];
      for (const member of dim.members.values()) {
        const hash = createHash("sha256").update(memberXml(dim.type, member)).digest("base64").slice(0, 22);
        lines.push(JSON.stringify({ d: dim.name, m: member.name, h: hash, desc: member.description, p: dim.parents.get(member.name) ?? [] }));
        memberCount++;
        if (lines.length >= 20000) {
          job.parts.push(lines.join("\n") + "\n");
          lines = [];
        }
      }
      if (lines.length > 0 || job.parts.length === startParts) job.parts.push(lines.length ? lines.join("\n") + "\n" : "");
      return { parts: job.parts.length - startParts, members: memberCount };
    }

    let memberBuf: MockMember[] = [];
    for (const member of dim.members.values()) {
      if (filter && !filter.has(member.name)) continue;
      memberBuf.push(member);
      memberCount++;
      if (memberBuf.length >= perPart) {
        job.parts.push(documentXml(dim, memberBuf, []));
        memberBuf = [];
      }
    }
    let relBuf: Array<[string, string]> = [];
    for (const [child, parents] of dim.parents) {
      if (filter && !filter.has(child)) continue;
      for (const parent of parents) {
        relBuf.push([parent, child]);
        if (relBuf.length >= perPart * 2) {
          job.parts.push(documentXml(dim, memberBuf, relBuf));
          memberBuf = [];
          relBuf = [];
        }
      }
    }
    if (memberBuf.length || relBuf.length || job.parts.length === startParts) job.parts.push(documentXml(dim, memberBuf, relBuf));
    return { parts: job.parts.length - startParts, members: memberCount };
  }

  function apply(xml: string, mode: OneStreamLoadMode): OneStreamLoadReport {
    const report: OneStreamLoadReport = { success: true, mode, dimensions: [], errors: [] };
    const dimPattern = /<dimension\b([^>]*)>([\s\S]*?)<\/dimension>/g;
    const attr = (source: string, name: string) => {
      const match = new RegExp(`\\b${name}="([^"]*)"`).exec(source);
      return match ? match[1].replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") : "";
    };
    for (const [, dimAttrs, body] of xml.matchAll(dimPattern)) {
      const dimName = attr(dimAttrs, "name");
      const result = { dimensionName: dimName, dimensionType: attr(dimAttrs, "type"), membersNew: 0, membersUpdated: 0, relationshipsNew: 0, relationshipsUpdated: 0, relationshipsRemoved: 0, errors: [] as string[], warnings: [] as string[] };
      report.dimensions.push(result);
      const dim = app.dimensions.get(dimName);
      if (!dim) {
        result.errors.push(`Dimension '${dimName}' does not exist in OneStream.`);
        continue;
      }
      const fileMembers = new Set<string>();
      for (const [, memberAttrs] of body.matchAll(/<member\b([^>]*?)\/?>/g)) {
        const name = attr(memberAttrs, "name");
        fileMembers.add(name);
        const description = attr(memberAttrs, "description");
        const existing = dim.members.get(name);
        if (existing) {
          result.membersUpdated++;
          if (mode === "commit" && description) existing.description = description;
        } else {
          result.membersNew++;
          if (mode === "commit") dim.members.set(name, { name, description });
        }
      }
      for (const [, relAttrs] of body.matchAll(/<relationship\b([^>]*?)\/?>/g)) {
        const parent = attr(relAttrs, "parent");
        const child = attr(relAttrs, "child");
        if (parent.toLowerCase() !== "root" && !dim.members.has(parent) && !fileMembers.has(parent)) {
          result.errors.push(`Relationship ${parent} -> ${child}: parent does not exist in OneStream or the file.`);
          continue;
        }
        if (!dim.members.has(child) && !fileMembers.has(child)) {
          result.errors.push(`Relationship ${parent} -> ${child}: child does not exist in OneStream or the file.`);
          continue;
        }
        const existing = dim.parents.get(child) ?? [];
        if (existing.includes(parent)) {
          result.relationshipsUpdated++;
        } else {
          result.relationshipsNew++;
          if (mode === "commit") dim.parents.set(child, [...existing, parent]);
        }
      }
      for (const [, relAttrs] of body.matchAll(/<removeRelationship\b([^>]*?)\/?>/g)) {
        const parent = attr(relAttrs, "parent");
        const child = attr(relAttrs, "child");
        const existing = dim.parents.get(child) ?? [];
        if (!existing.includes(parent)) continue;
        result.relationshipsRemoved = (result.relationshipsRemoved ?? 0) + 1;
        if (mode === "commit") dim.parents.set(child, existing.filter((p) => p !== parent));
      }
    }
    report.success = report.errors.length === 0 && report.dimensions.every((d) => d.errors.length === 0);
    return report;
  }

  return {
    calls,
    async startJob(jobId, dimensionNames, options) {
      const names = dimensionNames.length ? dimensionNames : [...app.dimensions.keys()];
      for (const name of names) {
        if (!app.dimensions.has(name)) throw new Error(`Dimension '${name}' was not found in application.`);
      }
      const opts = parseOptions(options);
      let filter: Map<string, Set<string>> | null = null;
      if (opts.get("filter") === "1") {
        filter = new Map();
        for (const line of filters.get(jobId) ?? []) {
          const [dim, member] = line.split("\t");
          if (!filter.has(dim)) filter.set(dim, new Set());
          filter.get(dim)!.add(member);
        }
      }
      jobs.set(jobId, {
        dims: names,
        statuses: names.map((name) => ({ name, status: "pending", parts: 0, members: 0, error: "" })),
        options: opts,
        parts: [],
        filter
      });
    },
    async extractStep(jobId): Promise<ExtractStepResult> {
      const job = jobs.get(jobId);
      if (!job) throw new Error(`Unknown job ${jobId}`);
      const next = job.statuses.find((s) => s.status === "pending");
      if (!next) return { done: true, remaining: 0 };
      const counts = extractDimension(job, app.dimensions.get(next.name)!);
      Object.assign(next, { status: "done", parts: counts.parts, members: counts.members });
      const remaining = job.statuses.filter((s) => s.status === "pending").length;
      return { done: remaining === 0, dim: next.name, parts: counts.parts, members: counts.members, remaining };
    },
    async jobStatus(jobId) {
      const job = jobs.get(jobId);
      if (!job) throw new Error(`Unknown job ${jobId}`);
      return { totalParts: job.parts.length, dims: job.statuses.map((s) => ({ ...s })) };
    },
    async getPart(jobId, seq) {
      calls.getPart++;
      const part = jobs.get(jobId)?.parts[seq];
      if (part === undefined) throw new Error(`Part ${seq} of job ${jobId} was not found.`);
      return part;
    },
    async cleanup(jobId) {
      jobs.delete(jobId);
      filters.delete(jobId);
    },
    async uploadFilter(jobId, lines) {
      filters.set(jobId, lines);
    },
    async applyBatch(xml, mode) {
      calls.applyBatch++;
      return apply(xml, mode);
    }
  };
}
