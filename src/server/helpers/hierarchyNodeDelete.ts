import type { DimensionRelationshipRecord, HierarchyNodeDeleteSnapshot } from "../../shared/types";
import type { Repositories } from "../db/repositories";

export type { HierarchyNodeDeleteSnapshot };

async function softDeleteIfUnreferenced(
  repos: Repositories,
  dimensionId: string,
  memberKey: string,
  remainingRelationships: DimensionRelationshipRecord[]
): Promise<string[]> {
  const stillReferenced = remainingRelationships.some((r) => r.childKey === memberKey || r.parentKey === memberKey);
  if (stillReferenced) return [];
  const members = await repos.members.listAllByDimension(dimensionId);
  const member = members.find((m) => m.memberKey === memberKey);
  if (!member) return [];
  const deleted = await repos.members.softDeleteMany([member.id]);
  return deleted > 0 ? [member.id] : [];
}

/** Delete a leaf member: removes the edge to its parent, and the member itself if not shared elsewhere. */
export async function deleteLeafNode(
  repos: Repositories,
  dimensionId: string,
  memberKey: string,
  parentKey: string | null
): Promise<{ relationshipsDeleted: number; membersDeleted: number; snapshot: HierarchyNodeDeleteSnapshot }> {
  const relationships = await repos.relationships.listAllByDimension(dimensionId);
  const edge = relationships.find(
    (r) => r.childKey === memberKey && (parentKey ? r.parentKey === parentKey : true)
  );

  let relationshipsDeleted = 0;
  if (edge) {
    relationshipsDeleted = await repos.relationships.deleteMany([edge.id]);
  }

  const remaining = edge ? relationships.filter((r) => r.id !== edge.id) : relationships;
  const deletedMemberIds = await softDeleteIfUnreferenced(repos, dimensionId, memberKey, remaining);

  return {
    relationshipsDeleted,
    membersDeleted: deletedMemberIds.length,
    snapshot: {
      deletedRelationships: edge ? [edge] : [],
      updatedRelationships: [],
      deletedMemberIds
    }
  };
}

/** Delete a parent member but keep its children: children are reattached to the grandparent (or become roots). */
export async function deleteParentKeepChildren(
  repos: Repositories,
  dimensionId: string,
  memberKey: string,
  parentKey: string | null
): Promise<{
  relationshipsDeleted: number;
  relationshipsUpdated: number;
  membersDeleted: number;
  snapshot: HierarchyNodeDeleteSnapshot;
}> {
  const relationships = await repos.relationships.listAllByDimension(dimensionId);
  const childEdges = relationships.filter((r) => r.parentKey === memberKey);
  const selfEdge = relationships.find(
    (r) => r.childKey === memberKey && (parentKey ? r.parentKey === parentKey : true)
  );

  let relationshipsUpdated = 0;
  const idsToRemove: string[] = [];
  const deletedRecords: DimensionRelationshipRecord[] = [];
  const updatedOriginals: DimensionRelationshipRecord[] = [];

  for (const edge of childEdges) {
    if (parentKey) {
      await repos.relationships.update(edge.id, {
        parentKey,
        childKey: edge.childKey,
        properties: { ...edge.properties, Parent: parentKey, Child: edge.childKey }
      });
      updatedOriginals.push(edge);
      relationshipsUpdated++;
    } else {
      idsToRemove.push(edge.id);
      deletedRecords.push(edge);
    }
  }

  if (selfEdge) {
    idsToRemove.push(selfEdge.id);
    deletedRecords.push(selfEdge);
  }

  let relationshipsDeleted = 0;
  if (idsToRemove.length > 0) {
    relationshipsDeleted = await repos.relationships.deleteMany(idsToRemove);
  }

  const remaining = relationships.filter((r) => !idsToRemove.includes(r.id));
  const deletedMemberIds = await softDeleteIfUnreferenced(repos, dimensionId, memberKey, remaining);

  return {
    relationshipsDeleted,
    relationshipsUpdated,
    membersDeleted: deletedMemberIds.length,
    snapshot: {
      deletedRelationships: deletedRecords,
      updatedRelationships: updatedOriginals,
      deletedMemberIds
    }
  };
}

/** Delete a parent member and its entire subtree (cascading). */
export async function deleteParentWithChildren(
  repos: Repositories,
  dimensionId: string,
  memberKey: string
): Promise<{
  relationshipsDeleted: number;
  membersDeleted: number;
  memberKeys: string[];
  snapshot: HierarchyNodeDeleteSnapshot;
}> {
  const relationships = await repos.relationships.listAllByDimension(dimensionId);

  const keys = new Set([memberKey]);
  const queue = [memberKey];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const r of relationships) {
      if (r.parentKey === current && !keys.has(r.childKey)) {
        keys.add(r.childKey);
        queue.push(r.childKey);
      }
    }
  }

  const memberKeys = [...keys];
  const deletedRelationships = relationships.filter((r) => keys.has(r.parentKey) || keys.has(r.childKey));
  const relationshipsDeleted = await repos.relationships.deleteForMemberKeys(dimensionId, memberKeys);

  const members = await repos.members.listAllByDimension(dimensionId);
  const memberIds = members.filter((m) => keys.has(m.memberKey)).map((m) => m.id);
  const membersDeleted = await repos.members.softDeleteMany(memberIds);

  return {
    relationshipsDeleted,
    membersDeleted,
    memberKeys,
    snapshot: {
      deletedRelationships,
      updatedRelationships: [],
      deletedMemberIds: memberIds
    }
  };
}

/** Reverts a hierarchy-node delete action using the snapshot returned by the delete call. */
export async function undoHierarchyNodeDelete(
  repos: Repositories,
  snapshot: HierarchyNodeDeleteSnapshot
): Promise<{ relationshipsRestored: number; relationshipsReverted: number; membersRestored: number }> {
  if (snapshot.deletedRelationships.length > 0) {
    await repos.relationships.bulkInsert(snapshot.deletedRelationships);
  }
  for (const original of snapshot.updatedRelationships) {
    await repos.relationships.update(original.id, {
      parentKey: original.parentKey,
      childKey: original.childKey,
      properties: original.properties
    });
  }
  let membersRestored = 0;
  if (snapshot.deletedMemberIds.length > 0) {
    membersRestored = await repos.members.reactivateMany(snapshot.deletedMemberIds);
  }
  return {
    relationshipsRestored: snapshot.deletedRelationships.length,
    relationshipsReverted: snapshot.updatedRelationships.length,
    membersRestored
  };
}
