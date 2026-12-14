import "../server/middleware/asyncErrors";
import { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";

describe("async route errors", () => {
  it("forwards a rejected async handler to the error middleware instead of crashing the process", async () => {
    const app = express();
    const router = express.Router();
    router.get("/boom", async () => {
      await Promise.resolve();
      throw new Error("SQL compilation error\nSQL: SELECT secret FROM t");
    });
    router.get("/ok", (_req, res) => res.json({ ok: true }));
    app.use("/api", router);
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: error.message.split("\nSQL:")[0] });
    });

    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const failed = await fetch(`${base}/api/boom`);
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: "SQL compilation error" });
      // The server is still serving after the failure.
      expect((await fetch(`${base}/api/ok`)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
