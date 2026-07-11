/**
 * Gmail API routes — handles OAuth 2.0 flow, connection testing, and email sending.
 * Credentials and tokens are persisted as JSON files under .gmail-tester-data/
 * in the workspace root so they survive server restarts.
 *
 * Note: OAuth client credentials (client_id/client_secret) are supplied by the
 * user at runtime via the "Load Credentials" form — they are never hardcoded
 * in source. This keeps the app usable with any Google Cloud project without
 * baking secrets into the codebase.
 */
import { Router, type Request, type Response } from "express";
import { google } from "googleapis";
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import puppeteer, { type Browser, type Page } from "puppeteer";
import { randomUUID } from "crypto";
import os from "os";
import { requireAuth } from "../middlewares/auth.js";

const router: Router = Router();

// All gmail routes require a valid app session — this also ensures req.user is populated
// so we can scope credentials/tokens per user below.
router.use(requireAuth);

// ---------------------------------------------------------------------------
// Puppeteer browser singleton — shared across all PDF requests
// ---------------------------------------------------------------------------

/** Resolve the best available Chromium executable at runtime. */
async function resolveChromiumPath(): Promise<string> {
  // 1. Try puppeteer's bundled Chromium (executablePath may be sync or async depending on version)
  try {
    const bundled = await Promise.resolve(puppeteer.executablePath());
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch { /* ignore */ }
  // 2. Try system chromium from PATH / Nix store
  for (const bin of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
    try {
      const p = execSync(`which ${bin}`, { encoding: "utf8" }).trim();
      if (p && fs.existsSync(p)) return p;
    } catch { /* not found */ }
  }
  throw new Error("No Chromium executable found. Install chromium system package or run puppeteer browser install.");
}

let _browser: Browser | null = null;
let _browserLaunching: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (_browser && _browser.connected) return _browser;
  if (_browserLaunching) return _browserLaunching;

  _browserLaunching = (async () => {
    const executablePath = await resolveChromiumPath();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      timeout: 60000,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-software-rasterizer",
        "--no-zygote",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-default-apps",
        "--mute-audio",
      ],
    });
    browser.on("disconnected", () => {
      _browser = null;
      _browserLaunching = null;
      _clearPagePool();
    });
    const version = await browser.version();
    console.log(`[puppeteer] Browser launched — ${version} at ${executablePath}`);
    _browser = browser;
    _browserLaunching = null;
    return browser;
  })();

  return _browserLaunching;
}

// ---------------------------------------------------------------------------
// Page pool — reuse browser pages across PDF generation calls
// ---------------------------------------------------------------------------

const PAGE_POOL_MAX = 2;
const _idlePages: Page[] = [];
let _activePageCount = 0;
const _pageWaiters: Array<(page: Page) => void> = [];

/** Discard all pooled pages when the browser restarts. */
function _clearPagePool(): void {
  for (const p of _idlePages) p.close().catch(() => {});
  _idlePages.length = 0;
  _activePageCount = 0;
  _pageWaiters.length = 0;
}

async function _setupPage(page: Page): Promise<void> {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const t = req.resourceType();
    if (["document", "stylesheet", "font", "image", "script"].includes(t)) req.continue();
    else req.abort();
  });
}

/** Acquire a pooled page, creating one if capacity allows, or queuing until one is free. */
async function acquirePage(): Promise<Page> {
  if (_idlePages.length > 0) {
    _activePageCount++;
    return _idlePages.shift()!;
  }
  const browser = await getBrowser();
  if (_activePageCount < PAGE_POOL_MAX) {
    _activePageCount++;
    const page = await browser.newPage();
    await _setupPage(page);
    return page;
  }
  return new Promise<Page>((resolve) => {
    _pageWaiters.push((page) => { _activePageCount++; resolve(page); });
  });
}

/** Return a page to the pool (or hand it directly to the next waiter). */
function releasePage(page: Page): void {
  _activePageCount = Math.max(0, _activePageCount - 1);
  if (_pageWaiters.length > 0) {
    const waiter = _pageWaiters.shift()!;
    _activePageCount++;
    waiter(page);
  } else {
    _idlePages.push(page);
  }
}

/**
 * Render HTML → PDF using a pooled page.
 * Returns the PDF buffer plus individual timing measurements.
 */
async function renderHtmlToPdf(html: string): Promise<{ pdfBuffer: Buffer; htmlRenderMs: number; pdfMs: number }> {
  const page = await acquirePage();
  try {
    const t0 = Date.now();
    await page.setContent(html, { waitUntil: "domcontentloaded", timeout: 20_000 });
    const htmlRenderMs = Date.now() - t0;
    const t1 = Date.now();
    const raw = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "15mm", bottom: "15mm", left: "15mm", right: "15mm" },
    });
    const pdfMs = Date.now() - t1;
    return { pdfBuffer: Buffer.from(raw), htmlRenderMs, pdfMs };
  } finally {
    releasePage(page);
  }
}

// ---------------------------------------------------------------------------
// Storage paths — always resolve to workspace root regardless of cwd
// ---------------------------------------------------------------------------

/** Walk up from cwd until we find pnpm-workspace.yaml (workspace root). */
function findWorkspaceRoot(): string {
  let dir = process.cwd();
  while (true) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd(); // reached fs root, fall back
    dir = parent;
  }
}

const STORAGE_DIR = path.join(findWorkspaceRoot(), ".gmail-tester-data");

/** Sanitize a workspace id so it's safe to use as part of a filename. */
function sanitizeWorkspaceId(workspaceId: string): string {
  const cleaned = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleaned) throw new Error("Invalid workspaceId");
  return cleaned;
}

