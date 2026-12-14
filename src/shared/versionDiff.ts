import type { DimensionRecord } from "./types";

/**
 * Version-to-version metadata diff. Runs on the server (GET /projects/:id/versions/compare) because
 * each version snapshot can be tens of MB; shipping two of them to the browser made compare unusable.
 */
export interface VersionDiffItem {
  id: string;
  /** Id of the dimension in the compare (target) version the change belongs to. */
  dimensionId: string;
  dimensionType: string;
  dimensionName: string;
  targetType: "member" | "relationship" | "property";
  changeType: "Member Added" | "Member Deleted" | "Property Modified" | "Status Changed" | "Relationship Added" | "Relationship Deleted";
  severity: "info" | "warning" | "danger" | "success";
  objectKey: string;
  propertyName?: string;
  oldValue?: string;
  newValue?: string;
}

export interface VersionSnapshotShape {
  dimensions?: DimensionRecord[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  members?: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  relationships?: any[];
}

export type DimensionIdentity = Pick<DimensionRecord, "id" | "dimensionName" | "dimensionType">;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getRelParentKey(r: any): string {
  return String(r.parentKey || r.parentMemberKey || r.parent || "").trim();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getRelChildKey(r: any): string {
  return String(r.childKey || r.childMemberKey || r.child || "").trim();
}

// Dimension ids are regenerated on every reseed/import, so they cannot be trusted as a stable
// cross-version identity. Match by dimension name first (the stable, human-meaningful key shown
// throughout the UI), falling back to id (useful when both snapshots come from live-state saves
// that never regenerate ids), and only falling back to "same type" when there is exactly one
// candidate of that type — never guess among multiple same-type dimensions (e.g. several
// "Entity" dimensions), which previously caused unrelated dimensions to be diffed against each other.
export function findMatchingDimension<T extends DimensionIdentity>(candidates: T[], target: DimensionIdentity): T | undefined {
  if (target.dimensionName) {
    const byName = candidates.find((d) => d.dimensionName === target.dimensionName);
    if (byName) return byName;
  }
  const byId = candidates.find((d) => d.id === target.id);
  if (byId) return byId;
  const sameType = candidates.filter((d) => d.dimensionType === target.dimensionType);
  return sameType.length === 1 ? sameType[0] : undefined;
}

function groupByDimension<T extends { dimensionId?: unknown }>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = String(row.dimensionId ?? "");
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

/** Diffs every dimension of the compare snapshot (B) against its match in the base snapshot (A). */
export function computeVersionDiff(snapA: VersionSnapshotShape, snapB: VersionSnapshotShape): VersionDiffItem[] {
  const dimsA = snapA.dimensions || [];
  const dimsB = snapB.dimensions || [];
  const memsA = groupByDimension(snapA.members || []);
  const memsB = groupByDimension(snapB.members || []);
  const relsA = groupByDimension(snapA.relationships || []);
  const relsB = groupByDimension(snapB.relationships || []);

  const diffItems: VersionDiffItem[] = [];

  for (const dimB of dimsB) {
    const dimA = findMatchingDimension(dimsA, dimB);
    const base = { dimensionId: dimB.id, dimensionType: dimB.dimensionType, dimensionName: dimB.dimensionName };

    const dimMemsA = dimA ? memsA.get(dimA.id) ?? [] : [];
    const dimMemsB = memsB.get(dimB.id) ?? [];
    const dimRelsA = dimA ? relsA.get(dimA.id) ?? [] : [];
    const dimRelsB = relsB.get(dimB.id) ?? [];

    const mapA = new Map(dimMemsA.map((m) => [m.memberKey, m]));
    const mapB = new Map(dimMemsB.map((m) => [m.memberKey, m]));

    for (const [key, mB] of mapB.entries()) {
      if (!mapA.has(key)) {
        diffItems.push({
          ...base,
          id: `add-mem-${dimB.id}-${key}`,
          targetType: "member",
          changeType: "Member Added",
          severity: "success",
          objectKey: key,
          propertyName: "Member",
          oldValue: "—",
          newValue: mB.description ? `${key} (${mB.description})` : key
        });
      } else {
        const mA = mapA.get(key)!;
        if (mA.description !== mB.description && (mA.description || mB.description)) {
          diffItems.push({
            ...base,
            id: `mod-desc-${dimB.id}-${key}`,
            targetType: "property",
            changeType: "Property Modified",
            severity: "info",
            objectKey: key,
            propertyName: "Description",
            oldValue: mA.description || "—",
            newValue: mB.description || "—"
          });
        }
        if (mA.memberType !== mB.memberType && (mA.memberType || mB.memberType)) {
          diffItems.push({
            ...base,
            id: `mod-type-${dimB.id}-${key}`,
            targetType: "property",
            changeType: "Property Modified",
            severity: "info",
            objectKey: key,
            propertyName: "Member Type",
            oldValue: mA.memberType || "—",
            newValue: mB.memberType || "—"
          });
        }
      }
    }

    for (const [key, mA] of mapA.entries()) {
      if (!mapB.has(key)) {
        diffItems.push({
          ...base,
          id: `del-mem-${dimB.id}-${key}`,
          targetType: "member",
          changeType: "Member Deleted",
          severity: "danger",
          objectKey: key,
          propertyName: "Member",
          oldValue: mA.description ? `${key} (${mA.description})` : key,
          newValue: "—"
        });
      }
    }

    const relMapA = new Map(dimRelsA.map((r) => [`${getRelParentKey(r)}::${getRelChildKey(r)}`, r]));
    const relMapB = new Map(dimRelsB.map((r) => [`${getRelParentKey(r)}::${getRelChildKey(r)}`, r]));

    for (const [pairKey, rB] of relMapB.entries()) {
      if (!relMapA.has(pairKey)) {
        const parent = getRelParentKey(rB);
        const child = getRelChildKey(rB);
        diffItems.push({
          ...base,
          id: `add-rel-${dimB.id}-${pairKey}`,
          targetType: "relationship",
          changeType: "Relationship Added",
          severity: "success",
          objectKey: `${parent} ➔ ${child}`,
          propertyName: "Hierarchy Link",
          oldValue: "—",
          newValue: `${parent} ➔ ${child}`
        });
      }
    }

    for (const [pairKey, rA] of relMapA.entries()) {
      if (!relMapB.has(pairKey)) {
        const parent = getRelParentKey(rA);
        const child = getRelChildKey(rA);
        diffItems.push({
          ...base,
          id: `del-rel-${dimB.id}-${pairKey}`,
          targetType: "relationship",
          changeType: "Relationship Deleted",
          severity: "danger",
          objectKey: `${parent} ➔ ${child}`,
          propertyName: "Hierarchy Link",
          oldValue: `${parent} ➔ ${child}`,
          newValue: "—"
        });
      }
    }
  }

  return diffItems;
}

/**
 * Narrows a full diff to one workspace dimension, using the same matching rule the UI always used
 * (the compare-version dimension that matches the selected one).
 */
export function selectDimensionDiff(
  items: VersionDiffItem[],
  compareDimensions: DimensionIdentity[],
  currentDimension?: DimensionIdentity
): VersionDiffItem[] {
  if (!currentDimension) return items;
  const match = findMatchingDimension(compareDimensions, currentDimension);
  return match ? items.filter((item) => item.dimensionId === match.id) : [];
}
