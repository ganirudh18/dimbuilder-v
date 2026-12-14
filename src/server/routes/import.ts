import { Router, type NextFunction, type Request, type Response } from "express";
import multer, { type MulterError } from "multer";
import { createReadStream, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { AppConfig } from "../../shared/appConfigTypes";
import {
  buildMetadataCsvCommitPlan,
  inspectMetadataCsvFile,
  previewMetadataCsvImport,
  type MetadataCsvFormDefaults,
  type MetadataCsvImportContext
} from "../../shared/metadataCsvImport";
import { parseMetadataCsvColumnMapping } from "../../shared/metadataCsvMapping";
import { parseOneStreamXmlFromStream } from "../../shared/xmlImport";
import { parseWorkbook } from "../../shared/workbookParser";
import type { Repositories } from "../db/repositories";
import { runProjectValidation } from "../helpers/runValidation";
import { commitParsedProject } from "../helpers/parsedProjectCommit";
import { findDefaultMetadataReferencePath, parseMetadataReference } from "../metadataReference";
import { applyMetadataCsvCommitPlan } from "../metadataCsvCommit";
import { getImportJob, startImportJob } from "../import/importJobs";
import { createApprovalMiddleware } from "../approval/approvalMiddleware";
import { ChangeRequestError } from "../approval/changeRequestService";
import { registerDeferredOperation } from "../approval/deferredOperations";
import { currentUserId } from "../requestContext";

const ALLOWED_EXTENSIONS = /\.(xlsx|xls|xml|csv|txt|tsv)$/i;

type UploadedFile = Express.Multer.File;
type ImportFile = { path: string; originalname: string };
type ImportResult = { project: unknown; importSummary: Record<string, unknown> };

function removeUpload(file: { path?: string } | undefined): void {
  if (!file?.path) return;
  try {
    unlinkSync(file.path);
  } catch {
    // Already removed or never written; nothing to clean up.
  }
}

/** `?async=1` (or the X-Import-Mode: async header) runs the import as a pollable background job. */
function wantsAsync(req: Request): boolean {
  return req.query.async === "1" || req.query.async === "true" || req.headers["x-import-mode"] === "async";
}

function resolveUploadMaxBytes(config: AppConfig): number {
  const uploadMaxMb = config.operations?.uploadMaxMb ?? 25;
  return Math.max(1, uploadMaxMb) * 1024 * 1024;
}

function readCsvFormDefaults(body: Record<string, unknown>): MetadataCsvFormDefaults {
  return {
    projectName: typeof body.projectName === "string" ? body.projectName : undefined,
    dimensionType: typeof body.dimensionType === "string" ? body.dimensionType : undefined,
    dimensionName: typeof body.dimensionName === "string" ? body.dimensionName : undefined,
    defaultAccountType: typeof body.defaultAccountType === "string" ? body.defaultAccountType : undefined
  };
}

function targetProjectIdOf(body: unknown): string | undefined {
  const value = (body as Record<string, unknown> | undefined)?.projectId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Plain string form fields only (multipart bodies); stored with deferred imports. */
function formFields(body: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    if (typeof value === "string") fields[key] = value;
  }
  return fields;
}

async function buildCsvImportContext(
  repos: Repositories,
  config: AppConfig,
  csvContent: string,
  body: Record<string, unknown>
): Promise<MetadataCsvImportContext> {
  const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : undefined;
  const mode = projectId ? "existingProject" : "newProject";
  const formDefaults = readCsvFormDefaults(body);
  const columnMapping = parseMetadataCsvColumnMapping(body.columnMapping);
  const context: MetadataCsvImportContext = {
    csvContent,
    formDefaults,
    columnMapping,
    enabledDimensionTypes: config.dimensions.enabledTypes,
    mode
  };

  if (mode === "existingProject") {
    const project = await repos.projects.get(projectId!);
    if (!project) {
      throw new Error("Project not found.");
    }
    context.projectId = project.id;
    const [existingDimensions, existingMembers, existingRelationships] = await Promise.all([
      await repos.dimensions.listByProject(project.id),
      await repos.members.listByProject(project.id),
      await repos.relationships.listByProject(project.id)
    ]);
    context.existingDimensions = existingDimensions;
    context.existingMembers = existingMembers;
    context.existingRelationships = existingRelationships;
  }

  return context;
}

/** An import into an existing project overwrites its rows, so pending changes must be decided first. */
async function assertNoPendingChanges(repos: Repositories, projectId: string | undefined): Promise<void> {
  if (!projectId) return;
  const pending = await repos.changeRequests.listPendingRowsForProject(projectId);
  if (pending.length > 0) {
    throw new ChangeRequestError(
      `This project has ${pending.length} pending change(s) awaiting approval. Decide those before importing into it.`,
      409,
      "PENDING_APPROVAL"
    );
  }
}

type CsvCommitOutcome =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; body: Record<string, unknown> };