function credentialsFilePath(workspaceId: string): string {
  return path.join(STORAGE_DIR, `credentials-${sanitizeWorkspaceId(workspaceId)}.json`);
}

function tokenFilePath(workspaceId: string): string {
  return path.join(STORAGE_DIR, `token-${sanitizeWorkspaceId(workspaceId)}.json`);
}

// Gmail scopes — send + readonly so we can verify the connection
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
];

// ---------------------------------------------------------------------------
// Log helpers
// ---------------------------------------------------------------------------
type LogLevel = "info" | "success" | "error" | "warning" | "debug";

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
}

function log(level: LogLevel, message: string): LogEntry {
  return { level, message, timestamp: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/** Ensure the storage directory exists. */
function ensureStorageDir() {
  if (!fs.existsSync(STORAGE_DIR)) {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
  }
}

/** Read and parse credentials JSON from disk for a given workspace, or return null. */
function loadCredentials(workspaceId: string): Record<string, unknown> | null {
  try {
    const file = credentialsFilePath(workspaceId);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/** Read and parse stored OAuth token from disk for a given workspace, or return null. */
function loadToken(workspaceId: string): Record<string, unknown> | null {
  try {
    const file = tokenFilePath(workspaceId);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/** Extract and validate workspaceId from a request (query for GET/DELETE, body for POST). */
function getWorkspaceId(req: Request): string | null {
  const raw = (req.body as Record<string, unknown> | undefined)?.workspaceId ?? req.query.workspaceId;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    sanitizeWorkspaceId(raw);
  } catch {
    return null;
  }
  return raw;
}

/**
 * Returns a user-scoped storage key: "u{userId}-w{workspaceId}".
 * Credentials and tokens are stored under this key so that different
 * app users can never read or overwrite each other's data, even if
 * they happen to use the same workspace tab number.
 */
function getStorageKey(req: Request, workspaceId: string): string {
  return `u${req.user!.id}-w${sanitizeWorkspaceId(workspaceId)}`;
}

/**
 * Create a configured Google OAuth2 client from credentials.
 * Supports both "web" and "installed" credential types.
 * Pass redirectUriOverride to use a specific redirect URI instead of redirect_uris[0].
 */
function createOAuth2Client(credentials: Record<string, unknown>, redirectUriOverride?: string) {
  const cfg =
    (credentials.web as Record<string, unknown>) ||
    (credentials.installed as Record<string, unknown>);
  if (!cfg) throw new Error("Invalid credentials: missing 'web' or 'installed' key");
  const { client_id, client_secret, redirect_uris } = cfg as {
    client_id: string;
    client_secret: string;
    redirect_uris: string[];
  };
  const redirectUri = redirectUriOverride ?? redirect_uris[0];
  return new google.auth.OAuth2(client_id, client_secret, redirectUri);
}

/**
 * Return the redirect URI from the credentials file (redirect_uris[0]).
 * This is the value the user explicitly registered in Google Cloud Console,
 * so it will always match — no env-var guessing required.
 */
function getRedirectUri(credentials: Record<string, unknown>): string {
  const cfg =
    (credentials.web as Record<string, unknown>) ||
    (credentials.installed as Record<string, unknown>);
  const uris = cfg?.redirect_uris as string[] | undefined;
  if (!uris?.[0]) throw new Error("No redirect_uri found in credentials");
  return uris[0];
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * POST /api/gmail/credentials
 * Accept the user's Google OAuth credentials JSON and persist it.
 */
router.post("/credentials", (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Received credentials upload request"));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ error: "workspaceId is required", logs });
      return;
    }
    logs.push(log("info", `Workspace: ${workspaceId}`));
    logs.push(log("info", "Validating credentials structure..."));

    const { credentials } = req.body as { credentials?: Record<string, unknown> };
    if (!credentials) {
      logs.push(log("error", "Request body missing 'credentials' field"));
      res.status(400).json({ error: "credentials field is required", logs });
      return;
    }

    const cfg =
      (credentials.web as Record<string, unknown>) ||
      (credentials.installed as Record<string, unknown>);

    if (!cfg) {
      logs.push(log("error", "Invalid format — expected a 'web' or 'installed' key at root"));
      res.status(400).json({ error: "Invalid credentials: missing 'web' or 'installed' key", logs });
      return;
    }

    const { client_id, client_secret, redirect_uris } = cfg as Record<string, unknown>;
    if (!client_id || !client_secret || !redirect_uris) {
      logs.push(log("error", "Missing required fields: client_id, client_secret, redirect_uris"));
      res.status(400).json({ error: "Credentials missing required fields", logs });
      return;
    }

    logs.push(log("info", `Credential type : ${credentials.web ? "web" : "installed"}`));
    logs.push(log("info", `Client ID       : ${String(client_id)}`));
    logs.push(
      log("info", `Redirect URIs   : ${(redirect_uris as string[]).join(", ")}`),
    );

    ensureStorageDir();
    const storageKey = getStorageKey(req, workspaceId);
    const credentialsFile = credentialsFilePath(storageKey);
    fs.writeFileSync(credentialsFile, JSON.stringify(credentials, null, 2), "utf-8");
    logs.push(log("success", `Credentials saved (user-scoped)`));

    res.json({ success: true, message: "Credentials loaded successfully", logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `Unexpected exception: ${e.message}\n${e.stack ?? ""}`));
    res.status(500).json({ error: e.message, logs });
  }
});

/**
 * GET /api/gmail/auth/start
 * Generate a Google OAuth2 consent URL and return it to the frontend.
 */
router.get("/auth/start", (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Initiating OAuth 2.0 authorization flow"));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ error: "workspaceId is required", logs });
      return;
    }
    logs.push(log("info", `Workspace: ${workspaceId}`));

    const credentials = loadCredentials(getStorageKey(req, workspaceId));
    if (!credentials) {
      logs.push(log("error", "No credentials file found on disk"));
      res.status(400).json({ error: "No credentials loaded. Upload credentials first.", logs });
      return;
    }

    const callbackUri = getRedirectUri(credentials);
    const oauth2Client = createOAuth2Client(credentials, callbackUri);
    logs.push(log("info", "OAuth2 client created successfully"));

    logs.push(log("info", `Using redirect URI: ${callbackUri}`));
    logs.push(log("info", `Requesting scopes:`));
    SCOPES.forEach((s) => logs.push(log("info", `  → ${s}`)));

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: "offline", // get refresh_token
      scope: SCOPES,
      prompt: "consent", // always show consent to get fresh refresh_token
      state: workspaceId, // carry workspaceId through the OAuth round-trip
    });

    logs.push(log("info", "Authorization URL generated — awaiting user consent"));
    res.json({ authUrl, logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `Exception: ${e.message}\n${e.stack ?? ""}`));
    res.status(500).json({ error: e.message, logs });
  }
});

