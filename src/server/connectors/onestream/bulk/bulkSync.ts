import type { Environment, OneStreamDimensionDrift, OneStreamSyncConflict, OneStreamSyncJobResult } from "../../../../shared/environmentTypes";
import type { DimensionRecord } from "../../../../shared/types";
import { parseOneStreamXml } from "../../../../shared/xmlImport";
import type { Repositories } from "../../../db/repositories";
import type { JobContext, JobProgress } from "../../../environments/oneStreamJobs";
import { decodeFingerprints, encodeFingerprints, fetchFingerprints, runOneStreamExtract } from "./common";
import type { MemberFingerprint, OneStreamBulkTransport } from "./types";

/**
 * Three-way sync between a DimBuilder project and OneStream (like a merge):
 *   baseline = OneStream as of the last import / sync / export (stored fingerprints)
 *   theirs   = OneStream now
 *   mine     = the project now (may contain edits not exported yet)
 * Per member:
 *   changed only in OneStream          -> "safe": pulled in
 *   changed only in the project        -> "local": kept (waiting for export)
 *   changed in both, differently       -> "conflict": the user picks mine / theirs
 *   deleted in OneStream, untouched    -> "deletion": removed only when the user allows it
 * apply = false is a preview (nothing written). apply = true pulls safe changes plus conflicts
 * resolved "theirs", optionally applies deletions, then moves the baseline to OneStream-now.
 * Without a baseline (project never synced) the project itself is the baseline, and members that
 * exist only in the project are treated as local work, never deleted.
 */

export interface SyncParams {
  dimensions: string[];
  projectId?: string;
  apply: boolean;
  /** dimension -> member -> choice, for conflicts */
  resolutions?: Record<string, Record<string, "mine" | "theirs">>;
  applyDeletions?: boolean;
}

const LIST_LIMIT = 200;

interface Side {
  desc: string;
  p: string[];
  h?: string;
}

const sig = (s: Side) => `${s.desc}\u0002${[...s.p].sort().join("\u0001")}`;

function differs(a: Side | undefined, b: Side | undefined): boolean {
  if (!a || !b) return a !== b;
  if (a.h && b.h) return a.h !== b.h || sig(a) !== sig(b);
  return sig(a) !== sig(b);
}

/** Description is only compared when the project has one (export never clears descriptions). */
function sameContent(mine: Side | undefined, theirs: Side | undefined): boolean {
  if (!mine || !theirs) return mine === theirs;
  return (!mine.desc || mine.desc === theirs.desc) && [...mine.p].sort().join("\u0001") === [...theirs.p].sort().join("\u0001");
}

export function classify(
  dimensionName: string,
  baseline: Map<string, Side> | null,
  theirs: Map<string, MemberFingerprint>,
  mine: Map<string, Side>
): OneStreamDimensionDrift {
  const base = baseline ?? mine;
  const fromProject = baseline === null;
  const names = new Set([...base.keys(), ...theirs.keys(), ...mine.keys()]);
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  const safe: string[] = [], local: string[] = [], deletions: string[] = [];
  const conflicts: OneStreamSyncConflict[] = [];

  for (const name of names) {
    const b = base.get(name), t = theirs.get(name), m = mine.get(name);
    const osChanged = fromProject ? !sameContent(m, t) && !(m && !t) : differs(b, t);
    const localChanged = fromProject ? Boolean(m && !t) : !sameContent(m, b) && !(m === undefined && b === undefined);

    if (osChanged) {
      if (!b && t) added.push(name);
      else if (b && !t) removed.push(name);
      else changed.push(name);
    }
    if (osChanged && !localChanged) {
      if (t) safe.push(name);
      else if (m) deletions.push(name);
    } else if (osChanged && localChanged) {
      if (!sameContent(m, t)) {
        conflicts.push({
          member: name,
          mine: m ? { description: m.desc, parents: m.p } : null,
          theirs: t ? { description: t.desc, parents: t.p } : null
        });
      }
    } else if (localChanged) {
      local.push(name);
    }
  }
  return {
    dimensionName,
    added, changed, removed,
    addedCount: added.length, changedCount: changed.length, removedCount: removed.length,
    safe, local, deletions, conflicts,
    safeCount: safe.length, localCount: local.length, deletionCount: deletions.length, conflictCount: conflicts.length
  };
}

