import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AppConfig } from "../../shared/appConfigTypes";
import type { Repositories } from "../db/repositories";
import { logger } from "../logger";
import {
  ChangeRequestError,
  assertTargetsUnlocked,
  canEdit,
  diffSnapshots,
  isMaker,
  recordCapturedChanges,
  recordDeferredOperation,
  restoreSnapshotRows,
  takeSnapshot,
  type CaptureScope
} from "./changeRequestService";

/**
 * Route-level maker-checker wiring.
 *
 * - capture(): for edits that can be staged in place. The existing handler runs unchanged; the
 *   rows it touched are diffed against a snapshot taken just before and flagged as pending in the
 *   developer's draft change request. Admins pass straight through (after a lock check).
 * - defer(): for broad actions. A developer's request is stored and answered with 202; the
 *   registered executor performs it when an admin approves.
 * - makerWriteGuard: default-deny for developers on every write endpoint that is neither
 *   approval-aware nor known to be harmless (previews, validation runs, queries, new projects).
 */

type Awaitable<T> = T | Promise<T>;

export interface CaptureSpec {
  action: string;
  label: (req: Request) => Awaitable<string>;
  /** Returns null when the target does not exist (the handler then answers 404 as usual). */
  scope: (req: Request) => Awaitable<CaptureScope | null>;
}

export interface DeferSpec {
  kind: string;
  /** Skip deferral (handler runs directly) when this returns false, e.g. imports into a new project. */
  when?: (req: Request) => Awaitable<boolean>;
  projectId: (req: Request) => Awaitable<string | null>;
  dimensionId?: (req: Request) => Awaitable<string | undefined>;
  label: (req: Request) => Awaitable<string>;
  payload: (req: Request) => Awaitable<Record<string, unknown>>;
  blob?: (req: Request) => Awaitable<string | undefined>;
  /** Whole-project replacement: cannot be approved while other pending changes exist in the project. */
  replacesProject?: boolean;
  /** Called after recording (e.g. to delete an uploaded temp file). */
  cleanup?: (req: Request) => void;
}

function sendError(res: Response, error: unknown, send: (body: unknown) => Response = (body) => res.json(body)): Response {
  if (error instanceof ChangeRequestError) {
    res.status(error.status);
    return send({ error: error.message, code: error.code });
  }
  logger.error({ err: error }, "Change request processing failed");
  res.status(500);
  return send({ error: error instanceof Error ? error.message : "Change request processing failed" });
}

const readOnlyMessage = "Your role can view this project but not change it.";

