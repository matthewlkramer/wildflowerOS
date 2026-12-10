// Mounts the Claude connector: OAuth endpoints at the root (where the MCP spec puts them), the consent
// pages under /oauth, and the MCP endpoint at /mcp. Adapted from Wildflower Wisdom's connector.
//
// Mount it before the app's own body parsers and catch-all page route. Connector requests come from
// Anthropic's servers, so limits are per signed-in user, not per address.

import express, { type Express, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { asSystem } from "../db";
import { SCOPE, oauthPagesRouter, oauthProvider } from "./oauth";
import { buildServer, type ConnectorUser } from "./tools";

/** The app's public address. Set APP_BASE_URL in each environment; Replit's domain is the fallback. */
export function appBaseUrl(): string {
  const explicit = process.env.APP_BASE_URL?.replace(/\/$/, "");
  if (explicit) return explicit;
  const domain = process.env.REPLIT_DOMAINS?.split(",")[0];
  return domain ? `https://${domain}` : "http://localhost:5000";
}

async function connectorUser(userId: string): Promise<ConnectorUser | null> {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return null;
  const [u] = await asSystem((q) => q(
    `SELECT u.id, lower(u.email) AS email,
            EXISTS (SELECT 1 FROM platform_identities i WHERE i.user_id = u.id AND i.email_verified AND i.hosted_domain = 'wildflowerschools.org') AS is_staff
       FROM users u WHERE u.id = $1`, [userId]));
  return u ? { id: u.id, email: u.email, isStaff: u.is_staff } : null;
}

const rpcError = (res: Response, status: number, message: string) => { res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }); };

export function mountConnector(app: Express): void {
  const base = appBaseUrl();
  const issuer = new URL(base);
  const resource = new URL("/mcp", issuer);
  app.use(["/authorize", "/oauth"], (_req, res, next) => { res.setHeader("Cross-Origin-Opener-Policy", "unsafe-none"); next(); });
  app.use(mcpAuthRouter({
    provider: oauthProvider, issuerUrl: issuer, resourceServerUrl: resource, scopesSupported: [SCOPE], resourceName: "WildflowerOS",
    tokenOptions: { rateLimit: { windowMs: 60_000, limit: 600 } },
    clientRegistrationOptions: { clientSecretExpirySeconds: 0, rateLimit: { windowMs: 3600_000, limit: 300 } },
  }));
  const open = (res: Response) => { res.setHeader("access-control-allow-origin", "*"); res.setHeader("cache-control", "no-store"); return res; };
  app.get("/.well-known/oauth-protected-resource", (_req, res) => { open(res).json({ resource: resource.href, authorization_servers: [issuer.href], scopes_supported: [SCOPE], resource_name: "WildflowerOS" }); });
  app.get("/.well-known/oauth-authorization-server/mcp", (_req, res) => { open(res).json(createOAuthMetadata({ provider: oauthProvider, issuerUrl: issuer, scopesSupported: [SCOPE] })); });
  // Anything else under /.well-known is a plain 404, not the web app's HTML page.
  app.use("/.well-known", (_req, res) => { open(res).status(404).json({ error: "not_found" }); });
  app.use("/oauth", oauthPagesRouter);

  const bearer = requireBearerAuth({ verifier: oauthProvider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) });
  const perUser = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (req) => String((req as Request).auth?.extra?.userId ?? "unknown"), handler: (_req, res) => rpcError(res, 429, "Too many requests. Wait a minute and try again.") });

  // Stateless: a server and transport per request, so autoscaling to zero loses nothing.
  app.post("/mcp", bearer, perUser, express.json({ limit: "1mb" }), async (req: Request, res: Response) => {
    try {
      const user = await connectorUser(String(req.auth?.extra?.userId ?? ""));
      if (!user) { rpcError(res, 401, "This connection is no longer valid. Reconnect WildflowerOS."); return; }
      const server = buildServer(user, base);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("connector request failed:", (e as Error).message);
      if (!res.headersSent) rpcError(res, 500, "WildflowerOS could not handle that request.");
    }
  });
  app.get("/mcp", (_req, res) => { res.setHeader("allow", "POST"); rpcError(res, 405, "Use POST."); });
  app.delete("/mcp", (_req, res) => { res.setHeader("allow", "POST"); rpcError(res, 405, "Use POST."); });
}