/**
 * POST /api/gmail/auth/exchange
 * Called by the frontend /callback page after Google redirects with ?code=
 * Exchanges the authorization code for tokens and persists them.
 */
router.post("/auth/exchange", async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    const { code } = req.body as { code?: string };
    if (!code) {
      logs.push(log("error", "Missing 'code' in request body"));
      res.status(400).json({ success: false, error: "code is required", logs });
      return;
    }

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ success: false, error: "workspaceId is required", logs });
      return;
    }
    logs.push(log("info", `Workspace: ${workspaceId}`));

    logs.push(log("info", "Frontend delivered authorization code — starting token exchange"));

    const storageKey = getStorageKey(req, workspaceId);
    const credentials = loadCredentials(storageKey);
    if (!credentials) {
      logs.push(log("error", "No credentials found on server"));
      res.status(400).json({ success: false, error: "No credentials loaded. Upload credentials first.", logs });
      return;
    }

    // Must use the SAME redirect URI that was used when generating the auth URL
    const callbackUri = getRedirectUri(credentials);
    logs.push(log("info", `Redirect URI used for exchange: ${callbackUri}`));

    const cfg =
      (credentials.web as Record<string, string>) ||
      (credentials.installed as Record<string, string>);

    const tokenEndpoint = cfg.token_uri ?? "https://oauth2.googleapis.com/token";
    const body = new URLSearchParams({
      code,
      client_id: cfg.client_id,
      client_secret: cfg.client_secret,
      redirect_uri: callbackUri,
      grant_type: "authorization_code",
    });

    logs.push(log("info", `POSTing to token endpoint: ${tokenEndpoint}`));

    const rawResp = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const rawJson = (await rawResp.json()) as Record<string, unknown>;

    if (!rawResp.ok || rawJson.error) {
      logs.push(log("error", `Google token endpoint returned ${rawResp.status}: ${JSON.stringify(rawJson)}`));
      throw Object.assign(
        new Error(String(rawJson.error ?? "token_exchange_failed")),
        { response: { status: rawResp.status, data: rawJson } },
      );
    }
    const presentFields = Object.keys(rawJson).join(", ");
    logs.push(log("info", `Google response ${rawResp.status} OK — fields received: ${presentFields}`));

    const tokens = rawJson as {
      access_token?: string;
      refresh_token?: string;
      expiry_date?: number;
      expires_in?: number;
      scope?: string;
      token_type?: string;
    };
    if (tokens.expires_in && !tokens.expiry_date) {
      tokens.expiry_date = Date.now() + tokens.expires_in * 1000;
    }

    logs.push(log("success", "Token exchange succeeded!"));
    logs.push(log("info", `Access token  : ${tokens.access_token ? "obtained ✓" : "not present"}`));
    logs.push(log("info", `Refresh token : ${tokens.refresh_token ? "obtained ✓" : "not present (may already exist)"}`));

    if (tokens.expiry_date) {
      logs.push(log("info", `Access token expires: ${new Date(tokens.expiry_date).toISOString()}`));
    }
    if (tokens.scope) {
      logs.push(log("info", "Granted scopes:"));
      tokens.scope.split(" ").forEach((s) => logs.push(log("info", `  ✓ ${s}`)));
    }

    // Merge with any existing token — preserve refresh_token if new response omits it
    ensureStorageDir();
    const existing = loadToken(storageKey) as Record<string, unknown> | null;
    const merged = { ...(existing ?? {}), ...(tokens as Record<string, unknown>) };
    if (!tokens.refresh_token && existing?.refresh_token) {
      merged.refresh_token = existing.refresh_token;
      logs.push(log("info", "Preserved existing refresh_token (not returned in this exchange)"));
    }

    fs.writeFileSync(tokenFilePath(storageKey), JSON.stringify(merged, null, 2), "utf-8");
    logs.push(log("success", "Token persisted to disk — you are now authenticated."));

    res.json({ success: true, logs });
  } catch (err: unknown) {
    const e = err as Error & { response?: { status: number; data: unknown } };
    logs.push(log("error", `Token exchange failed: ${e.message}`));
    if (e.response) {
      logs.push(log("error", `HTTP ${e.response.status}: ${JSON.stringify(e.response.data, null, 2)}`));
    }
    logs.push(log("error", `Stack trace:\n${e.stack ?? ""}`));
    res.status(500).json({ success: false, error: e.message, logs });
  }
});