export function createApprovalMiddleware(repos: Repositories, _config: AppConfig) {
  function capture(spec: CaptureSpec): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        const scope = await spec.scope(req);
        if (!scope) return next();
        const user = req.user;

        if (!isMaker(user)) {
          // Admin direct edit: refuse to overwrite rows another request is still waiting on.
          await assertTargetsUnlocked(repos, scope);
          if (scope.fullDimensionIds?.length) {
            const before = await takeSnapshot(repos, scope);
            interceptJson(res, async (body) => {
              const after = await takeSnapshot(repos, { ...scope, memberIds: [...before.members.keys()], relationshipIds: [...before.relationships.keys()], fullDimensionIds: scope.fullDimensionIds });
              const changes = diffSnapshots(before, after);
              const pending = await repos.changeRequests.listPendingRowsForEntities(changes.map((change) => change.entityId));
              if (pending.length > 0) {
                // Put things back; the admin must decide the pending request first.
                await restoreSnapshotRows(repos, before, changes);
                throw new ChangeRequestError(
                  `'${pending[0].label}' has a pending change from ${pending[0].createdBy}. Approve or decline that change request first.`,
                  409,
                  "PENDING_APPROVAL"
                );
              }
              return body;
            });
          }
          return next();
        }

        if (!canEdit(user)) throw new ChangeRequestError(readOnlyMessage, 403, "READ_ONLY");
        const draft = await repos.changeRequests.findDraft(scope.projectId, user!.id);
        await assertTargetsUnlocked(repos, scope, draft?.id);
        const before = await takeSnapshot(repos, scope);
        const label = await spec.label(req);

        interceptJson(res, async (body) => {
          const result = await recordCapturedChanges(repos, {
            scope,
            before,
            user: user!,
            action: spec.action,
            label,
            dimensionId: scope.dimensionIds.length === 1 ? scope.dimensionIds[0] : undefined
          });
          if (!result.item) return body;
          res.setHeader("X-Change-Request-Id", result.request.id);
          return decorateBody(body, result.flags, {
            id: result.request.id,
            itemId: result.item.id,
            status: result.request.status,
            message: "Saved to your change request. It is not live until an admin approves it."
          });
        });
        next();
      })().catch((error) => {
        if (res.headersSent) return next(error);
        sendError(res, error);
      });
    };
  }

  function defer(spec: DeferSpec): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        if (!isMaker(req.user)) return next();
        if (spec.when && !(await spec.when(req))) return next();
        if (!canEdit(req.user)) throw new ChangeRequestError(readOnlyMessage, 403, "READ_ONLY");
        const projectId = await spec.projectId(req);
        if (!projectId || !(await repos.projects.get(projectId))) {
          return res.status(404).json({ error: "project not found" });
        }
        try {
          const { request, item } = await recordDeferredOperation(repos, {
            projectId,
            user: req.user!,
            kind: spec.kind,
            label: await spec.label(req),
            dimensionId: spec.dimensionId ? await spec.dimensionId(req) : undefined,
            payload: { ...(await spec.payload(req)), ...(spec.replacesProject ? { replacesProject: true } : {}) },
            blob: spec.blob ? await spec.blob(req) : undefined
          });
          res.setHeader("X-Change-Request-Id", request.id);
          res.status(202).json({
            queuedForApproval: true,
            changeRequest: {
              id: request.id,
              itemId: item.id,
              status: request.status,
              message: "Added to your change request. Nothing changes until an admin approves it."
            }
          });
        } finally {
          spec.cleanup?.(req);
        }
      })().catch((error) => {
        if (res.headersSent) return next(error);
        sendError(res, error);
      });
    };
  }

  return { capture, defer };
}

export type ApprovalMiddleware = ReturnType<typeof createApprovalMiddleware>;

/**
 * Replaces res.json for one response: successful bodies go through `transform` (which may throw a
 * ChangeRequestError to turn the response into an error) before being sent.
 */
function interceptJson(res: Response, transform: (body: unknown) => Promise<unknown>): void {
  const originalJson = res.json.bind(res);
  let handled = false;
  res.json = ((body: unknown) => {
    if (handled || res.statusCode >= 400) return originalJson(body);
    handled = true;
    transform(body).then(
      (finalBody) => originalJson(finalBody),
      (error) => sendError(res, error, originalJson)
    );
    return res;
  }) as Response["json"];
}

function decorateBody(
  body: unknown,
  flags: Map<string, string>,
  changeRequest: { id: string; itemId: string; status: string; message: string }
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : undefined;
  return {
    ...record,
    ...(id && flags.has(id) ? { approvalStatus: flags.get(id) } : {}),
    changeRequest
  };
}

// --- Default-deny guard for developers --------------------------------------------------------

const P = "[^/]+";

/** Write endpoints whose handlers route a developer's change through approval (capture/defer). */
const APPROVAL_AWARE: Array<[string, RegExp]> = [
  ["POST", new RegExp(`^/projects/${P}/dimensions$`)],
  ["PATCH|DELETE", new RegExp(`^/projects/${P}/dimensions/${P}$`)],
  ["POST", new RegExp(`^/projects/${P}/dimensions/${P}/(members|relationships)(/bulk-delete)?$`)],
  ["PATCH|DELETE", new RegExp(`^/projects/${P}/(members|relationships)/${P}$`)],
  ["POST", new RegExp(`^/projects/${P}/dimensions/${P}/hierarchy-node/(delete-leaf|delete-parent|delete-parent-cascade|undo)$`)],
  ["POST", new RegExp(`^/projects/${P}/bulk-updates/(apply|apply-csv|${P}/rollback)$`)],
  ["POST|PATCH|DELETE", new RegExp(`^/projects/${P}/varying-properties(/${P})?$`)],
  ["PATCH", new RegExp(`^/projects/${P}/property-defaults/${P}$`)],
  ["PATCH", new RegExp(`^/projects/${P}$`)],
  ["POST", new RegExp(`^/projects/${P}/versions/${P}/restore$`)],
  ["POST", new RegExp(`^/projects/${P}/snapshots/${P}/restore$`)],
  ["POST", /^\/import\/(workbook|xml|csv\/commit)$/]
];

