import type { Environment, OneStreamBulkExportJobResult, OneStreamLoadDimensionReport, OneStreamLoadMode, OneStreamLoadReport } from "../../../../shared/environmentTypes";
import type { DimensionMemberRecord, DimensionRecord, DimensionRelationshipRecord } from "../../../../shared/types";
import type { Repositories } from "../../../db/repositories";
import type { JobContext, JobProgress } from "../../../environments/oneStreamJobs";
import { DEFAULT_EXPORT_BATCH_SIZE, escapeXmlAttr, fetchFingerprints } from "./common";
import type { MemberFingerprint, OneStreamBulkTransport } from "./types";
import { captureBaseline } from "./bulkSync";
import { toApprovedRows } from "../../../approval/changeRequestService";

/**
 * Bulk export to OneStream.
 *  - Reads the project one dimension at a time (memory bounded by the largest dimension).
 *  - Fetches OneStream's current member fingerprints (names, descriptions, parents) through the
 *    paged fingerprint job, and diffs locally: only new/changed members and missing relationships
 *    are sent when delta = true.
 *  - validate: everything is checked locally against that live OneStream state; nothing is written.
 *  - commit: members are applied in batches (default 500) and then relationships, each batch one
 *    short PutChunk + Apply round trip. Progress is checkpointed after every batch; a resume
 *    recomputes the delta, so already-applied members are naturally skipped.
 */

export interface BulkExportParams {
  projectId: string;
  dimensionIds?: string[];
  mode: OneStreamLoadMode;
  delta: boolean;
  /** Make OneStream's hierarchy match the project: remove links DimBuilder no longer has (default true). */
  mirror?: boolean;
  batchSize?: number;
  comment?: string;
}

interface ExportCheckpoint {
  osStarted?: boolean;
  batchesDone?: number;
  report?: OneStreamLoadReport;
}

interface DimensionPlan {
  dimension: DimensionRecord;
  members: Array<{ key: string; description: string; isNew: boolean }>;
  relationships: Array<{ parent: string; child: string; isNew: boolean }>;
  removals: Array<{ parent: string; child: string }>;
  /** Members that exist only in OneStream (their links are removed in mirror mode; the members are kept). */
  oneStreamOnly: string[];
  errors: string[];
  skippedUnchanged: number;
}

async function loadAll<T>(page: (offset: number, limit: number) => Promise<T[]>, pageSize = 5000): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const batch = await page(offset, pageSize);
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
}

function planDimension(
  dimension: DimensionRecord,
  members: DimensionMemberRecord[],
  relationships: DimensionRelationshipRecord[],
  oneStream: Map<string, MemberFingerprint> | undefined,
  delta: boolean,
  mirror: boolean
): DimensionPlan {
  const os = oneStream ?? new Map<string, MemberFingerprint>();
  const projectKeys = new Set(members.map((m) => m.memberKey));
  const plan: DimensionPlan = { dimension, members: [], relationships: [], removals: [], oneStreamOnly: [], errors: [], skippedUnchanged: 0 };
  if (!oneStream) plan.errors.push(`Dimension '${dimension.dimensionName}' does not exist in OneStream. Create it first (DimBuilder does not create dimensions).`);

  for (const member of members) {
    if (!member.memberKey) continue;
    const existing = os.get(member.memberKey);
    const description = member.description ?? "";
    const unchanged = existing && (!description || existing.desc === description);
    if (delta && unchanged) {
      plan.skippedUnchanged++;
      continue;
    }
    plan.members.push({ key: member.memberKey, description, isNew: !existing });
  }
  for (const rel of relationships) {
    if (!rel.parentKey || !rel.childKey) continue;
    const parentIsRoot = rel.parentKey.toLowerCase() === "root";
    const osParents = os.get(rel.childKey)?.p ?? [];
    const existsInOs = parentIsRoot ? osParents.some((p) => p.toLowerCase() === "root") : osParents.includes(rel.parentKey);
    if (delta && existsInOs) {
      plan.skippedUnchanged++;
      continue;
    }
    if (!parentIsRoot && !os.has(rel.parentKey) && !projectKeys.has(rel.parentKey)) {
      plan.errors.push(`Relationship ${rel.parentKey} -> ${rel.childKey}: parent does not exist in OneStream or the project.`);
      continue;
    }
    plan.relationships.push({ parent: rel.parentKey, child: rel.childKey, isNew: !existsInOs });
  }

  if (mirror && oneStream) {
    // Project parents per member; a member with no parent sits directly under the hierarchy root.
    const isRoot = (key: string) => key.toLowerCase() === "root";
    const projectParents = new Map<string, Set<string>>();
    for (const key of projectKeys) projectParents.set(key, new Set());
    for (const rel of relationships) {
      if (rel.parentKey && rel.childKey) projectParents.get(rel.childKey)?.add(isRoot(rel.parentKey) ? "root" : rel.parentKey);
    }
    for (const parents of projectParents.values()) if (parents.size === 0) parents.add("root");

    // Top-level in DimBuilder but under a parent in OneStream: link it to the root before the old link goes.
    for (const [key, parents] of projectParents) {
      const fp = os.get(key);
      if (!fp || !parents.has("root") || fp.p.some(isRoot)) continue;
      if (fp.p.length === 0) continue; // already an orphan/top-level in OneStream
      if (!plan.relationships.some((r) => r.child === key && isRoot(r.parent))) plan.relationships.push({ parent: "root", child: key, isNew: true });
    }

    for (const fp of os.values()) {
      const mine = projectParents.get(fp.m);
      if (!mine) plan.oneStreamOnly.push(fp.m);
      for (const parent of fp.p) {
        const normalized = isRoot(parent) ? "root" : parent;
        if (!mine || !mine.has(normalized)) plan.removals.push({ parent, child: fp.m });
      }
    }
  }
  return plan;
}