/**
 * GET /api/gmail/auth/status
 * Returns whether credentials and a valid token are present.
 */
router.get("/auth/status", (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Checking authentication status..."));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ authenticated: false, hasCredentials: false, email: null, expiresAt: null, error: "workspaceId is required", logs });
      return;
    }

    const storageKey = getStorageKey(req, workspaceId);
    const hasCredentials = fs.existsSync(credentialsFilePath(storageKey));
    logs.push(log(hasCredentials ? "info" : "warning", `Credentials file: ${hasCredentials ? "found" : "not found"}`));

    const token = loadToken(storageKey) as { access_token?: string; expiry_date?: number } | null;
    const hasToken = !!token?.access_token;
    logs.push(log(hasToken ? "info" : "warning", `Token file: ${hasToken ? "found" : "not found"}`));

    let expiresAt: string | null = null;
    if (token?.expiry_date) {
      expiresAt = new Date(token.expiry_date).toISOString();
      const isExpired = token.expiry_date < Date.now();
      logs.push(
        log(
          isExpired ? "warning" : "info",
          `Token expiry: ${expiresAt} (${isExpired ? "EXPIRED — will attempt refresh" : "valid"})`,
        ),
      );
    }

    const authenticated = hasCredentials && hasToken;
    logs.push(log(authenticated ? "success" : "warning", `Status: ${authenticated ? "authenticated" : "not authenticated"}`));

    res.json({ authenticated, hasCredentials, email: null, expiresAt, logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `Exception: ${e.message}\n${e.stack ?? ""}`));
    res.json({ authenticated: false, hasCredentials: false, email: null, expiresAt: null, logs });
  }
});

/**
 * DELETE /api/gmail/auth/logout
 * Removes the stored OAuth token from disk.
 */
router.delete("/auth/logout", (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Processing logout request..."));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ success: false, message: "workspaceId is required", logs });
      return;
    }

    const tokenFile = tokenFilePath(getStorageKey(req, workspaceId));
    if (fs.existsSync(tokenFile)) {
      fs.unlinkSync(tokenFile);
      logs.push(log("success", "Token file deleted from disk"));
    } else {
      logs.push(log("info", "No token file found — already logged out"));
    }

    res.json({ success: true, message: "Logged out successfully", logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `Exception: ${e.message}\n${e.stack ?? ""}`));
    res.json({ success: false, message: e.message, logs });
  }
});

/**
 * GET /api/gmail/token-info
 * Returns the authenticated email address and granted scopes from the stored token.
 */
router.get("/token-info", async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Fetching token information..."));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ error: "workspaceId is required", logs });
      return;
    }

    const storageKey = getStorageKey(req, workspaceId);
    const credentials = loadCredentials(storageKey);
    if (!credentials) {
      logs.push(log("error", "No credentials found on disk"));
      res.status(401).json({ error: "No credentials loaded. Upload credentials first.", logs });
      return;
    }

    const token = loadToken(storageKey);
    if (!token) {
      logs.push(log("error", "No token found on disk — user must authenticate first"));
      res.status(401).json({ error: "Not authenticated. Please sign in first.", logs });
      return;
    }

    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);

    logs.push(log("info", "Calling Google OAuth2 userinfo API..."));

    const oauth2Api = google.oauth2({ version: "v2", auth: oauth2Client });
    const userInfo = await oauth2Api.userinfo.get();

    const email = userInfo.data.email ?? "Unknown";
    logs.push(log("success", `Authenticated email address: ${email}`));

    const tokenData = token as { scope?: string; expiry_date?: number; token_type?: string; refresh_token?: string };
    const scopes = tokenData.scope ? tokenData.scope.split(" ") : [];
    logs.push(log("info", `Granted scopes (${scopes.length}):`));
    scopes.forEach((s) => logs.push(log("info", `  ✓ ${s}`)));

    let expiresAt: string | null = null;
    if (tokenData.expiry_date) {
      expiresAt = new Date(tokenData.expiry_date).toISOString();
      const isExpired = tokenData.expiry_date < Date.now();
      logs.push(log(isExpired ? "warning" : "info", `Token expiry: ${expiresAt} (${isExpired ? "EXPIRED" : "valid"})`));
    }

    logs.push(log("info", `Token type    : ${tokenData.token_type ?? "Bearer"}`));
    logs.push(log("info", `Refresh token : ${tokenData.refresh_token ? "present ✓" : "not present"}`));

    res.json({ email, scopes, expiresAt, tokenType: tokenData.token_type ?? "Bearer", logs });
  } catch (err: unknown) {
    const e = err as Error & { response?: { status: number; data: unknown } };
    logs.push(log("error", `Exception: ${e.message}`));
    if (e.response) {
      logs.push(log("error", `HTTP ${e.response.status}: ${JSON.stringify(e.response.data, null, 2)}`));
    }
    logs.push(log("error", `Stack trace:\n${e.stack ?? ""}`));
    res.status(401).json({ error: e.message, logs });
  }
});

/**
 * GET /api/gmail/test
 * Verifies Gmail API access by fetching the authenticated user's profile.
 */