export async function commitCsvFile(repos: Repositories, config: AppConfig, file: ImportFile, body: Record<string, unknown>): Promise<CsvCommitOutcome> {
  const csvContent = readFileSync(file.path, "utf8");
  let context: MetadataCsvImportContext;
  try {
    context = await buildCsvImportContext(repos, config, csvContent, body);
  } catch (error) {
    if (error instanceof Error && error.message === "Project not found.") {
      return { ok: false, status: 404, body: { error: error.message } };
    }
    throw error;
  }
  const { preview, plan } = buildMetadataCsvCommitPlan(context, file.originalname);
  if (!preview.ok || !plan) {
    return { ok: false, status: 400, body: { error: "CSV preview has blocking errors.", preview } };
  }

  const result = await applyMetadataCsvCommitPlan(repos, config, plan);
  const project = await repos.projects.get(result.projectId);
  return { ok: true, body: { project, preview, importSummary: result.importSummary } };
}

export async function importWorkbookFile(
  repos: Repositories,
  config: AppConfig,
  file: ImportFile,
  body: Record<string, unknown>,
  setPhase: (phase: string) => void
): Promise<ImportResult> {
  const targetProjectId = targetProjectIdOf(body);
  const versionDescription = typeof body.description === "string" ? body.description.trim() : "";
  const createdBy = currentUserId();
  const metadataReferencePath = config.import.metadataReference.enabled
    ? findDefaultMetadataReferencePath({
      directory: config.paths.metadataDirectory,
      defaultFile: config.paths.defaultMetadataFile
    })
    : null;
  const metadataReference = metadataReferencePath ? await parseMetadataReference(metadataReferencePath) : undefined;
  const parsed = await parseWorkbook(file.path, {
    projectName: (typeof body.projectName === "string" && body.projectName) || file.originalname,
    createdBy,
    config,
    metadataReference
  });
  setPhase("Saving dimensions and members");

  const existingProject = targetProjectId ? await repos.projects.get(targetProjectId) : null;
  const isExisting = Boolean(existingProject);
  const seededAt = new Date().toISOString();
  const currentVer = existingProject?.versionNumber ?? 1;
  const existingVersionRows = isExisting && existingProject ? await repos.projectVersions.listByProject(existingProject.id) : [];
  const maxKnownVer = existingVersionRows.reduce((max, v) => Math.max(max, v.versionNumber), currentVer);
  const nextVerNum = isExisting ? maxKnownVer + 1 : 1;
  const nextVerLabel = `v${nextVerNum}`;
  const fileName = file.originalname;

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
    for (const dimension of parsed.dimensions) {
      const saved = await tx.dimensions.create({ ...dimension, projectId: targetProj.id });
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

  setPhase("Validating");
  const issues = await runProjectValidation(repos, config, project.id);
  await repos.audit.record({
    projectId: project.id,
    action: isExisting ? "project.reseed" : "project.import",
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

export async function importXmlFile(
  repos: Repositories,
  config: AppConfig,
  file: ImportFile,
  body: Record<string, unknown>,
  setPhase: (phase: string) => void
): Promise<ImportResult> {
  const targetProjectId = targetProjectIdOf(body);
  const versionDescription = typeof body.description === "string" ? body.description.trim() : "";
  const createdBy = currentUserId();
  const stream = createReadStream(file.path);
  const parsed = await parseOneStreamXmlFromStream(stream, {
    projectName: (typeof body.projectName === "string" && body.projectName) || file.originalname.replace(/\.xml$/i, ""),
    sourceFileName: file.originalname,
    createdBy
  });
  setPhase(`Saving ${parsed.members.length.toLocaleString()} members and ${parsed.relationships.length.toLocaleString()} relationships`);

  return commitParsedProject(repos, config, parsed, {
    targetProjectId,
    fileName: file.originalname,
    versionDescription,
    createdBy,
    createAuditAction: "project.importXml"
  });
}

/** Replays a developer's import (approved by an admin) from the file stored with the request. */
function registerDeferredImport(kind: string, run: (repos: Repositories, config: AppConfig, file: ImportFile, body: Record<string, unknown>) => Promise<unknown>) {
  registerDeferredOperation(kind, async ({ repos, config, item, payload, loadBlob }) => {
    const blob = await loadBlob();
    if (!blob) throw new Error("The uploaded file for this change is missing");
    mkdirSync(config.paths.uploadsDirectory, { recursive: true });
    const path = join(config.paths.uploadsDirectory, `change-request-${nanoid()}`);
    writeFileSync(path, Buffer.from(blob, "base64"));
    try {
      const body = { ...((payload.body ?? {}) as Record<string, unknown>), projectId: item.projectId };
      await run(repos, config, { path, originalname: String(payload.fileName ?? "upload") }, body);
    } finally {
      removeUpload({ path });
    }
  });
}

registerDeferredImport("import.workbook", (repos, config, file, body) => importWorkbookFile(repos, config, file, body, () => undefined));
registerDeferredImport("import.xml", (repos, config, file, body) => importXmlFile(repos, config, file, body, () => undefined));
registerDeferredImport("import.csv", async (repos, config, file, body) => {
  const outcome = await commitCsvFile(repos, config, file, body);
  if (!outcome.ok) throw new Error(String(outcome.body.error ?? "CSV import failed"));
});

export function createImportRouter(repos: Repositories, config: AppConfig): Router {
  mkdirSync(config.paths.uploadsDirectory, { recursive: true });
  const approval = createApprovalMiddleware(repos, config);
  const upload = multer({
    dest: config.paths.uploadsDirectory,
    limits: { fileSize: resolveUploadMaxBytes(config) },
    fileFilter: (_req, file, cb) => {
      const extOk = ALLOWED_EXTENSIONS.test(file.originalname);
      if (extOk) {
        cb(null, true);
      } else {
        cb(new Error("Only .xlsx, .xls, .xml, .csv, .txt, and .tsv files are allowed"));
      }
    }
  });

  function uploadSingle(fieldName: string) {
    return (req: Request, res: Response, next: NextFunction) => {
      upload.single(fieldName)(req, res, (error: unknown) => {
        if (error && typeof error === "object" && "code" in error) {
          const multerError = error as MulterError;
          if (multerError.code === "LIMIT_FILE_SIZE") {
            res.status(413).json({ error: "Upload exceeds configured size limit." });
            return;
          }
        }
        if (error instanceof Error && error.message.includes("Only .xlsx")) {
          res.status(400).json({ error: error.message });
          return;
        }
        next(error);
      });
    };
  }

  /**
   * A developer's import into an existing project replaces its metadata, so it is stored with the
   * uploaded file and only runs when an admin approves. Imports that create a new project run directly.
   */
  function deferImportIntoExistingProject(kind: string) {
    return approval.defer({
      kind,
      when: (req) => Boolean(targetProjectIdOf(req.body)),
      projectId: (req) => targetProjectIdOf(req.body) ?? null,
      label: (req) => `Import ${req.file?.originalname ?? "file"} into this project (replaces its metadata)`,
      payload: (req) => {
        if (!req.file) throw new ChangeRequestError("file is required", 400, "INVALID_INPUT");
        return { fileName: req.file.originalname, body: formFields(req.body) };
      },
      blob: (req) => (req.file ? readFileSync(req.file.path).toString("base64") : undefined),
      replacesProject: true,
      cleanup: (req) => removeUpload(req.file)
    });
  }

  const router = Router();

  /**
   * Runs an import either inline (default) or as a background job (see wantsAsync). The uploaded
   * temp file is always removed when the import finishes.
   */
  function handleFileImport(
    kind: string,
    work: (file: UploadedFile, body: Record<string, unknown>, setPhase: (phase: string) => void) => Promise<ImportResult>
  ) {
    return async (req: Request, res: Response, next: NextFunction) => {
      const file = req.file;
      if (!file) return res.status(400).json({ error: "file is required" });
      const body = { ...(req.body ?? {}) } as Record<string, unknown>;
      try {
        await assertNoPendingChanges(repos, targetProjectIdOf(body));
      } catch (error) {
        removeUpload(file);
        if (error instanceof ChangeRequestError) return res.status(error.status).json({ error: error.message, code: error.code });
        return next(error);
      }
      if (wantsAsync(req)) {
        const job = startImportJob(
          { ownerId: req.user?.id ?? "system", kind, fileName: file.originalname },
          (setPhase) => work(file, body, setPhase).finally(() => removeUpload(file))
        );
        return res.status(202).json({ jobId: job.id, status: job.status, phase: job.phase });
      }
      try {
        res.json(await work(file, body, () => undefined));
      } catch (error) {
        next(error);
      } finally {
        removeUpload(file);
      }
    };
  }

  router.get("/jobs/:jobId", (req, res) => {
    const job = getImportJob(req.params.jobId, req.user?.id ?? "system");
    if (!job) return res.status(404).json({ error: "import job not found" });
    res.json({
      jobId: job.id,
      kind: job.kind,
      fileName: job.fileName,
      status: job.status,
      phase: job.phase,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      error: job.error,
      errorStatus: job.errorStatus
    });
  });

  router.post("/csv/inspect", uploadSingle("file"), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "file is required" });
      const csvContent = readFileSync(req.file.path, "utf8");
      const dimensionTypeRaw = typeof req.body.dimensionType === "string" ? req.body.dimensionType : "Account";
      const dimensionType = config.dimensions.enabledTypes.find(
        (type) => type.toLowerCase() === dimensionTypeRaw.toLowerCase()
      );
      if (!dimensionType) {
        return res.status(400).json({ error: `Unsupported dimension type '${dimensionTypeRaw}'.` });
      }
      const inspection = inspectMetadataCsvFile(csvContent, dimensionType);
      res.json(inspection);
    } catch (error) {
      next(error);
    } finally {
      removeUpload(req.file);
    }
  });

  router.post("/csv/preview", uploadSingle("file"), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "file is required" });
      const csvContent = readFileSync(req.file.path, "utf8");
      let context: MetadataCsvImportContext;
      try {
        context = await buildCsvImportContext(repos, config, csvContent, req.body as Record<string, unknown>);
      } catch (error) {
        if (error instanceof Error && error.message === "Project not found.") {
          return res.status(404).json({ error: error.message });
        }
        throw error;
      }
      const preview = previewMetadataCsvImport(context);
      res.json({ preview });
    } catch (error) {
      next(error);
    } finally {
      removeUpload(req.file);
    }
  });

  router.post("/csv/commit", uploadSingle("file"), deferImportIntoExistingProject("import.csv"), async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: "file is required" });
      await assertNoPendingChanges(repos, targetProjectIdOf(req.body));
      const outcome = await commitCsvFile(repos, config, req.file, req.body as Record<string, unknown>);
      res.status(outcome.ok ? 200 : outcome.status).json(outcome.body);
    } catch (error) {
      if (error instanceof ChangeRequestError) return res.status(error.status).json({ error: error.message, code: error.code });
      next(error);
    } finally {
      removeUpload(req.file);
    }
  });

  router.post("/workbook", uploadSingle("file"), deferImportIntoExistingProject("import.workbook"), handleFileImport("workbook",
    (file, body, setPhase) => importWorkbookFile(repos, config, file, body, setPhase)));

  router.post("/xml", uploadSingle("file"), deferImportIntoExistingProject("import.xml"), handleFileImport("xml",
    (file, body, setPhase) => importXmlFile(repos, config, file, body, setPhase)));

  return router;
}