function batchXml(
  dimension: DimensionRecord,
  members: DimensionPlan["members"],
  relationships: DimensionPlan["relationships"],
  removals: DimensionPlan["removals"] = []
): string {
  return `<?xml version="1.0" encoding="utf-8"?><OneStreamXF version="9.3.0.0"><metadataRoot><dimensions>` +
    `<dimension type="${escapeXmlAttr(dimension.dimensionType)}" name="${escapeXmlAttr(dimension.dimensionName)}">` +
    `<members>${members.map((m) => `<member name="${escapeXmlAttr(m.key)}" description="${escapeXmlAttr(m.description)}" />`).join("")}</members>` +
    `<relationships>${relationships.map((r) => `<relationship parent="${escapeXmlAttr(r.parent)}" child="${escapeXmlAttr(r.child)}" />`).join("")}</relationships>` +
    removals.map((r) => `<removeRelationship parent="${escapeXmlAttr(r.parent)}" child="${escapeXmlAttr(r.child)}" />`).join("") +
    `</dimension></dimensions></metadataRoot></OneStreamXF>`;
}

function emptyDimReport(dimension: DimensionRecord): OneStreamLoadDimensionReport {
  return { dimensionName: dimension.dimensionName, dimensionType: dimension.dimensionType, membersNew: 0, membersUpdated: 0, relationshipsNew: 0, relationshipsUpdated: 0, errors: [], warnings: [] };
}

function mergeInto(target: OneStreamLoadReport, batch: OneStreamLoadReport): void {
  target.errors.push(...batch.errors);
  for (const dim of batch.dimensions) {
    let existing = target.dimensions.find((d) => d.dimensionName === dim.dimensionName);
    if (!existing) {
      existing = { ...dim, errors: [], warnings: [] };
      existing.membersNew = existing.membersUpdated = existing.relationshipsNew = existing.relationshipsUpdated = 0;
      target.dimensions.push(existing);
    }
    existing.membersNew += dim.membersNew;
    existing.membersUpdated += dim.membersUpdated;
    existing.relationshipsNew += dim.relationshipsNew;
    existing.relationshipsUpdated += dim.relationshipsUpdated;
    existing.relationshipsRemoved = (existing.relationshipsRemoved ?? 0) + (dim.relationshipsRemoved ?? 0);
    for (const error of dim.errors) if (existing.errors.length < 500) existing.errors.push(error);
    for (const warning of dim.warnings) if (!existing.warnings.includes(warning) && existing.warnings.length < 50) existing.warnings.push(warning);
  }
  target.success = target.errors.length === 0 && target.dimensions.every((d) => d.errors.length === 0);
}