router.get("/test", async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  try {
    logs.push(log("info", "Starting Gmail API connection test..."));

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.json({ success: false, message: "workspaceId is required", logs });
      return;
    }

    const storageKey = getStorageKey(req, workspaceId);
    const credentials = loadCredentials(storageKey);
    if (!credentials) {
      logs.push(log("error", "No credentials found"));
      res.json({ success: false, message: "No credentials loaded. Upload credentials first.", logs });
      return;
    }

    const token = loadToken(storageKey);
    if (!token) {
      logs.push(log("error", "No token found — user must authenticate first"));
      res.json({ success: false, message: "Not authenticated. Please sign in first.", logs });
      return;
    }

    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);

    logs.push(log("info", "Gmail API request: GET /gmail/v1/users/me/profile"));

    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const profileRes = await gmail.users.getProfile({ userId: "me" });

    logs.push(log("info", `HTTP Status: ${profileRes.status}`));

    const email = profileRes.data.emailAddress ?? "Unknown";
    const messagesTotal = profileRes.data.messagesTotal ?? null;

    logs.push(log("success", "Gmail API connection test PASSED"));
    logs.push(log("info", `Authenticated as: ${email}`));
    if (messagesTotal !== null) {
      logs.push(log("info", `Total messages in mailbox: ${messagesTotal.toLocaleString()}`));
    }

    res.json({ success: true, message: "Gmail API connection successful", details: { email, messagesTotal }, logs });
  } catch (err: unknown) {
    const e = err as Error & { response?: { status: number; statusText: string; data: unknown } };
    logs.push(log("error", `Connection test FAILED: ${e.message}`));
    if (e.response) {
      logs.push(log("error", `HTTP Status: ${e.response.status} ${e.response.statusText}`));
      logs.push(log("error", `Full error response (JSON):\n${JSON.stringify(e.response.data, null, 2)}`));
    }
    logs.push(log("error", `Full exception traceback:\n${e.stack ?? ""}`));
    res.json({ success: false, message: `Connection failed: ${e.message}`, logs });
  }
});

/**
 * POST /api/gmail/send
 * Builds a MIME email and sends it via the Gmail API users.messages.send endpoint.
 */
router.post("/send", async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  let httpStatus = 500;

  try {
    logs.push(log("info", "Preparing Gmail API send request..."));

    const { from, displayName, to, subject, body, attachmentBase64, attachmentFilename } = req.body as {
      from?: string;
      displayName?: string;
      to?: string;
      subject?: string;
      body?: string;
      attachmentBase64?: string;
      attachmentFilename?: string;
    };

    const missing = ["from", "to", "subject", "body"].filter((k) => !req.body[k]);
    if (missing.length) {
      logs.push(log("error", `Missing required fields: ${missing.join(", ")}`));
      res.status(400).json({ error: `Missing fields: ${missing.join(", ")}`, logs });
      return;
    }

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) {
      logs.push(log("error", "Missing or invalid 'workspaceId'"));
      res.status(400).json({ error: "workspaceId is required", logs });
      return;
    }

    const fromHeader = displayName ? `"${displayName.replace(/"/g, "'")}" <${from}>` : from;

    logs.push(log("info", `From    : ${fromHeader}`));
    logs.push(log("info", `To      : ${to}`));
    logs.push(log("info", `Subject : ${subject}`));
    logs.push(log("info", `Body    : ${body!.length} characters`));
    if (attachmentBase64) {
      logs.push(log("info", `Attachment: ${attachmentFilename || "document.pdf"} (${attachmentBase64.length} base64 chars)`));
    }

    const storageKey = getStorageKey(req, workspaceId);
    const credentials = loadCredentials(storageKey);
    if (!credentials) {
      logs.push(log("error", "No credentials found on disk"));
      res.status(401).json({ error: "No credentials loaded. Upload credentials first.", logs });
      return;
    }

    const token = loadToken(storageKey);
    if (!token) {
      logs.push(log("error", "No token found — please authenticate first"));
      res.status(401).json({ error: "Not authenticated. Please sign in first.", logs });
      return;
    }

    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);

    logs.push(log("info", "Building RFC 2822 MIME message..."));

    let mime: string;
    if (attachmentBase64) {
      const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const filename = attachmentFilename || "document.pdf";
      const cleanBase64 = attachmentBase64.replace(/^data:.*;base64,/, "");
      const wrappedBase64 = cleanBase64.match(/.{1,76}/g)?.join("\r\n") ?? cleanBase64;
      mime = [
        `MIME-Version: 1.0`,
        `From: ${fromHeader}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        ``,
        `--${boundary}`,
        `Content-Type: text/plain; charset=utf-8`,
        ``,
        body,
        ``,
        `--${boundary}`,
        `Content-Type: application/pdf; name="${filename}"`,
        `Content-Disposition: attachment; filename="${filename}"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        wrappedBase64,
        ``,
        `--${boundary}--`,
      ].join("\r\n");
      logs.push(log("info", `Attached ${filename} as multipart/mixed part`));
    } else {
      mime = [
        `MIME-Version: 1.0`,
        `From: ${fromHeader}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Content-Type: text/plain; charset=utf-8`,
        ``,
        body,
      ].join("\r\n");
    }

    const raw = Buffer.from(mime)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    logs.push(log("info", `MIME message base64url-encoded (${raw.length} chars)`));
    logs.push(log("info", "Calling Gmail API: POST /gmail/v1/users/me/messages/send"));

    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const response = await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw },
    });

    httpStatus = response.status;
    logs.push(log("info", `HTTP Status: ${response.status}`));
    logs.push(log("success", "Email sent successfully!"));
    logs.push(log("info", `Gmail Message ID : ${response.data.id}`));
    logs.push(log("info", `Thread ID        : ${response.data.threadId}`));

    res.json({ success: true, messageId: response.data.id ?? null, httpStatus, logs });
  } catch (err: unknown) {
    const e = err as Error & { response?: { status: number; statusText: string; data: unknown } };
    logs.push(log("error", `Send request FAILED: ${e.message}`));

    if (e.response) {
      httpStatus = e.response.status;
      logs.push(log("error", `HTTP Status: ${e.response.status} ${e.response.statusText}`));
      logs.push(log("error", `Complete JSON error response from Gmail API:\n${JSON.stringify(e.response.data, null, 2)}`));
    }

    logs.push(log("error", `Full exception traceback:\n${e.stack ?? e.message}`));

    res.status(httpStatus >= 400 ? httpStatus : 500).json({
      success: false,
      messageId: null,
      httpStatus,
      logs,
    });
  }
});

