import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler } from "express";

/**
 * Per-request context so deep helpers (audit logging, "created by" columns) can attribute work to
 * the signed-in user without every call site threading req.user through.
 */
interface RequestContext {
  userId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const DEFAULT_ACTOR_ID = "local-admin";

export function currentUserId(fallback = DEFAULT_ACTOR_ID): string {
  return storage.getStore()?.userId ?? fallback;
}

export function runAsUser<T>(userId: string, fn: () => T): T {
  return storage.run({ userId }, fn);
}

export const requestContextMiddleware: RequestHandler = (req, _res, next) => {
  const userId = req.user?.id && req.user.id !== "system" ? req.user.id : DEFAULT_ACTOR_ID;
  storage.run({ userId }, () => next());
};