/** Write endpoints that do not change approved metadata (previews, analysis, new projects, ...). */
const ALWAYS_ALLOWED: Array<[string, RegExp]> = [
  ["POST", /^\/projects$/],
  ["POST", /^\/import\/csv\/(inspect|preview)$/],
  ["POST", new RegExp(`^/projects/${P}/(structured-search|relationship-plan|diff|baselines|effective-pov|impact-analysis|what-if)$`)],
  ["POST", new RegExp(`^/projects/${P}/dimensions/${P}/blueprint$`)],
  ["POST|PATCH|DELETE", new RegExp(`^/projects/${P}/query(/.*)?$`)],
  ["POST", new RegExp(`^/projects/${P}/snapshots(/${P}/branch)?$`)],
  ["POST", new RegExp(`^/projects/${P}/bulk-updates/(preview|preview-csv)$`)],
  ["POST|PATCH", new RegExp(`^/projects/${P}/change-sets(/${P})?$`)],
  ["POST", new RegExp(`^/projects/${P}/change-sets/${P}/validate$`)],
  ["POST", new RegExp(`^/projects/${P}/(assistant/query|xml/certification|ai/query)$`)],
  ["POST", new RegExp(`^/projects/${P}/pattern-profiles(/${P}/evaluate)?$`)],
  ["POST", new RegExp(`^/projects/${P}/(artifacts/upload|artifacts/${P}/scan|impact/proposed-change)$`)],
  ["POST", new RegExp(`^/projects/${P}/ai/(analyze|suggest-parent|duplicates|query|chat)$`)],
  ["PATCH", new RegExp(`^/ai/suggestions/${P}$`)],
  ["POST", /^\/export\/.+$/],
  ["POST", new RegExp(`^/validation/${P}/run$`)],
  ["POST", /^\/blueprints\/(validate|yaml)$/],
  ["POST|DELETE", /^\/reports\/.+$/],
  ["POST", new RegExp(`^/workflows/(submit|instances/${P}/(approve|reject|cancel|auto-advance/evaluate))$`)],
  ["PATCH", new RegExp(`^/workflows/notifications/${P}/read$`)],
  ["POST|PATCH|DELETE", /^\/change-requests(\/.*)?$/],
  // ERP sync jobs only record source-registry entries and run statistics (no member/relationship writes).
  ["POST", new RegExp(`^/sync-jobs(/${P}/run)?$`)],
  ["POST", /^\/auth\/.+$/]
];

function matches(list: Array<[string, RegExp]>, method: string, path: string): boolean {
  return list.some(([methods, pattern]) => methods.split("|").includes(method) && pattern.test(path));
}

export function isApprovalAwareWrite(method: string, path: string): boolean {
  return matches(APPROVAL_AWARE, method.toUpperCase(), path);
}

export function isAllowedMakerWrite(method: string, path: string): boolean {
  return matches(ALWAYS_ALLOWED, method.toUpperCase(), path);
}

export const makerWriteGuard: RequestHandler = (req, res, next) => {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  if (!req.user || !isMaker(req.user)) return next();
  const path = req.path.replace(/\/+$/, "") || "/";
  if (isAllowedMakerWrite(method, path)) return next();
  if (isApprovalAwareWrite(method, path)) {
    if (!canEdit(req.user)) return res.status(403).json({ error: readOnlyMessage, code: "READ_ONLY" });
    return next();
  }
  return res.status(403).json({
    error: "Only an admin can do this. Developer changes go through a change request for admin approval.",
    code: "ADMIN_ONLY"
  });
};