/**
 * POST /api/gmail/generate-pdf
 * Converts an HTML string to a pixel-perfect PDF using Puppeteer + Chromium.
 * Uses the shared page pool so the browser is never restarted between calls.
 */
router.post("/generate-pdf", async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  const t0 = Date.now();
  try {
    const { html } = req.body as { html?: string };
    if (!html || !html.trim()) {
      logs.push(log("error", "Missing 'html' field in request body"));
      res.status(400).json({ error: "html is required", logs });
      return;
    }

    logs.push(log("info", `Generating PDF from HTML (${html.length} chars) via Chromium...`));

    const { pdfBuffer, htmlRenderMs, pdfMs } = await renderHtmlToPdf(html);

    const base64 = pdfBuffer.toString("base64");
    const elapsed = Date.now() - t0;
    logs.push(log("info", `HTML rendered in ${htmlRenderMs}ms, PDF in ${pdfMs}ms`));
    logs.push(log("success", `PDF generated — ${pdfBuffer.length} bytes in ${elapsed}ms total`));
    res.json({ success: true, base64, logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `PDF generation failed: ${e.message}`));
    res.status(500).json({ success: false, error: e.message, logs });
  }
});

// ---------------------------------------------------------------------------
// Campaign system — Stage 1: prepare all PDFs, Stage 2: send all emails
// ---------------------------------------------------------------------------

// ── Tag helpers (server-side equivalents of the frontend functions) ──────────

function _randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
const _LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function _randomInvoice(): string {
  const d = (n: number) => String(_randomInt(0, Math.pow(10, n) - 1)).padStart(n, "0");
  const l = Array.from({ length: 4 }, () => _LETTERS[_randomInt(0, 25)]).join("");
  return `${d(5)}-${l}-${d(4)}`;
}
function _randomNumberTag(): string {
  const len = _randomInt(12, 15);
  return String(_randomInt(1, 9)) + Array.from({ length: len - 1 }, () => String(_randomInt(0, 9))).join("");
}
function _randomAmount(): string {
  return `${_randomInt(200, 899)}.${String(_randomInt(0, 99)).padStart(2, "0")}`;
}
function _capitalize(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}
function _applyTags(text: string, vars: Record<string, string>): string {
  let out = text;
  for (const [k, v] of Object.entries(vars)) out = out.split(`#${k}#`).join(v);
  return out;
}

// ── Campaign types & in-memory store ─────────────────────────────────────────

type CampaignStage = "preparing" | "sending" | "done";

interface CampaignRecipient {
  index: number;
  email: string;
  name: string;
  vars: Record<string, string>;
  resolvedBody: string;
  resolvedSubject: string;
  resolvedDisplayName: string;
  pdfPath: string | null;
  pdfStatus: "pending" | "done" | "failed";
  sendStatus: "pending" | "sent" | "failed";
  diag: { tagMs?: number; htmlRenderMs?: number; pdfMs?: number; sendMs?: number };
}

interface Campaign {
  id: string;
  workspaceId: string;
  storageKey: string;   // user-scoped: "u{userId}-w{workspaceId}"
  stage: CampaignStage;
  recipients: CampaignRecipient[];
  prepDone: number;
  prepFailed: number;
  sendDone: number;
  sendFailed: number;
  logs: LogEntry[];
  sseListeners: Set<(chunk: string) => void>;
  tmpDir: string;
  pdfHtml: string;
  from: string;
}

const _campaigns = new Map<string, Campaign>();

function _ssePush(campaign: Campaign, event: Record<string, unknown>): void {
  const chunk = `data: ${JSON.stringify(event)}\n\n`;
  campaign.sseListeners.forEach((fn) => fn(chunk));
}

function _campaignLog(campaign: Campaign, level: LogLevel, message: string): void {
  const entry = log(level, message);
  campaign.logs.push(entry);
  _ssePush(campaign, { type: "log", ...entry });
}

// ── Background campaign runner ────────────────────────────────────────────────

const PDF_RETRY_MAX = 2;

