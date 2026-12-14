import type { ProjectRecord, ProjectVersionRecord } from "../../shared/types";
import { computeVersionDiff, selectDimensionDiff, type DimensionIdentity, type VersionDiffItem, type VersionSnapshotShape } from "../../shared/versionDiff";
import type { Repositories } from "../db/repositories";

/**
 * Project version list and compare helpers.
 *
 * A version snapshot holds the whole project (all members with their properties) and is ~50 MB
 * for large projects. Compare only needs a few fields per row, so each snapshot is reduced to that
 * slim form right after parsing and the slim form is cached per version. The cache key includes
 * seeded_at, which changes whenever a version's snapshot is overwritten.
 */

type SlimSnapshot = Required<VersionSnapshotShape>;

const SLIM_CACHE_LIMIT = 8;
const slimCache = new Map<string, SlimSnapshot>();
const inflight = new Map<string, Promise<SlimSnapshot>>();

const EMPTY_SNAPSHOT: SlimSnapshot = { dimensions: [], members: [], relationships: [] };

/** Version metadata plus placeholders for version numbers that were never captured. */
export async function listVersionsWithPlaceholders(repos: Repositories, project: ProjectRecord): Promise<ProjectVersionRecord[]> {
  const versions = await repos.projectVersions.listByProject(project.id);
  const maxVer = Math.max(...versions.map((v) => v.versionNumber), project.versionNumber ?? 1);
  const existingVerNums = new Set(versions.map((v) => v.versionNumber));
  for (let v = 1; v <= maxVer; v++) {
    if (!existingVerNums.has(v)) {
      versions.push({
        id: `synthetic-v${v}-${project.id}`,
        projectId: project.id,
        versionNumber: v,
        versionLabel: `v${v}`,
        sourceFileName: project.sourceFileName || `Version ${v} Seed`,
        seededAt: project.seededAt || project.createdAt,
        createdBy: project.createdBy || "local-admin",
        summary: {}
      });
    }
  }
  versions.sort((a, b) => b.versionNumber - a.versionNumber);
  return versions;
}

function slim(snapshot: Record<string, unknown> | undefined): SlimSnapshot {
  const source = (snapshot ?? {}) as VersionSnapshotShape;
  return {
    dimensions: (source.dimensions ?? []).map((d) => ({
      id: d.id,
      dimensionName: d.dimensionName,
      dimensionType: d.dimensionType
    })) as SlimSnapshot["dimensions"],
    members: (source.members ?? []).map((m) => ({
      dimensionId: m.dimensionId,
      memberKey: m.memberKey,
      description: m.description,
      memberType: m.memberType
    })),
    relationships: (source.relationships ?? []).map((r) => ({
      dimensionId: r.dimensionId,
      parentKey: r.parentKey || r.parentMemberKey || r.parent,
      childKey: r.childKey || r.childMemberKey || r.child
    }))
  };
}

async function loadSlimSnapshot(repos: Repositories, projectId: string, version: ProjectVersionRecord): Promise<SlimSnapshot> {
  if (version.id.startsWith("synthetic-")) return EMPTY_SNAPSHOT;
  const key = `${version.id}@${version.seededAt}`;
  const cached = slimCache.get(key);
  if (cached) {
    slimCache.delete(key);
    slimCache.set(key, cached);
    return cached;
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const load = (async () => {
    const full = await repos.projectVersions.getByVersion(projectId, version.versionNumber);
    const reduced = slim(full?.snapshot);
    slimCache.set(key, reduced);
    while (slimCache.size > SLIM_CACHE_LIMIT) slimCache.delete(slimCache.keys().next().value as string);
    return reduced;
  })();
  inflight.set(key, load);
  try {
    return await load;
  } finally {
    inflight.delete(key);
  }
}

export interface VersionCompareResult {
  base: ProjectVersionRecord;
  target: ProjectVersionRecord;
  items: VersionDiffItem[];
}

export async function compareProjectVersions(
  repos: Repositories,
  project: ProjectRecord,
  baseVersionNumber: number,
  targetVersionNumber: number,
  dimension?: DimensionIdentity
): Promise<VersionCompareResult | null> {
  const versions = await listVersionsWithPlaceholders(repos, project);
  const base = versions.find((v) => v.versionNumber === baseVersionNumber);
  const target = versions.find((v) => v.versionNumber === targetVersionNumber);
  if (!base || !target) return null;
  if (base.versionNumber === target.versionNumber) return { base, target, items: [] };

  // Sequential on purpose: only one full snapshot is held in memory at a time.
  const snapA = await loadSlimSnapshot(repos, project.id, base);
  const snapB = await loadSlimSnapshot(repos, project.id, target);
  const items = selectDimensionDiff(computeVersionDiff(snapA, snapB), snapB.dimensions, dimension);
  return { base, target, items };
}