/** Name -> description + parents of a project dimension (paged reads). */
async function projectSides(repos: Repositories, dimensionId: string | undefined): Promise<Map<string, Side>> {
  const result = new Map<string, Side>();
  if (!dimensionId) return result;
  for (let offset = 0; ; offset += 5000) {
    const page = await repos.members.listByDimension(dimensionId, { offset, limit: 5000 });
    for (const m of page) if (m.memberKey) result.set(m.memberKey, { desc: m.description ?? "", p: [] });
    if (page.length < 5000) break;
  }
  for (let offset = 0; ; offset += 5000) {
    const page = await repos.relationships.listByDimension(dimensionId, { offset, limit: 5000 });
    for (const r of page) result.get(r.childKey)?.p.push(r.parentKey);
    if (page.length < 5000) break;
  }
  return result;
}

/** Stores OneStream-now as the baseline for future syncs (after import, export or sync). */
export async function storeBaseline(repos: Repositories, environmentId: string, fingerprints: Map<string, Map<string, MemberFingerprint>>): Promise<void> {
  for (const [dimensionName, fps] of fingerprints) {
    await repos.oneStreamFingerprints.replace(environmentId, dimensionName, encodeFingerprints(fps.values()), fps.size);
  }
}

/** Fetches fingerprints for the given dimensions and stores them as the baseline. Never throws. */
export async function captureBaseline(
  repos: Repositories,
  env: Environment,
  bulk: OneStreamBulkTransport,
  ctx: JobContext,
  dimensions: string[],
  progress: JobProgress,
  phase = { start: 95, end: 99 }
): Promise<boolean> {
  try {
    const fps = await fetchFingerprints(bulk, ctx, `${ctx.jobId}_bl`, dimensions, progress, phase);
    await storeBaseline(repos, env.id, fps);
    return true;
  } catch {
    return false;
  }
}