async function runCampaign(campaign: Campaign): Promise<void> {
  const total = campaign.recipients.length;
  const hasPdf = campaign.pdfHtml.trim().length > 0;

  _campaignLog(campaign, "info", `Campaign started — ${total} recipient(s), PDF attachment: ${hasPdf ? "yes" : "no"}`);
  _ssePush(campaign, { type: "stage", stage: "preparing", total });

  // ── Stage 1: Prepare attachments ─────────────────────────────────────────
  if (hasPdf) {
    _campaignLog(campaign, "info", "Stage 1: Preparing attachments…");
    const browserT0 = Date.now();
    await getBrowser(); // warm up / ensure the browser is alive before the loop
    _campaignLog(campaign, "info", `Browser ready in ${Date.now() - browserT0}ms`);

    for (const recipient of campaign.recipients) {
      let succeeded = false;
      for (let attempt = 0; attempt <= PDF_RETRY_MAX; attempt++) {
        try {
          const tagT0 = Date.now();
          const html = _applyTags(campaign.pdfHtml, recipient.vars);
          recipient.diag.tagMs = Date.now() - tagT0;

          const { pdfBuffer, htmlRenderMs, pdfMs } = await renderHtmlToPdf(html);
          recipient.diag.htmlRenderMs = htmlRenderMs;
          recipient.diag.pdfMs = pdfMs;

          const pdfPath = path.join(campaign.tmpDir, `pdf-${recipient.index}.pdf`);
          fs.writeFileSync(pdfPath, pdfBuffer);
          recipient.pdfPath = pdfPath;
          recipient.pdfStatus = "done";
          succeeded = true;
          break;
        } catch (err) {
          const msg = (err as Error).message;
          if (attempt < PDF_RETRY_MAX) {
            _campaignLog(campaign, "warning",
              `[${recipient.index + 1}/${total}] PDF attempt ${attempt + 1} failed for ${recipient.email} — retrying… ${msg}`);
          } else {
            _campaignLog(campaign, "error",
              `[${recipient.index + 1}/${total}] PDF permanently failed for ${recipient.email}: ${msg}`);
            recipient.pdfStatus = "failed";
            campaign.prepFailed++;
          }
        }
      }
      if (succeeded) {
        campaign.prepDone++;
        _campaignLog(campaign, "info",
          `[${campaign.prepDone + campaign.prepFailed}/${total}] PDF ready: ${recipient.email} ` +
          `(tag: ${recipient.diag.tagMs}ms, render: ${recipient.diag.htmlRenderMs}ms, pdf: ${recipient.diag.pdfMs}ms)`);
      }
      _ssePush(campaign, { type: "prep_progress", done: campaign.prepDone, failed: campaign.prepFailed, total });
    }

    _campaignLog(campaign, campaign.prepFailed === 0 ? "success" : "warning",
      `Stage 1 complete — ${campaign.prepDone} PDFs ready, ${campaign.prepFailed} failed`);
  } else {
    // No PDF template — skip preparation stage instantly
    campaign.prepDone = total;
    for (const r of campaign.recipients) r.pdfStatus = "done";
    _ssePush(campaign, { type: "prep_progress", done: total, failed: 0, total });
    _campaignLog(campaign, "info", "No PDF attachment — skipping preparation stage");
  }

  // ── Stage 2: Send emails ──────────────────────────────────────────────────
  campaign.stage = "sending";
  _ssePush(campaign, { type: "stage", stage: "sending", total });
  _campaignLog(campaign, "info", "Stage 2: Sending emails…");

  const credentials = loadCredentials(campaign.storageKey);
  if (!credentials) throw new Error("No credentials found — upload credentials first");
  const token = loadToken(campaign.storageKey);
  if (!token) throw new Error("Not authenticated — sign in with Google first");

  const oauth2Client = createOAuth2Client(credentials);
  oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);
  const gmailApi = google.gmail({ version: "v1", auth: oauth2Client });

  for (const recipient of campaign.recipients) {
    try {
      let attachmentBase64: string | undefined;
      if (hasPdf && recipient.pdfStatus === "done" && recipient.pdfPath) {
        attachmentBase64 = fs.readFileSync(recipient.pdfPath).toString("base64");
      }

      const fromHeader = recipient.resolvedDisplayName
        ? `"${recipient.resolvedDisplayName.replace(/"/g, "'")}" <${campaign.from}>`
        : campaign.from;

      let mime: string;
      if (attachmentBase64) {
        const boundary = `boundary_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const filename = "document.pdf";
        const wrapped = attachmentBase64.match(/.{1,76}/g)?.join("\r\n") ?? attachmentBase64;
        mime = [
          "MIME-Version: 1.0",
          `From: ${fromHeader}`,
          `To: ${recipient.email}`,
          `Subject: ${recipient.resolvedSubject}`,
          `Content-Type: multipart/mixed; boundary="${boundary}"`,
          "",
          `--${boundary}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          recipient.resolvedBody,
          "",
          `--${boundary}`,
          `Content-Type: application/pdf; name="${filename}"`,
          `Content-Disposition: attachment; filename="${filename}"`,
          "Content-Transfer-Encoding: base64",
          "",
          wrapped,
          "",
          `--${boundary}--`,
        ].join("\r\n");
      } else {
        mime = [
          "MIME-Version: 1.0",
          `From: ${fromHeader}`,
          `To: ${recipient.email}`,
          `Subject: ${recipient.resolvedSubject}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          recipient.resolvedBody,
        ].join("\r\n");
      }

      const raw = Buffer.from(mime).toString("base64")
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

      const sendT0 = Date.now();
      const response = await gmailApi.users.messages.send({ userId: "me", requestBody: { raw } });
      recipient.diag.sendMs = Date.now() - sendT0;
      recipient.sendStatus = "sent";
      campaign.sendDone++;

      _campaignLog(campaign, "success",
        `[${campaign.sendDone + campaign.sendFailed}/${total}] Sent → ${recipient.email} ` +
        `(${recipient.diag.sendMs}ms) ID: ${response.data.id}`);

      // Delete temp PDF immediately after sending to free disk space
      if (recipient.pdfPath && fs.existsSync(recipient.pdfPath)) {
        fs.unlinkSync(recipient.pdfPath);
        recipient.pdfPath = null;
      }
    } catch (err) {
      recipient.sendStatus = "failed";
      campaign.sendFailed++;
      _campaignLog(campaign, "error",
        `[${campaign.sendDone + campaign.sendFailed}/${total}] Failed → ${recipient.email}: ${(err as Error).message}`);
    }
    _ssePush(campaign, { type: "send_progress", done: campaign.sendDone, failed: campaign.sendFailed, total });
  }

  // ── Cleanup & completion ──────────────────────────────────────────────────
  campaign.stage = "done";
  try {
    if (fs.existsSync(campaign.tmpDir)) fs.rmSync(campaign.tmpDir, { recursive: true, force: true });
  } catch { /* ignore */ }

  _campaignLog(campaign, campaign.sendFailed === 0 ? "success" : "warning",
    `Campaign complete — sent: ${campaign.sendDone}, failed: ${campaign.sendFailed}, PDF errors: ${campaign.prepFailed}`);

  _ssePush(campaign, {
    type: "done",
    sendDone: campaign.sendDone,
    sendFailed: campaign.sendFailed,
    prepFailed: campaign.prepFailed,
    total,
  });

  // Evict from memory after 10 minutes
  setTimeout(() => _campaigns.delete(campaign.id), 10 * 60 * 1000);
}

// ── Routes ────────────────────────────────────────────────────────────────────

/**
 * POST /api/gmail/campaign/start
 * Validates the request, resolves all per-recipient tag values up-front,
 * starts the background campaign job, and returns a campaignId.
 */
router.post("/campaign/start", async (req: Request, res: Response) => {
  try {
    const {
      from,
      senderDisplayName,
      subject,
      body: bodyTemplate,
      bodyLines,
      perRecipientBody,
      pdfHtml,
      recipients: rawRecipients,
    } = req.body as {
      from?: string;
      senderDisplayName?: string;
      subject?: string;
      body?: string;
      bodyLines?: string[];
      perRecipientBody?: Record<string, string>;
      pdfHtml?: string;
      recipients?: Array<{ email: string; name?: string }>;
    };

    const workspaceId = getWorkspaceId(req);
    if (!workspaceId) { res.status(400).json({ error: "workspaceId is required" }); return; }
    if (!from?.trim()) { res.status(400).json({ error: "from is required" }); return; }
    if (!subject?.trim()) { res.status(400).json({ error: "subject is required" }); return; }
    if (!rawRecipients?.length) { res.status(400).json({ error: "recipients array is required" }); return; }

    const storageKey = getStorageKey(req, workspaceId);
    const id = randomUUID();
    const tmpDir = path.join(os.tmpdir(), `campaign-${id}`);
    if (pdfHtml?.trim()) fs.mkdirSync(tmpDir, { recursive: true });

    // Resolve per-recipient data (vars + body/subject) once at start time
    let lineIndex = 0;
    const recipients: CampaignRecipient[] = rawRecipients.map((r, i) => {
      const email = r.email.trim();
      const name = r.name?.trim() || _capitalize(email.split("@")[0] ?? "User");
      const vars: Record<string, string> = {
        EMAIL: email,
        NAME: name,
        INVOICE: _randomInvoice(),
        NUMBER: _randomNumberTag(),
        AMOUNT: _randomAmount(),
      };
      const bodyOverride = (perRecipientBody ?? {})[email.toLowerCase()];
      let baseBody = bodyTemplate ?? "";
      if (!bodyOverride && bodyLines?.length) {
        baseBody = bodyLines[lineIndex % bodyLines.length];
        lineIndex++;
      }
      return {
        index: i,
        email,
        name,
        vars,
        resolvedBody: _applyTags(bodyOverride ?? baseBody, vars),
        resolvedSubject: _applyTags(subject, vars),
        resolvedDisplayName: _applyTags(senderDisplayName ?? "", vars),
        pdfPath: null,
        pdfStatus: "pending" as const,
        sendStatus: "pending" as const,
        diag: {},
      };
    });

    const campaign: Campaign = {
      id, workspaceId, storageKey, stage: "preparing", recipients,
      prepDone: 0, prepFailed: 0, sendDone: 0, sendFailed: 0,
      logs: [], sseListeners: new Set(), tmpDir, pdfHtml: pdfHtml ?? "", from,
    };

    _campaigns.set(id, campaign);

    // Fire-and-forget — errors are surfaced through the SSE stream
    runCampaign(campaign).catch((err: unknown) => {
      const msg = (err as Error).message;
      console.error(`[campaign ${id}] Fatal:`, msg);
      _campaignLog(campaign, "error", `Fatal error: ${msg}`);
      campaign.stage = "done";
      _ssePush(campaign, {
        type: "done", error: msg,
        sendDone: campaign.sendDone, sendFailed: campaign.sendFailed,
        prepFailed: campaign.prepFailed, total: campaign.recipients.length,
      });
    });

    res.json({ campaignId: id });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * GET /api/gmail/campaign/:id/stream
 * SSE stream — emits: state, stage, prep_progress, send_progress, log, done.
 * Reconnecting clients receive the current state and last 30 log entries immediately.
 */
router.get("/campaign/:id/stream", (req: Request, res: Response) => {
  const campaign = _campaigns.get(String(req.params.id));
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // Emit current state so the client can hydrate immediately
  res.write(`data: ${JSON.stringify({
    type: "state",
    stage: campaign.stage,
    total: campaign.recipients.length,
    prepDone: campaign.prepDone,
    prepFailed: campaign.prepFailed,
    sendDone: campaign.sendDone,
    sendFailed: campaign.sendFailed,
  })}\n\n`);

  // Replay recent logs for late-joining clients
  campaign.logs.slice(-30).forEach((entry) => {
    res.write(`data: ${JSON.stringify({ type: "log", ...entry })}\n\n`);
  });

  const listener = (chunk: string) => res.write(chunk);
  campaign.sseListeners.add(listener);
  req.on("close", () => campaign.sseListeners.delete(listener));
});

export default router;
