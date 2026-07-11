# Troubleshooting Guide

Every error solved in this project is documented here. Use this as the first reference when an issue recurs.

---

## Issue Template

When adding a new entry, use this format:

```
### [Short title]
**Date first encountered:** YYYY-MM-DD
**Symptoms:** What the user/logs showed
**Error message:** Exact log or UI text
**Root cause:** Why it happened
**Solution:** What was changed and why it fixes it
**Files changed:** List of files
**Prevention:** How to avoid this in future
```

---

## Puppeteer / Chromium

---

### Chromium WS endpoint timeout on launch
**Date first encountered:** 2026-07-11

**Symptoms:**
- Campaigns fail immediately with a fatal error
- No PDFs generated
- Error appears almost simultaneously with campaign start

**Error message:**
```
[campaign xxx] Fatal: Timed out after 30000 ms while waiting for the WS endpoint URL to appear in stdout!
```

**Root cause:**
The `--single-process` Chromium flag was included in the launch arguments. This flag forces all Chrome renderer processes into the same process, which breaks Puppeteer's WebSocket communication channel. Puppeteer opens a WebSocket to Chrome's DevTools Protocol — `--single-process` prevents the WS server from starting within the timeout window.

Additionally, the default Puppeteer launch timeout of 30 seconds was too short for the Replit environment under load.

**Solution:**
1. Removed `--single-process` from launch args
2. Added `--no-zygote` as the correct containerized alternative
3. Raised launch timeout from default 30s to 60s
4. Added additional lightweight flags: `--disable-extensions`, `--disable-background-networking`, `--disable-default-apps`, `--mute-audio`

**Files changed:**
- `artifacts/api-server/src/routes/gmail.ts` — `getBrowser()` function, launch args

**Prevention:**
Never add `--single-process` to Puppeteer launch args. Use `--no-zygote` instead for containerized single-process behavior.

---

### `waitUntil: "networkidle0"` error in Puppeteer v25+
**Date first encountered:** 2026-07-10

**Symptoms:**
- PDF generation throws an error immediately
- Page content never loads

**Error message:**
```
Error: unsupported waitUntil option: networkidle0
```

**Root cause:**
Puppeteer v25 removed the `"networkidle0"` waitUntil option. Only `"load"`, `"domcontentloaded"`, and `"networkidle2"` are supported.

**Solution:**
Changed `waitUntil: "networkidle0"` to `waitUntil: "domcontentloaded"` in `page.setContent()`. This is appropriate because HTML templates are self-contained — there are no external network resources to wait for.

**Files changed:**
- `artifacts/api-server/src/routes/gmail.ts` — `renderHtmlToPdf()` function

**Prevention:**
When upgrading Puppeteer, check for breaking changes in `waitUntil` options. `"domcontentloaded"` is the safest default for self-contained HTML.

---

### `puppeteer.executablePath()` is async in v25
**Date first encountered:** 2026-07-10

**Symptoms:**
- `executablePath()` returns a Promise, not a string
- Browser never launches (promise not awaited)

**Root cause:**
Puppeteer v25 changed `executablePath()` from a synchronous function to an async one that returns a Promise.

**Solution:**
Wrapped with `await Promise.resolve(puppeteer.executablePath())` — this works whether the function is sync or async (handles both old and new versions gracefully).

**Files changed:**
- `artifacts/api-server/src/routes/gmail.ts` — `resolveChromiumPath()`

**Prevention:**
When using Puppeteer APIs that may have changed, wrap sync-looking calls in `await Promise.resolve()` as a defensive pattern.

---

## Authentication

---

### SSE campaign stream returns 401
**Date first encountered:** 2026-07-11

**Symptoms:**
- Campaign starts successfully (200 response)
- SSE stream immediately returns 401
- No progress events reach the frontend
- Campaign runs in the background but UI shows nothing

**Error message in logs:**
```
"statusCode": 401  on GET /api/gmail/campaign/:id/stream
```

**Root cause:**
After adding `router.use(requireAuth)` to protect all Gmail routes, the SSE endpoint also required auth. However, the browser's native `EventSource` API cannot send custom headers — there is no way to attach `Authorization: Bearer <token>` to an EventSource request.

**Solution:**
1. Updated `requireAuth` middleware to accept the JWT as a `?token=` query parameter as a fallback when the `Authorization` header is absent
2. Updated the frontend `EventSource` constructor to append `?token=${encodeURIComponent(sseToken)}` to the stream URL

**Files changed:**
- `artifacts/api-server/src/middlewares/auth.ts` — `requireAuth()` function
- `artifacts/gmail-tester/src/pages/home.tsx` — `EventSource` constructor call

**Why the fix works:**
The query param is read before the SSE response is started. JWT verification is identical to header-based auth — same `jwt.verify()` call, same `req.user` population.

**Prevention:**
Whenever protecting an SSE endpoint, always implement a query-param auth fallback. Do not rely on headers for EventSource authentication.

---

### User isolation broken — shared credentials between accounts
**Date first encountered:** 2026-07-11

**Symptoms:**
- User 2 sees User 1's Gmail account as connected
- User 2 can send email from User 1's Google account
- Unauthenticated API calls to `/api/gmail/*` succeed

