// The platform base every WildflowerOS module sits on: database rules, sign-in, the Claude
// connector, and each module's routes. server/index.ts (or routes.ts) calls setupPlatform(app) once,
// after setupAuth(app) and before the catch-all page route.

import type { Express, NextFunction, Request, Response } from "express";
import express from "express";
import { migratePlatform } from "./db";
import { facilitiesRouter } from "./facilities/routes";
import { mountConnector } from "./mcp";

let ready = false;
/** True once the database rules are in place. Until then facilities and the connector answer 503. */
export const platformReady = () => ready;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Keep trying the database setup until it works: a slow or busy database at startup must not leave facilities off. */
async function prepare(): Promise<void> {
  for (let attempt = 1; !ready; attempt++) {
    try {
      await migratePlatform();
      ready = true;
      if (attempt > 1) console.log(`[platform] database setup succeeded on attempt ${attempt}; facilities and the Claude connector are on`);
    } catch (err) {
      console.error(`[platform] database setup failed (attempt ${attempt}); facilities and the Claude connector are off until it succeeds:`, err);
      await wait(Math.min(60_000, 5_000 * attempt));
    }
  }
}

export async function setupPlatform(app: Express): Promise<void> {
  // Fail closed for facilities and the connector only: the rest of the site keeps running, and these
  // paths answer 503 until the database rules are confirmed in place.
  const gate = (_req: Request, res: Response, next: NextFunction) => {
    if (ready) { next(); return; }
    res.status(503).set("Retry-After", "15").json({ message: "Facilities is starting up. Try again in a minute." });
  };
  for (const p of ["/api/facilities", "/mcp", "/oauth"]) app.use(p, gate);
  mountConnector(app);
  app.use("/api/facilities", express.json({ limit: "2mb" }), facilitiesRouter);
  // Wait briefly so a normal start is ready before the first request, but never hold the whole site up.
  const done = prepare();
  await Promise.race([done, wait(20_000)]);
}
