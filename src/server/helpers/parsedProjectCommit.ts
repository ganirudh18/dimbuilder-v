import type { AppConfig } from "../../shared/appConfigTypes";
import { collectApplicationEnumValues, KNOWN_ENUM_VALUES_KEY } from "../../shared/applicationEnums";
import type { ParsedProject } from "../../shared/types";
import type { Repositories } from "../db/repositories";
import { runProjectValidation } from "./runValidation";

export interface CommitParsedProjectOptions {
  /** Existing project to reseed. If omitted, a new project is created. */
  targetProjectId?: string;
  fileName: string;
  versionDescription?: string;
  createdBy: string;
  /** Audit action recorded when creating a new project (reseed always records "project.reseed"). */
  createAuditAction: string;
}

export interface CommitParsedProjectResult {
  project: Awaited<ReturnType<Repositories["projects"]["get"]>>;
  importSummary: Record<string, unknown>;
}

/**
 * Shared commit logic for turning a ParsedProject (from parseOneStreamXml, whichever
 * source it came from - file upload or a OneStream pull) into a saved project, with
 * version snapshotting when reseeding an existing project. Used by both the direct XML
 * upload route (routes/import.ts) and the OneStream pull-commit route.
 */
export async function commitParsedProject(
  repos: Repositories,
  config: AppConfig,
  parsed: ParsedProject,
  options: CommitParsedProjectOptions
): Promise<CommitParsedProjectResult> {
  const { fileName, versionDescription = "", createdBy } = options;
  const existingProject = options.targetProjectId ? await repos.projects.get(options.targetProjectId) : null;
  const isExisting = Boolean(existingProject);
  const seededAt = new Date().toISOString();
  const currentVer = existingProject?.versionNumber ?? 1;
  const existingVersionRows = isExisting && existingProject ? await repos.projectVersions.listByProject(existingProject.id) : [];
  const maxKnownVer = existingVersionRows.reduce((max, v) => Math.max(max, v.versionNumber), currentVer);
  const nextVerNum = isExisting ? maxKnownVer + 1 : 1;
  const nextVerLabel = `v${nextVerNum}`;

  const project = await repos.transaction(async (tx) => {
    let savedProject: typeof existingProject;
    if (isExisting && existingProject) {
      const oldVersions = await tx.projectVersions.listByProject(existingProject.id);
      if (oldVersions.length === 0) {
        const oldDims = await tx.dimensions.listByProject(existingProject.id);
        const oldMems = await tx.members.listByProject(existingProject.id);
        const oldRels = await tx.relationships.listByProject(existingProject.id);
        await tx.projectVersions.create({
          projectId: existingProject.id,
          versionNumber: existingProject.versionNumber ?? 1,
          versionLabel: existingProject.versionLabel ?? "v1",
          sourceFileName: existingProject.sourceFileName || "Original Import",
          seededAt: existingProject.seededAt || existingProject.createdAt,
          createdBy: existingProject.createdBy || "local-admin",
          summary: { dimensionsImported: oldDims.length, membersImported: oldMems.length, relationshipsImported: oldRels.length },
          snapshot: { dimensions: oldDims, members: oldMems, relationships: oldRels }
        });
      }
      savedProject = await tx.projects.updateVersion(existingProject.id, {
        versionNumber: nextVerNum,
        versionLabel: nextVerLabel,
        sourceFileName: fileName,
        seededAt
      });
      await tx.dimensions.deleteByProject(existingProject.id);
    } else {
      savedProject = await tx.projects.create({
        name: parsed.project.name,
        description: parsed.project.description,
        sourceFileName: fileName,
        createdBy
      });
    }

    const targetProj = (savedProject ?? existingProject)!;

    const dimensionIdMap = new Map<string, string>();
    const savedDims: typeof parsed.dimensions = [];
    const membersByDimension = groupByDimensionId(parsed.members);
    const relationshipsByDimension = groupByDimensionId(parsed.relationships);
    for (const dimension of parsed.dimensions) {
      // Metadata exported by OneStream is authoritative for application-defined values (e.g. FX
      // rate types like BudgetAvgRate), so record them for validation and export.
      const knownEnumValues = collectApplicationEnumValues(
        dimension.dimensionType,
        membersByDimension.get(dimension.id) ?? [],
        relationshipsByDimension.get(dimension.id) ?? []
      );
      const metadata = Object.keys(knownEnumValues).length > 0
        ? { ...(dimension.metadata ?? {}), [KNOWN_ENUM_VALUES_KEY]: knownEnumValues }
        : dimension.metadata;
      const saved = await tx.dimensions.create({ ...dimension, metadata, projectId: targetProj.id });
      dimensionIdMap.set(dimension.id, saved.id);
      savedDims.push(saved);
    }

    const mappedMembers = parsed.members.map((member) => ({
      ...member,
      dimensionId: dimensionIdMap.get(member.dimensionId) ?? member.dimensionId
    }));
    await tx.members.bulkInsert(mappedMembers);

    const mappedRelationships = parsed.relationships.map((relationship) => ({
      ...relationship,
      dimensionId: dimensionIdMap.get(relationship.dimensionId) ?? relationship.dimensionId
    }));
    await tx.relationships.bulkInsert(mappedRelationships);

    await tx.projectVersions.create({
      projectId: targetProj.id,
      versionNumber: nextVerNum,
      versionLabel: nextVerLabel,
      sourceFileName: fileName,
      createdBy,
      description: versionDescription,
      summary: parsed.importSummary,
      snapshot: {
        dimensions: savedDims,
        members: mappedMembers,
        relationships: mappedRelationships
      }
    });

    return targetProj;
  });

  const issues = await runProjectValidation(repos, config, project.id);
  await repos.audit.record({
    projectId: project.id,
    action: isExisting ? "project.reseed" : options.createAuditAction,
    entityType: "project",
    entityId: project.id,
    after: { ...parsed.importSummary, versionNumber: nextVerNum, versionLabel: nextVerLabel, seededAt }
  });

  return {
    project,
    importSummary: {
      ...parsed.importSummary,
      validationIssues: issues.length,
      versionNumber: nextVerNum,
      versionLabel: nextVerLabel,
      seededAt
    }
  };
}

function groupByDimensionId<T extends { dimensionId: string }>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const list = groups.get(row.dimensionId);
    if (list) list.push(row);
    else groups.set(row.dimensionId, [row]);
  }
  return groups;
}
