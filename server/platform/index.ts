// The platform base every WildflowerOS module sits on: database rules, Google sign-in, the Claude
// connector, and each module's routes. server/index.ts (or routes.ts) calls setupPlatform(app) once,
// after setupAuth(app) and before the catch-all page route.

import type { Express } from "express";
import express from "express";
import { migratePlatform } from "./db";
import { facilitiesRouter } from "./facilities/routes";
import { mountConnector } from "./mcp";

export async function setupPlatform(app: Express): Promise<void> {
  try {
    await migratePlatform();
  } catch (err) {
    // Fail closed for facilities and the connector only: the rest of the site (MyWildflower at "/")
    // keeps running, and these paths answer 503 until the database problem is fixed.
    console.error("[platform] database setup failed; facilities and the Claude connector are off:", err);
    const off = (_req: express.Request, res: express.Response) =>
      res.status(503).json({ error: "Facilities is temporarily unavailable." });
    for (const p of ["/api/facilities", "/mcp", "/oauth", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource"]) app.use(p, off);
    return;
  }
  mountConnector(app);
  app.use("/api/facilities", express.json({ limit: "2mb" }), facilitiesRouter);
}
