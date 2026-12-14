import { createRequire } from "node:module";
import type { NextFunction, Request, Response } from "express";

/**
 * Express 4 ignores the promise returned by an `async` route handler, so a rejected database call
 * becomes an unhandled rejection and terminates the process (every in-flight request then fails
 * with "upstream connect error ... connection termination"). Patch the router layer once so a
 * rejection is forwarded to the error middleware instead, exactly like a synchronous throw.
 * Importing this module installs the patch; it is idempotent.
 */
const require = createRequire(import.meta.url);

interface ExpressLayer {
  handle: (req: Request, res: Response, next: NextFunction) => unknown;
}

const Layer = require("express/lib/router/layer.js") as {
  prototype: { handle_request: (req: Request, res: Response, next: NextFunction) => void; __asyncPatched?: boolean };
};

if (!Layer.prototype.__asyncPatched) {
  Layer.prototype.handle_request = function handleRequest(this: ExpressLayer, req: Request, res: Response, next: NextFunction) {
    const fn = this.handle;
    // Error-handling middleware (arity 4) is dispatched through handle_error, never here.
    if (fn.length > 3) return next();
    try {
      const result = fn(req, res, next);
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch((error: unknown) => next(error ?? new Error("Request handler rejected")));
      }
    } catch (error) {
      next(error);
    }
  };
  Layer.prototype.__asyncPatched = true;
}
