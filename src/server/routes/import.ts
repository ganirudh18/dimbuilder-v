import { Router, type NextFunction, type Request, type Response } from "express";
import multer, { type MulterError } from "multer";
import { createReadStream, mkdirSync, readFileSync, unlinkSync } from "node:fs";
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

const ALLOWED_EXTENSIONS = /\.(xlsx|xls|xml|csv|txt|tsv)$/i;

type UploadedFile = Express.Multer.File;
type ImportResult = { project: unknown; importSummary: Record<string, unknown> };

function removeUpload(file: UploadedFile | undefined): void {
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

export function createImportRouter(repos: Repositories, config: AppConfig): Router {
  mkdirSync(config.paths.uploadsDirectory, { recursive: true });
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
      if (req.file?.path) {
        try {
          unlinkSync(req.file.path);
        } catch {
          // ignore cleanup errors
        }
      }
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
      if (req.file?.path) {
        try {
          unlinkSync(req.file.path);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });

  router.post("/csv/commit", uploadSingle("file"), async (req, res, next) => {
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
      const { preview, plan } = buildMetadataCsvCommitPlan(context, req.file.originalname);
      if (!preview.ok || !plan) {
        return res.status(400).json({ error: "CSV preview has blocking errors.", preview });
      }

      const result = await applyMetadataCsvCommitPlan(repos, config, plan);
      const project = await repos.projects.get(result.projectId);
      res.json({
        project,
        preview,
        importSummary: result.importSummary
      });
    } catch (error) {
      next(error);
    } finally {
      if (req.file?.path) {
        try {
          unlinkSync(req.file.path);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });

  router.post("/workbook", uploadSingle("file"), handleFileImport("workbook", async (file, body, setPhase) => {
      const targetProjectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : undefined;
      const versionDescription = typeof body.description === "string" ? body.description.trim() : "";
      const metadataReferencePath = config.import.metadataReference.enabled
        ? findDefaultMetadataReferencePath({
          directory: config.paths.metadataDirectory,
          defaultFile: config.paths.defaultMetadataFile
        })
        : null;
      const metadataReference = metadataReferencePath ? await parseMetadataReference(metadataReferencePath) : undefined;
      const parsed = await parseWorkbook(file.path, {
        projectName: (typeof body.projectName === "string" && body.projectName) || file.originalname,
        createdBy: "local-admin",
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
            createdBy: "local-admin"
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
          createdBy: "local-admin",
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
  }));

  router.post("/xml", uploadSingle("file"), handleFileImport("xml", async (file, body, setPhase) => {
      const targetProjectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : undefined;
      const versionDescription = typeof body.description === "string" ? body.description.trim() : "";
      const stream = createReadStream(file.path);
      const parsed = await parseOneStreamXmlFromStream(stream, {
        projectName: (typeof body.projectName === "string" && body.projectName) || file.originalname.replace(/\.xml$/i, ""),
        sourceFileName: file.originalname,
        createdBy: "local-admin"
      });
      setPhase(`Saving ${parsed.members.length.toLocaleString()} members and ${parsed.relationships.length.toLocaleString()} relationships`);

      return commitParsedProject(repos, config, parsed, {
        targetProjectId,
        fileName: file.originalname,
        versionDescription,
        createdBy: "local-admin",
        createAuditAction: "project.importXml"
      });
  }));

  return router;
}