export function createBulkExportHandler(
  repos: Repositories,
  env: Environment,
  bulk: OneStreamBulkTransport,
  params: BulkExportParams,
  initiatedBy: string
) {
  return async (progress: JobProgress, ctx: JobContext): Promise<OneStreamBulkExportJobResult> => {
    const batchSize = Math.max(params.batchSize ?? DEFAULT_EXPORT_BATCH_SIZE, 10);
    const allDimensions = await repos.dimensions.listByProject(params.projectId);
    const dimensions = params.dimensionIds?.length ? allDimensions.filter((d) => params.dimensionIds!.includes(d.id)) : allDimensions;
    if (dimensions.length === 0) throw new Error("No dimensions to export");

    // 1. Live OneStream state for the target dimensions. (Fresh OneStream job id per attempt.)
    const fingerprintJobId = `${ctx.jobId}_fp${(ctx.checkpoint as ExportCheckpoint).batchesDone ?? 0}`;
    const fingerprints = await fetchFingerprintsSafe(bulk, ctx, fingerprintJobId, dimensions.map((d) => d.dimensionName), progress);

    // 2. Plan per dimension.
    const plans: DimensionPlan[] = [];
    for (const [index, dimension] of dimensions.entries()) {
      ctx.throwIfCancelled();
      const liveMembers = await loadAll((offset, limit) => repos.members.listByDimension(dimension.id, { offset, limit }));
      const liveRelationships = await loadAll((offset, limit) => repos.relationships.listByDimension(dimension.id, { offset, limit }));
      // Pending developer changes never reach OneStream: export the approved version of each row.
      const { members, relationships } = await toApprovedRows(repos, { dimensionIds: [dimension.id] }, liveMembers, liveRelationships);
      plans.push(planDimension(dimension, members, relationships, fingerprints.get(dimension.dimensionName), params.delta, params.mirror !== false));
      progress(40 + Math.round((10 * (index + 1)) / dimensions.length), 100, `Compared ${index + 1} of ${dimensions.length} dimension(s) with OneStream`);
    }
    const skippedUnchanged = plans.reduce((sum, p) => sum + p.skippedUnchanged, 0);

    // 3. Validate = local check against live OneStream state.
    if (params.mode === "validate") {
      const report: OneStreamLoadReport = { success: true, mode: "validate", dimensions: [], errors: [] };
      for (const plan of plans) {
        const dim = emptyDimReport(plan.dimension);
        dim.membersNew = plan.members.filter((m) => m.isNew).length;
        dim.membersUpdated = plan.members.length - dim.membersNew;
        dim.relationshipsNew = plan.relationships.filter((r) => r.isNew).length;
        dim.relationshipsUpdated = plan.relationships.length - dim.relationshipsNew;
        dim.relationshipsRemoved = plan.removals.length;
        dim.errors = plan.errors.slice(0, 500);
        if (plan.errors.length > 500) dim.errors.push(`... and ${plan.errors.length - 500} more`);
        if (plan.removals.length) {
          dim.warnings.push(`Mirror: ${plan.removals.length} OneStream link(s) not in DimBuilder will be removed: ${plan.removals.slice(0, 10).map((r) => `${r.parent} -> ${r.child}`).join(", ")}${plan.removals.length > 10 ? ", ..." : ""}`);
        }
        if (plan.oneStreamOnly.length) {
          dim.warnings.push(`${plan.oneStreamOnly.length} member(s) exist only in OneStream and will become orphans (not deleted): ${plan.oneStreamOnly.slice(0, 10).join(", ")}${plan.oneStreamOnly.length > 10 ? ", ..." : ""}`);
        }
        report.dimensions.push(dim);
      }
      report.success = report.dimensions.every((d) => d.errors.length === 0);
      progress(100, 100, "Validation complete");
      return { mode: "validate", delta: params.delta, batches: 0, report, deploymentId: null, skippedUnchanged };
    }

    // 4. Commit in batches: all member batches first, then relationships (so parents exist).
    const blocking = plans.filter((p) => p.errors.some((e) => e.includes("does not exist in OneStream. Create it first")));
    if (blocking.length) throw new Error(blocking.map((p) => p.errors[0]).join(" | "));

    const batches: Array<{ plan: DimensionPlan; members: DimensionPlan["members"]; relationships: DimensionPlan["relationships"]; removals?: DimensionPlan["removals"] }> = [];
    for (const plan of plans) {
      for (let i = 0; i < plan.members.length; i += batchSize) batches.push({ plan, members: plan.members.slice(i, i + batchSize), relationships: [] });
    }
    for (const plan of plans) {
      for (let i = 0; i < plan.relationships.length; i += batchSize * 2) batches.push({ plan, members: [], relationships: plan.relationships.slice(i, i + batchSize * 2) });
    }
    // Removals last: every moved member already has its new parent.
    for (const plan of plans) {
      for (let i = 0; i < plan.removals.length; i += batchSize * 2) batches.push({ plan, members: [], relationships: [], removals: plan.removals.slice(i, i + batchSize * 2) });
    }

    const cp = ctx.checkpoint as ExportCheckpoint;
    const report: OneStreamLoadReport = cp.report ?? { success: true, mode: "commit", dimensions: [], errors: [] };
    for (const plan of plans) {
      if (!report.dimensions.some((d) => d.dimensionName === plan.dimension.dimensionName)) {
        const dim = emptyDimReport(plan.dimension);
        dim.errors.push(...plan.errors.slice(0, 200));
        report.dimensions.push(dim);
      }
    }

    // A resume recomputes the delta, so the remaining batches are exactly what is still missing.
    for (let i = 0; i < batches.length; i++) {
      ctx.throwIfCancelled();
      const batch = batches[i];
      mergeInto(report, await bulk.applyBatch(batchXml(batch.plan.dimension, batch.members, batch.relationships, batch.removals), "commit"));
      await ctx.saveCheckpoint({ ...ctx.checkpoint, batchesDone: (cp.batchesDone ?? 0) + i + 1, report });
      progress(50 + Math.round((48 * (i + 1)) / Math.max(batches.length, 1)), 100,
        `Applied batch ${i + 1} of ${batches.length} (${batch.members.length ? `${batch.members.length} members` : batch.removals?.length ? `removed ${batch.removals.length} old links` : `${batch.relationships.length} relationships`} in ${batch.plan.dimension.dimensionName})`);
    }
    report.success = report.errors.length === 0 && report.dimensions.every((d) => d.errors.length === 0);
    // OneStream now matches what was exported: record it as the sync baseline.
    await captureBaseline(repos, env, bulk, ctx, dimensions.map((d) => d.dimensionName), progress);

    const deployment = await repos.deployments.create({
      environmentId: env.id,
      projectId: params.projectId,
      status: report.success ? "success" : "failed",
      xmlPayload: `Bulk ${params.delta ? "delta" : "full"} export: ${batches.length} batch(es); ${skippedUnchanged} unchanged item(s) skipped.`,
      comment: params.comment ?? "",
      initiatedBy,
      dimensionResults: report.dimensions.map((d) => ({
        dimensionType: d.dimensionType,
        dimensionName: d.dimensionName,
        status: d.errors.length ? "failed" as const : "success" as const,
        message: d.errors.length
          ? d.errors.slice(0, 5).join("; ")
          : `${d.membersNew} new / ${d.membersUpdated} updated members, ${d.relationshipsNew} new relationships${d.relationshipsRemoved ? `, ${d.relationshipsRemoved} old links removed` : ""}`
      }))
    });
    return { mode: "commit", delta: params.delta, batches: batches.length, report, deploymentId: deployment.id, skippedUnchanged };
  };
}

/** Missing dimensions are reported per dimension instead of failing the whole fingerprint job. */
async function fetchFingerprintsSafe(
  bulk: OneStreamBulkTransport,
  ctx: JobContext,
  osJobId: string,
  dimensionNames: string[],
  progress: JobProgress
): Promise<Map<string, Map<string, MemberFingerprint>>> {
  try {
    return await fetchFingerprints(bulk, ctx, osJobId, dimensionNames, progress, { start: 0, end: 40 });
  } catch (err) {
    if (!/was not found/i.test(err instanceof Error ? err.message : "")) throw err;
    const found = new Map<string, Map<string, MemberFingerprint>>();
    for (const name of dimensionNames) {
      try {
        const single = await fetchFingerprints(bulk, ctx, `${osJobId}_${found.size}`, [name], () => undefined);
        found.set(name, single.get(name) ?? new Map());
      } catch (inner) {
        if (!/was not found/i.test(inner instanceof Error ? inner.message : "")) throw inner;
      }
    }
    return found;
  }
}
