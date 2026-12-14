import { collectApplicationEnumValues, KNOWN_ENUM_VALUES_KEY, type KnownEnumValues } from "../../../../shared/applicationEnums";
import type { AppConfig } from "../../../../shared/appConfigTypes";
import type { Environment, OneStreamBulkPullJobResult } from "../../../../shared/environmentTypes";
import type { DimensionRecord, ParsedProject } from "../../../../shared/types";
import { parseOneStreamXml } from "../../../../shared/xmlImport";
import type { Repositories } from "../../../db/repositories";
import type { JobContext, JobProgress } from "../../../environments/oneStreamJobs";
import { runProjectValidation } from "../../../helpers/runValidation";
import { archivePart, DEFAULT_MEMBERS_PER_PART, runOneStreamExtract, SNAPSHOT_MEMBER_LIMIT } from "./common";
import type { OneStreamBulkTransport } from "./types";
import { captureBaseline } from "./bulkSync";

/**
 * Bulk import: OneStream extracts one dimension per call into self-contained parts of N members;
 * DimBuilder downloads and parses ONE part at a time (memory is bounded by the part size, not the
 * application), archives each part to the APP_FILES stage, and inserts the rows into a hidden
 * staging project. Only when every part is in does it swap the staged dimensions into the target
 * project in one statement - so the target is never left half-imported, and a failed or restarted
 * job resumes from the last committed part.
 */

export interface BulkPullParams {
  dimensions: string[];
  /** Reseed this project; omitted = create a new project. */
  projectId?: string;
  projectName?: string;
  description?: string;
  membersPerPart?: number;
}

interface PullCheckpoint {
  osStarted?: boolean;
  totalParts?: number;
  partsDone?: number;
  stagingProjectId?: string;
  dimensionIds?: Record<string, string>;
  rowOrders?: Record<string, { members: number; relationships: number }>;
  enums?: Record<string, KnownEnumValues>;
  counts?: { members: number; relationships: number; bytes: number };
  warnings?: string[];
  archivePath?: string | null;
}

const STAGING_PREFIX = "[Importing from OneStream] ";

function mergeEnums(target: KnownEnumValues, source: KnownEnumValues): KnownEnumValues {
  const merged: KnownEnumValues = { ...target };
  for (const [key, values] of Object.entries(source)) {
    merged[key] = [...new Set([...(merged[key] ?? []), ...values])].sort();
  }
  return merged;
}

