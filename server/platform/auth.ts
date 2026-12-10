// Google sign-in for WildflowerOS. Replaces server/replitAuth.ts and keeps its exports
// (getSession, setupAuth, isAuthenticated) and the req.user shape the existing routes read
// (req.user.dbUserId, req.user.claims.email), so the rest of the app is unchanged.
//
// Anyone with a Google account can sign in and becomes a user; no preapproval. Most teacher leaders use
// their school's Google account, not @wildflowerschools.org. A verified wildflowerschools.org account
// (Google's signed "hd" claim) is recorded as Foundation staff in platform_identities.
//
// Needs secrets GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, and SESSION_SECRET (already set).
// The Google OAuth client must allow https://<each domain>/api/auth/google/callback as a redirect URI.

import { randomBytes } from "node:crypto";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import session from "express-session";
import connectPg from "connect-pg-simple";
import passport from "passport";
import { OAuth2Client } from "google-auth-library";
import { storage } from "../storage";
import { asSystem } from "./db";

export interface SessionUser {
  dbUserId: string;
  claims: { sub: string; email: string; first_name?: string; last_name?: string; profile_image_url?: string };
  expires_at: number;
  isStaff: boolean;
}

const SESSION_DAYS = 30;
const isProd = process.env.NODE_ENV === "production";

export function getSession() {
  const ttl = SESSION_DAYS * 86400_000;
  const pgStore = connectPg(session);
  return session({
    secret: process.env.SESSION_SECRET!,
    store: new pgStore({ conString: process.env.DATABASE_URL, createTableIfMissing: false, ttl: ttl / 1000, tableName: "sessions" }),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: true, sameSite: "lax", maxAge: ttl },
  });
}

export function googleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}
function callbackUrl(req: Request) {
  return `https://${req.hostname}/api/auth/google/callback`;
}
function client(req: Request) {
  return new OAuth2Client({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: callbackUrl(req) });
}
const safeNext = (n: unknown) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") ? n : "/");

/** Find or create the app user for a verified Google identity, and record the identity. */
export async function upsertGoogleUser(p: { sub: string; email: string; emailVerified: boolean; hd?: string | null; name?: string; givenName?: string; familyName?: string; picture?: string }): Promise<SessionUser> {
  const email = p.email.toLowerCase();
  const profile = { email, firstName: p.givenName ?? null, lastName: p.familyName ?? null, profileImageUrl: p.picture ?? null } as any;
  // Same lookup the Replit sign-in used: by email, so people who signed in before keep their account and roles.
  const existing = await storage.getUserByEmail(email);
  const user = existing
    ? (await storage.updateUser(existing.id, profile), existing)
    : await storage.upsertUser(profile);
  const hd = p.hd ? p.hd.toLowerCase() : null;
  await asSystem((q) => q(
    `INSERT INTO platform_identities(provider, subject, user_id, email, email_verified, hosted_domain, name, last_login_at)
     VALUES ('google', $1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (provider, subject) DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email,
       email_verified = EXCLUDED.email_verified, hosted_domain = EXCLUDED.hosted_domain, name = EXCLUDED.name, last_login_at = now()`,
    [p.sub, user.id, email, p.emailVerified, hd, p.name ?? null],
  ));
  return {
    dbUserId: user.id,
    claims: { sub: p.sub, email, first_name: p.givenName, last_name: p.familyName, profile_image_url: p.picture },
    expires_at: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400,
    isStaff: p.emailVerified && hd === "wildflowerschools.org",
  };
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());
  passport.serializeUser((user: Express.User, cb) => cb(null, user));
  passport.deserializeUser((user: Express.User, cb) => cb(null, user));

  const login = (req: Request, res: Response, next: NextFunction, user: SessionUser, to: string) =>
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.login(user, (e) => (e ? next(e) : res.redirect(to)));
    });

  // Start Google sign-in. ?next=/path returns there afterwards.
  app.get("/api/login", (req, res) => {
    if (!googleConfigured()) { res.status(503).send("Google sign-in is not set up yet (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)."); return; }
    const state = randomBytes(16).toString("base64url");
    (req.session as any).oauthState = { state, next: safeNext(req.query.next) };
    req.session.save(() => {
      res.redirect(client(req).generateAuthUrl({ scope: ["openid", "email", "profile"], state, prompt: "select_account", access_type: "online" }));
    });
  });

  app.get("/api/auth/google/callback", async (req, res, next) => {
    try {
      const saved = (req.session as any).oauthState as { state: string; next: string } | undefined;
      delete (req.session as any).oauthState;
      const { code, state, error } = req.query as Record<string, string | undefined>;
      if (error) { res.redirect(`/facilities?auth_error=${encodeURIComponent(error)}`); return; }
      if (!code || !state || !saved || state !== saved.state) { res.status(400).send("Sign-in expired or did not match. Please try again."); return; }
      const c = client(req);
      const { tokens } = await c.getToken(code);
      if (!tokens.id_token) { res.status(400).send("Google did not return an identity token."); return; }
      const ticket = await c.verifyIdToken({ idToken: tokens.id_token, audience: process.env.GOOGLE_CLIENT_ID });
      const p = ticket.getPayload();
      if (!p?.sub || !p.email || !p.email_verified) { res.status(400).send("That Google account's email could not be verified."); return; }
      const user = await upsertGoogleUser({ sub: p.sub, email: p.email, emailVerified: true, hd: p.hd, name: p.name, givenName: p.given_name, familyName: p.family_name, picture: p.picture });
      login(req, res, next, user, saved.next);
    } catch (e) { next(e); }
  });

  // Development only, for testing without Google: /api/auth/dev?email=someone@school.org
  app.get("/api/auth/dev", async (req, res, next) => {
    if (isProd || process.env.DEV_LOGIN_ENABLED !== "1") { res.status(404).send("Not found"); return; }
    try {
      const email = String(req.query.email ?? "dev.tl@example-school.org").toLowerCase();
      const user = await upsertGoogleUser({ sub: `dev:${email}`, email, emailVerified: true, hd: email.split("@")[1] ?? null, givenName: email.split("@")[0] });
      login(req, res, next, user, safeNext(req.query.next));
    } catch (e) { next(e); }
  });

  const logout = (req: Request, res: Response) => req.logout(() => req.session.destroy(() => { res.clearCookie("connect.sid"); res.redirect("/facilities"); }));
  app.get("/api/logout", logout);
  app.post("/api/logout", logout);

  app.get("/api/auth/config", (_req, res) => res.json({ google: googleConfigured(), devLogin: !isProd && process.env.DEV_LOGIN_ENABLED === "1" }));
}

export const isAuthenticated: RequestHandler = (req, res, next) => {
  const user = req.user as SessionUser | undefined;
  if (!req.isAuthenticated() || !user?.dbUserId) { res.status(401).json({ message: "Unauthorized" }); return; }
  next();
};

export function currentUser(req: Request): SessionUser | null {
  const u = req.user as SessionUser | undefined;
  return req.isAuthenticated?.() && u?.dbUserId ? u : null;
}
