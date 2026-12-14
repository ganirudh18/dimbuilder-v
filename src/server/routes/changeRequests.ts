import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { ChangeRequestStatus } from "../../shared/changeRequestTypes";
import type { Repositories } from "../db/repositories";
import { ChangeRequestError, isChecker, loadRequestDetail } from "../approval/changeRequestService";
import {
  approveChangeRequest,
  recallChangeRequest,
  rejectChangeRequest,
  submitChangeRequest,
  withdrawItems
} from "../approval/changeRequestDecisions";

/**
 * /api/change-requests: developers manage their draft (submit, recall, withdraw changes); admins
 * review submitted requests and approve or decline them, whole or item by item.
 */

const STATUSES: ChangeRequestStatus[] = ["draft", "submitted", "approved", "rejected", "partially_approved"];

const decisionSchema = z.object({
  itemIds: z.array(z.string().min(1)).max(5000).optional(),
  comment: z.string().max(4000).optional()
});

const submitSchema = z.object({
  note: z.string().max(4000).optional()
});

function sendError(res: Response, error: unknown): void {
  if (error instanceof ChangeRequestError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : "Change request action failed" });
}

export function createChangeRequestRouter(repos: Repositories, config: AppConfig): Router {
  const router = Router();

  async function loadVisible(req: Request, res: Response) {
    const detail = await loadRequestDetail(repos, req.params.id);
    if (!detail) {
      res.status(404).json({ error: "Change request not found" });
      return null;
    }
    if (!isChecker(req.user) && detail.request.createdBy !== req.user?.id) {
      res.status(404).json({ error: "Change request not found" });
      return null;
    }
    return detail;
  }

  router.get("/", async (req, res) => {
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    const statusParam = typeof req.query.status === "string" ? req.query.status : "";
    const statuses = statusParam.split(",").filter((status): status is ChangeRequestStatus => STATUSES.includes(status as ChangeRequestStatus));
    // Developers only ever see their own requests.
    const createdBy = isChecker(req.user) && req.query.mine !== "1" ? undefined : req.user?.id ?? "local-admin";
    res.json(await repos.changeRequests.listRequests({ projectId, createdBy, statuses }));
  });

  /** Badge counts: requests waiting for the admin, and the caller's own open draft. */
  router.get("/summary", async (req, res) => {
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
    const awaitingReview = isChecker(req.user)
      ? (await repos.changeRequests.listRequests({ projectId, statuses: ["submitted"] })).length
      : 0;
    const mine = req.user ? await repos.changeRequests.listRequests({ projectId, createdBy: req.user.id, statuses: ["draft", "submitted"] }) : [];
    const draft = mine.find((request) => request.status === "draft") ?? null;
    res.json({
      role: isChecker(req.user) ? "admin" : "developer",
      awaitingReview,
      draft,
      submitted: mine.filter((request) => request.status === "submitted")
    });
  });

  /** Pending (not yet approved) rows of a project or dimension, with their original values. */
  router.get("/pending-rows", async (req, res) => {
    const projectId = typeof req.query.projectId === "string" ? req.query.projectId : "";
    const dimensionId = typeof req.query.dimensionId === "string" ? req.query.dimensionId : "";
    if (!projectId && !dimensionId) return res.status(400).json({ error: "projectId or dimensionId is required" });
    const rows = dimensionId
      ? await repos.changeRequests.listPendingRowsForDimensions([dimensionId])
      : await repos.changeRequests.listPendingRowsForProject(projectId);
    res.json(rows.map((row) => ({
      changeRequestId: row.changeSetId,
      kind: row.kind,
      entityId: row.entityId,
      dimensionId: row.dimensionId,
      operation: row.operation,
      label: row.label,
      requestedBy: row.createdBy,
      before: row.before
    })));
  });

  router.get("/:id", async (req, res) => {
    const detail = await loadVisible(req, res);
    if (detail) res.json(detail);
  });

  router.post("/:id/submit", async (req, res) => {
    const parsed = submitSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (!(await loadVisible(req, res))) return;
    try {
      res.json(await submitChangeRequest(repos, req.params.id, req.user!, parsed.data.note));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/recall", async (req, res) => {
    if (!(await loadVisible(req, res))) return;
    try {
      res.json(await recallChangeRequest(repos, req.params.id, req.user!));
    } catch (error) {
      sendError(res, error);
    }
  });

  /** Undo selected changes (or every change when itemIds is omitted) and drop them from the request. */
  router.post("/:id/withdraw", async (req, res) => {
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (!(await loadVisible(req, res))) return;
    try {
      const detail = await withdrawItems(repos, config, req.params.id, req.user!, parsed.data.itemIds);
      res.json(detail ?? { removed: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/approve", async (req, res) => {
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (!isChecker(req.user)) return res.status(403).json({ error: "Only an admin can approve changes", code: "ADMIN_ONLY" });
    try {
      res.json(await approveChangeRequest(repos, config, req.params.id, req.user!, parsed.data));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/:id/reject", async (req, res) => {
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Validation failed", details: parsed.error.issues });
    if (!isChecker(req.user)) return res.status(403).json({ error: "Only an admin can decline changes", code: "ADMIN_ONLY" });
    try {
      res.json(await rejectChangeRequest(repos, config, req.params.id, req.user!, {
        itemIds: parsed.data.itemIds,
        comment: parsed.data.comment ?? ""
      }));
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