export function createBulkPullHandler(
  repos: Repositories,
  config: AppConfig,
  env: Environment,
  bulk: OneStreamBulkTransport,
  params: BulkPullParams,
  createdBy: string
) {
  return async (progress: JobProgress, ctx: JobContext): Promise<OneStreamBulkPullJobResult> => {
    const osJobId = ctx.jobId;
    const cp = () => ctx.checkpoint as PullCheckpoint;
    const save = (patch: Partial<PullCheckpoint>) => ctx.saveCheckpoint({ ...ctx.checkpoint, ...patch });

    // 1. OneStream extracts dimension by dimension into parts.
    const totalParts = cp().totalParts ?? await runOneStreamExtract(
      bulk, ctx,
      { osJobId, dimensions: params.dimensions, options: `mode=extract;perPart=${params.membersPerPart ?? DEFAULT_MEMBERS_PER_PART}` },
      progress, { start: 0, end: 25 }
    );
    if (cp().totalParts === undefined) await save({ totalParts });

    // 2. Hidden staging project that receives the rows.
    let stagingProjectId = cp().stagingProjectId;
    if (!stagingProjectId || !(await repos.projects.get(stagingProjectId))) {
      const staging = await repos.projects.create({
        name: `${STAGING_PREFIX}${params.projectName || env.appName || env.name}`,
        description: `Staging area for OneStream bulk import job ${ctx.jobId}. Removed automatically when the import completes.`,
        sourceFileName: `${env.name}-bulk.xml`,
        createdBy
      });
      stagingProjectId = staging.id;
      await save({ stagingProjectId, partsDone: 0, dimensionIds: {}, rowOrders: {}, enums: {}, counts: { members: 0, relationships: 0, bytes: 0 }, warnings: [] });
    }

    // 3. Download, archive, parse and insert one part at a time.
    const dimensionIds: Record<string, string> = { ...(cp().dimensionIds ?? {}) };
    const rowOrders: Record<string, { members: number; relationships: number }> = { ...(cp().rowOrders ?? {}) };
    let enums: Record<string, KnownEnumValues> = { ...(cp().enums ?? {}) };
    const counts = { ...(cp().counts ?? { members: 0, relationships: 0, bytes: 0 }) };
    const warnings = [...(cp().warnings ?? [])];
    let archivePath = cp().archivePath ?? null;
    const resumedAt = cp().partsDone ?? 0;

    for (let seq = resumedAt; seq < totalParts; seq++) {
      ctx.throwIfCancelled();
      const xml = await bulk.getPart(osJobId, seq);
      counts.bytes += Buffer.byteLength(xml);
      archivePath = (await archivePart(ctx.jobId, seq, xml)) ?? archivePath;
      const parsed: ParsedProject = parseOneStreamXml(xml, { projectName: params.projectName, createdBy });
      for (const warning of parsed.importSummary.warnings ?? []) {
        if (warnings.length < 200) warnings.push(String(warning));
      }

      await repos.transaction(async (tx: Repositories) => {
        const partDimIds = new Map<string, string>();
        for (const dimension of parsed.dimensions) {
          let savedId = dimensionIds[dimension.dimensionName];
          if (!savedId) {
            const saved: DimensionRecord = await tx.dimensions.create({
              ...dimension,
              projectId: stagingProjectId!,
              sortOrder: Object.keys(dimensionIds).length + 1
            });
            savedId = saved.id;
            dimensionIds[dimension.dimensionName] = savedId;
            rowOrders[dimension.dimensionName] = { members: 0, relationships: 0 };
          }
          partDimIds.set(dimension.id, savedId);
        }

        const dimNameById = new Map(parsed.dimensions.map((d) => [d.id, d.dimensionName]));
        const members = parsed.members.map((member) => {
          const dimName = dimNameById.get(member.dimensionId)!;
          const order = rowOrders[dimName];
          const record = { ...member, dimensionId: partDimIds.get(member.dimensionId)!, rowOrder: order.members, sourceRowNumber: order.members + 1 };
          order.members += 1;
          return record;
        });
        const relationships = parsed.relationships.map((relationship) => {
          const dimName = dimNameById.get(relationship.dimensionId)!;
          const order = rowOrders[dimName];
          const record = { ...relationship, dimensionId: partDimIds.get(relationship.dimensionId)!, rowOrder: order.relationships, sourceRowNumber: order.relationships + 1 };
          order.relationships += 1;
          return record;
        });

        // The first part after a resume may already be partly inserted: make it idempotent.
        if (seq === resumedAt && resumedAt > 0) {
          for (const [dimId, keys] of groupKeys(members.map((m) => [m.dimensionId, m.memberKey]))) await tx.members.deleteByKeys(dimId, keys);
          for (const [dimId, keys] of groupKeys(relationships.map((r) => [r.dimensionId, r.childKey]))) await tx.relationships.deleteByChildKeys(dimId, keys);
        }
        await tx.members.bulkInsert(members);
        await tx.relationships.bulkInsert(relationships);

        for (const dimension of parsed.dimensions) {
          const dimMembers = parsed.members.filter((m) => m.dimensionId === dimension.id);
          const dimRels = parsed.relationships.filter((r) => r.dimensionId === dimension.id);
          enums[dimension.dimensionName] = mergeEnums(enums[dimension.dimensionName] ?? {}, collectApplicationEnumValues(dimension.dimensionType, dimMembers, dimRels));
        }
        counts.members += members.length;
        counts.relationships += relationships.length;
      });

      await save({ partsDone: seq + 1, dimensionIds, rowOrders, enums, counts, warnings, archivePath });
      progress(25 + Math.round((60 * (seq + 1)) / Math.max(totalParts, 1)), 100,
        `Loaded part ${seq + 1} of ${totalParts}: ${counts.members.toLocaleString()} members, ${counts.relationships.toLocaleString()} relationships`);
    }

    // 4. Application enum values (e.g. FX rate types) on each dimension.
    for (const [dimName, dimId] of Object.entries(dimensionIds)) {
      const values = enums[dimName] ?? {};
      if (Object.keys(values).length === 0) continue;
      const dimension = (await repos.dimensions.listByProject(stagingProjectId)).find((d) => d.id === dimId);
      await repos.dimensions.update(dimId, { metadata: { ...(dimension?.metadata ?? {}), [KNOWN_ENUM_VALUES_KEY]: values } });
    }

    // 5. Swap the staged dimensions into the target project.
    ctx.throwIfCancelled();
    progress(88, 100, "Committing into the project");
    const large = counts.members > SNAPSHOT_MEMBER_LIMIT;
    const summary = {
      dimensionsImported: Object.keys(dimensionIds).length,
      membersImported: counts.members,
      relationshipsImported: counts.relationships,
      source: "onestream-bulk",
      environment: env.name,
      archivePath,
      warnings: warnings.slice(0, 50)
    };
    const fileName = `${env.name}-bulk-${ctx.jobId}.xml`;
    const target = params.projectId ? await repos.projects.get(params.projectId) : null;
    if (params.projectId && !target) throw new Error("Target project no longer exists");

    const projectId = await repos.transaction(async (tx: Repositories) => {
      if (target) {
        const versions = await tx.projectVersions.listByProject(target.id);
        const nextVersion = versions.reduce((max, v) => Math.max(max, v.versionNumber), target.versionNumber ?? 1) + 1;
        if (versions.length === 0) {
          const oldMembers = large ? [] : await tx.members.listByProject(target.id);
          await tx.projectVersions.create({
            projectId: target.id,
            versionNumber: target.versionNumber ?? 1,
            versionLabel: target.versionLabel ?? "v1",
            sourceFileName: target.sourceFileName || "Original Import",
            createdBy: target.createdBy || "local-admin",
            summary: { membersImported: oldMembers.length },
            snapshot: large ? { note: "Snapshot skipped for a very large project" } : {
              dimensions: await tx.dimensions.listByProject(target.id),
              members: oldMembers,
              relationships: await tx.relationships.listByProject(target.id)
            }
          });
        }
        await tx.projects.updateVersion(target.id, { versionNumber: nextVersion, versionLabel: `v${nextVersion}`, sourceFileName: fileName, seededAt: new Date().toISOString() });
        await tx.dimensions.deleteByProject(target.id);
        await tx.dimensions.moveAllToProject(stagingProjectId!, target.id);
        await tx.projects.delete(stagingProjectId!);
        await tx.projectVersions.create({
          projectId: target.id, versionNumber: nextVersion, versionLabel: `v${nextVersion}`, sourceFileName: fileName, createdBy,
          description: params.description ?? `Bulk import from OneStream environment "${env.name}"`,
          summary,
          snapshot: large ? { note: "Large import: the source parts are archived", archivePath } : await snapshotOf(tx, target.id)
        });
        return target.id;
      }
      await tx.projects.update(stagingProjectId!, { name: params.projectName || env.appName || env.name, description: `Imported from OneStream environment "${env.name}".` });
      await tx.projectVersions.create({
        projectId: stagingProjectId!, versionNumber: 1, versionLabel: "v1", sourceFileName: fileName, createdBy,
        description: params.description ?? "", summary,
        snapshot: large ? { note: "Large import: the source parts are archived", archivePath } : await snapshotOf(tx, stagingProjectId!)
      });
      return stagingProjectId!;
    });
    await save({ stagingProjectId: undefined });

    progress(94, 100, large ? "Skipping automatic validation for a very large project (run it from the Validation tab)" : "Validating");
    if (!large) await runProjectValidation(repos, config, projectId);
    await repos.audit.record({
      projectId,
      action: target ? "project.reseed" : "project.pullFromEnvironment",
      entityType: "project",
      entityId: projectId,
      after: summary
    });
    await bulk.cleanup(osJobId).catch(() => undefined);
    // Baseline for three-way sync: OneStream as of this import.
    await captureBaseline(repos, env, bulk, ctx, Object.keys(dimensionIds), progress, { start: 96, end: 99 });

    return {
      committed: true,
      projectId,
      dimensionCount: Object.keys(dimensionIds).length,
      memberCount: counts.members,
      relationshipCount: counts.relationships,
      partCount: totalParts,
      bytesDownloaded: counts.bytes,
      archivePath,
      warnings: warnings.slice(0, 50)
    };
  };
}

async function snapshotOf(tx: Repositories, projectId: string) {
  return {
    dimensions: await tx.dimensions.listByProject(projectId),
    members: await tx.members.listByProject(projectId),
    relationships: await tx.relationships.listByProject(projectId)
  };
}

function groupKeys(pairs: Array<[string, string]>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [dimId, key] of pairs) {
    if (!groups.has(dimId)) groups.set(dimId, []);
    groups.get(dimId)!.push(key);
  }
  return groups;
}

/** Removes leftover staging projects (e.g. from abandoned bulk imports). */
export function isStagingProjectName(name: string): boolean {
  return name.startsWith(STAGING_PREFIX);
}
