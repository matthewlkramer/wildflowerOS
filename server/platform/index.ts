// The platform base every WildflowerOS module sits on: database rules, Google sign-in, the Claude
// connector, and each module's routes. server/index.ts (or routes.ts) calls setupPlatform(app) once,
// after setupAuth(app) and before the catch-all page route.

import type { Express } from "express";
import express from "express";
import { migratePlatform } from "./db";
import { facilitiesRouter } from "./facilities/routes";
import { mountConnector } from "./mcp";

export async function setupPlatform(app: Express): Promise<void> {
  await migratePlatform();
  mountConnector(app);
  app.use("/api/facilities", express.json({ limit: "2mb" }), facilitiesRouter);
}