**Root cause:**
Three separate issues combined:
1. Gmail routes had no authentication middleware — anyone could call them
2. Credential/token files were named `credentials-{workspaceId}.json` (e.g., `credentials-1.json`), not scoped to the user. Both User 1 and User 2 default to workspace "1", so they shared the same files
3. The frontend's React Query hooks did not include the JWT — `setAuthTokenGetter` was not called

**Solution:**
1. Added `router.use(requireAuth)` to the Gmail router
2. Changed storage key to `u{userId}-w{workspaceId}` — computed server-side from the verified JWT
3. Added `storageKey` field to the `Campaign` interface so the background worker has access to the scoped path
4. Called `setAuthTokenGetter(() => localStorage.getItem("app_token"))` in `main.tsx`
5. Added manual `Authorization: Bearer` header to raw `fetch()` calls in `home.tsx` and `oauth-callback.tsx`

**Files changed:**
- `artifacts/api-server/src/routes/gmail.ts` — `router.use(requireAuth)`, `getStorageKey()`, all storage calls
- `artifacts/api-server/src/middlewares/auth.ts` — added `?token=` fallback
- `artifacts/gmail-tester/src/main.tsx` — `setAuthTokenGetter()`
- `artifacts/gmail-tester/src/pages/home.tsx` — auth header on campaign/start fetch, SSE token
- `artifacts/gmail-tester/src/pages/oauth-callback.tsx` — auth header on exchange fetch

**Prevention:**
- Always add auth middleware to sensitive routers at the router level (`router.use(requireAuth)`), not per-route
- Storage keys for user data must always include a user identifier derived server-side from the JWT — never trust client-supplied identifiers alone
- After adding auth to any route, verify the frontend is actually sending the token

---

## OAuth / Gmail API

---

### `redirect_uri_mismatch` from Google
**Symptoms:**
- OAuth consent completes but callback page shows error
- Error appears on the `/callback` page

**Error message:**
```
Google denied access: redirect_uri_mismatch
```

**Root cause:**
The redirect URI registered in Google Cloud Console doesn't exactly match the one sent during the OAuth request. Common causes:
- Trailing slash mismatch (`/callback` vs `/callback/`)
- HTTP vs HTTPS
- Different port or domain

**Solution:**
1. Go to Google Cloud Console → APIs & Services → Credentials → your OAuth client
2. Under "Authorized redirect URIs", add the exact URL shown in the app's "Auth Start" log: `Redirect URI used: https://xxx.replit.dev/gmail-tester/callback`
3. Save and wait ~1 minute for changes to propagate

**Prevention:**
Copy the redirect URI from the server log (`Using redirect URI: ...`) and paste it exactly into Google Cloud Console.

---

### Token exchange: `invalid_grant`
**Symptoms:**
- OAuth callback page shows token exchange failed

**Error message:**
```
Token exchange failed: invalid_grant
```

**Root cause:**
The authorization code was already used (codes are single-use) or has expired (codes expire in ~10 minutes).

**Solution:**
Re-start the OAuth flow from "Connect to Google" — get a fresh authorization code.

**Prevention:**
Complete the OAuth flow promptly after clicking "Connect to Google". Don't leave the consent tab open for more than a few minutes before approving.

---

### Refresh token not returned on re-auth
**Symptoms:**
- After re-authenticating, token appears valid but doesn't work long-term

**Root cause:**
Google only returns a new `refresh_token` on the first authorization or when `prompt: "consent"` is set. Without the consent prompt, subsequent authorizations return only an `access_token`.

**Solution (already implemented):**
- `prompt: "consent"` is set in the auth URL generation — this forces Google to always return a fresh `refresh_token`
- Token merging preserves the existing `refresh_token` if the new response doesn't include one

**Why this matters:**
`access_token` expires in ~1 hour. Without `refresh_token`, the connection silently fails after an hour. Always use `prompt: "consent"` for server-side OAuth flows.

---

## Frontend / General

---

### `Cannot redeclare block-scoped variable` TypeScript error
**Date first encountered:** 2026-07-11

**Symptoms:**
- TypeScript compile error, build fails

**Error message:**
```
error TS2451: Cannot redeclare block-scoped variable 'appToken'.
```

**Root cause:**
The variable `appToken` was declared with `const` in two separate places within the same function scope during a multi-site edit.

**Solution:**
Rename one of the variables (e.g., `sseToken` for the EventSource case) to avoid the collision.

**Files changed:**
- `artifacts/gmail-tester/src/pages/home.tsx`

**Prevention:**
When making multiple edits to the same function, check for variable name collisions, especially when the same pattern is applied in multiple places.

---

## Database

---

### Admin seeding fails silently on startup
**Symptoms:**
- Server starts but `/login` with `Black4824` / `4824` returns 401
- No admin in database

**Root cause:**
`seedAdmin()` is called with `await` but errors are caught and logged — the server still starts. Most common cause: `DATABASE_URL` not set or database not provisioned.

**Solution:**
1. Check server startup logs for `[auth] Failed to seed admin:`
2. Verify `DATABASE_URL` is set in the environment
3. Verify the Replit PostgreSQL integration is active and the database is provisioned
4. Run `pnpm --filter @workspace/db run db:push` to ensure the schema is applied

**Prevention:**
Always verify the database connection before starting the server in a new environment.