export function createSyncHandler(repos: Repositories, env: Environment, bulk: OneStreamBulkTransport, params: SyncParams) {
  return async (progress: JobProgress, ctx: JobContext): Promise<OneStreamSyncJobResult> => {
    const current = await fetchFingerprints(bulk, ctx, `${ctx.jobId}_fp`, params.dimensions, progress, { start: 0, end: 45 });
    const project = params.projectId ? await repos.projects.get(params.projectId) : null;
    if (params.projectId && !project) throw new Error("Sync target project no longer exists");
    const projectDims = project ? await repos.dimensions.listByProject(project.id) : [];

    const drifts: OneStreamDimensionDrift[] = [];
    let firstSync = false;
    for (const dimensionName of params.dimensions) {
      ctx.throwIfCancelled();
      const stored = await repos.oneStreamFingerprints.get(env.id, dimensionName);
      if (!stored) firstSync = true;
      const mine = await projectSides(repos, projectDims.find((d) => d.dimensionName === dimensionName)?.id);
      drifts.push(classify(dimensionName, stored ? decodeFingerprints(stored.parts) : null, current.get(dimensionName) ?? new Map(), mine));
    }
    progress(55, 100, "Compared project, OneStream and the last sync");

    let membersPulled = 0;
    let membersDeleted = 0;
    const applied = params.apply && Boolean(project);
    if (applied && project) {
      const pullNames = new Map<string, string[]>();
      const deleteNames = new Map<string, string[]>();
      for (const drift of drifts) {
        const choices = params.resolutions?.[drift.dimensionName] ?? {};
        const theirsWins = drift.conflicts.filter((c) => choices[c.member] === "theirs");
        pullNames.set(drift.dimensionName, [...drift.safe, ...theirsWins.filter((c) => c.theirs).map((c) => c.member)]);
        deleteNames.set(drift.dimensionName, [
          ...(params.applyDeletions ? drift.deletions : []),
          ...theirsWins.filter((c) => !c.theirs).map((c) => c.member)
        ]);
      }

      const filterLines = [...pullNames].flatMap(([dim, names]) => names.map((m) => `${dim}\t${m}`));
      if (filterLines.length > 0) {
        const pullJobId = `${ctx.jobId}_pull`;
        const changedDims = [...pullNames].filter(([, names]) => names.length).map(([dim]) => dim);
        let localCheckpoint: Record<string, unknown> = {};
        const totalParts = await runOneStreamExtract(bulk,
          { ...ctx, get checkpoint() { return localCheckpoint; }, saveCheckpoint: async (c) => { localCheckpoint = c; } },
          { osJobId: pullJobId, dimensions: changedDims, options: "mode=extract;perPart=5000;filter=1", filterLines },
          progress, { start: 55, end: 70 });

        for (let seq = 0; seq < totalParts; seq++) {
          ctx.throwIfCancelled();
          const parsed = parseOneStreamXml(await bulk.getPart(pullJobId, seq));
          await repos.transaction(async (tx: Repositories) => {
            for (const dimension of parsed.dimensions) {
              let target: DimensionRecord | undefined = projectDims.find((d) => d.dimensionName === dimension.dimensionName);
              if (!target) {
                target = await tx.dimensions.create({ ...dimension, projectId: project.id, sortOrder: projectDims.length + 1 });
                projectDims.push(target);
              }
              const members = parsed.members.filter((m) => m.dimensionId === dimension.id);
              const relationships = parsed.relationships.filter((r) => r.dimensionId === dimension.id);
              const keys = members.map((m) => m.memberKey);
              await tx.members.deleteByKeys(target.id, keys);
              await tx.relationships.deleteByChildKeys(target.id, [...new Set([...keys, ...relationships.map((r) => r.childKey)])]);
              let memberOrder = (await tx.members.maxRowOrder(target.id)) + 1;
              let relOrder = (await tx.relationships.maxRowOrder(target.id)) + 1;
              await tx.members.bulkInsert(members.map((m) => ({ ...m, dimensionId: target!.id, rowOrder: memberOrder, sourceRowNumber: ++memberOrder })));
              await tx.relationships.bulkInsert(relationships.map((r) => ({ ...r, dimensionId: target!.id, rowOrder: relOrder, sourceRowNumber: ++relOrder })));
              membersPulled += members.length;
            }
          });
          progress(70 + Math.round((20 * (seq + 1)) / Math.max(totalParts, 1)), 100, `Applied OneStream changes: part ${seq + 1} of ${totalParts}`);
        }
        await bulk.cleanup(pullJobId).catch(() => undefined);
      }

      for (const [dimensionName, names] of deleteNames) {
        const target = projectDims.find((d) => d.dimensionName === dimensionName);
        if (!target || names.length === 0) continue;
        await repos.members.deleteByKeys(target.id, names);
        await repos.relationships.deleteByChildKeys(target.id, names);
        membersDeleted += names.length;
      }

      await storeBaseline(repos, env.id, new Map(params.dimensions.map((d) => [d, current.get(d) ?? new Map()])));
      await repos.audit.record({
        projectId: project.id,
        action: "project.syncFromEnvironment",
        entityType: "project",
        entityId: project.id,
        after: {
          environment: env.name, membersPulled, membersDeleted,
          drift: drifts.map((d) => ({ dimension: d.dimensionName, safe: d.safeCount, local: d.localCount, conflicts: d.conflictCount, deletions: d.deletionCount }))
        }
      });
    } else if (!project) {
      // Drift check without a project: just track OneStream over time.
      await storeBaseline(repos, env.id, new Map(params.dimensions.map((d) => [d, current.get(d) ?? new Map()])));
    }
    progress(100, 100, applied ? "Sync complete" : "Preview ready");

    const trim = <T>(list: T[]) => list.slice(0, LIST_LIMIT);
    return {
      firstSync,
      applied,
      projectId: params.projectId ?? null,
      membersPulled,
      membersDeleted,
      dimensions: drifts.map((d) => ({
        ...d,
        added: trim(d.added), changed: trim(d.changed), removed: trim(d.removed),
        safe: trim(d.safe), local: trim(d.local), deletions: trim(d.deletions), conflicts: trim(d.conflicts)
      }))
    };
  };
}
