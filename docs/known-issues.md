# Known Issues and Limitations

This document records known limitations, workarounds, design tradeoffs, and things that work differently than expected.

---

## Campaign System

### Campaigns are not persistent across server restarts
**Impact:** High — any campaign running when the server restarts is permanently lost.

**Why:** Campaigns are stored in an in-memory `Map` to keep the system simple and avoid needing a queue/job system. The alternative (storing campaign state in PostgreSQL + a job runner) adds significant complexity.

**Workaround:** Don't restart the server while campaigns are running. Monitor via the SSE stream until `type: "done"` is received.

**Future fix:** Persist campaign state to the database and resume on restart.

---

### No campaign pause/cancel functionality
**Impact:** Medium — once started, a campaign runs to completion.

**Why:** There's no mechanism to signal the background `runCampaign()` async function to stop early. Cancellation would require an abort signal pattern.

**Workaround:** Restart the server to kill a running campaign (crude but effective). Note this also kills all other campaigns.

---

### Campaign PDFs temporarily consume disk space
**Impact:** Low — typically cleans up automatically.

**Details:** During Stage 1, PDFs are written to `/tmp/campaign-{uuid}/`. They are deleted immediately after each email is sent. If the server crashes mid-campaign, leftover files in `/tmp/` are not cleaned up. `/tmp` is ephemeral in Replit — it's cleared on reboot.

**Workaround:** None needed — `/tmp` is automatically cleared when the Replit container restarts.

---

### Sequential email sending (no parallelism)
**Impact:** Medium — large campaigns are slow.

**Why:** Sending emails in parallel risks hitting Gmail API rate limits (`userRateLimitExceeded`). Gmail's sending quota is 100 messages/day for personal accounts and 500/day for Google Workspace.

**Current throughput:** ~1 email per 300-800ms = approximately 1,000-2,000 emails per hour.

**Workaround:** Split large campaigns across multiple workspace tabs (each with separate Google credentials).

---

## Authentication

### Disabling a user doesn't invalidate their existing JWT
**Impact:** Low-Medium — a disabled user's active token still works for up to 7 days.

**Why:** JWTs are stateless — there's no server-side session to invalidate.

**Workaround:** Reset the user's password immediately after disabling, which invalidates future logins. The existing token will expire within 7 days.

**Future fix:** Implement a token blacklist (Redis or PostgreSQL table) checked in `requireAuth`.

---

### No password change option for regular users
**Impact:** Low — only admins can reset passwords.

**Why:** The password endpoint (`PUT /api/auth/users/:id/password`) is admin-only. There's no self-service password change UI.

**Workaround:** Admin must reset the password on behalf of the user.

---

## PDF Generation

### Chromium cold-start delay (3–8 seconds)
**Impact:** Low — only affects the first PDF request after server startup.

**Why:** Chromium takes 3–8 seconds to launch and initialize. Subsequent PDF requests reuse the running browser (near-instant).

**Workaround:** A warm-up `getBrowser()` call is made at the start of Stage 1, before the per-recipient loop, so the delay is absorbed into campaign startup rather than appearing as a lag on the first recipient.

---

### External resources in HTML templates may not load
**Impact:** Medium — if template uses external fonts, images, or CSS.

**Why:** Request interception is enabled and blocks all resource types except `document`, `stylesheet`, `font`, `image`, and `script`. `fetch` and `xhr` requests are blocked. External URLs may still fail if the Replit container doesn't have network access to them, or if CORS restrictions apply.

**Workaround:** Inline all assets in the HTML template. Use `data:` URIs for images and inline `<style>` blocks instead of external CSS files.

---

### Page pool max of 2 limits PDF concurrency
**Impact:** Low in current usage — campaign generates PDFs sequentially anyway.

**Details:** `PAGE_POOL_MAX = 2` means at most 2 PDFs can be rendered simultaneously. The campaign loop is sequential, so this limit only matters if multiple campaigns run concurrently from different users.

**Trade-off:** Higher pool size = more RAM consumed. Lower = slower throughput. 2 is a balance for the Replit environment.

---

## OAuth

### OAuth credentials are stored on disk (not in database)
**Impact:** Low in current setup — works correctly but doesn't scale to multiple server instances.

**Why:** Chosen for simplicity. The database stores only user accounts; credentials stay in files.

**Implication:** On a multi-instance deployment, instance A might have credentials that instance B doesn't. In Replit's single-instance Autoscale, this is fine.

**Future fix:** Encrypt and store OAuth credentials/tokens in the `users` table or a separate `credentials` table.

---

### Workspace tab limit is enforced client-side only
**Impact:** Very low — UX guard, not a security boundary.

**Details:** The "Add Tab" button is hidden when 5 workspaces exist, and `addWorkspace()` shows a toast at limit. The server has no knowledge of workspace counts — it's just a UI convenience.

**Implication:** An API call with `workspaceId: "6"` would work fine server-side.

---

## Replit Environment

### `SESSION_SECRET` fallback is insecure
**Impact:** High if deployed to production without setting the secret.

**Details:** If `SESSION_SECRET` is not set, the JWT is signed with a hardcoded fallback string. All instances using the same code share the same signing key, and the key is visible in source.

**Required action:** Always set `SESSION_SECRET` as a Replit Secret before any production deployment.

---

### Nix Chromium path changes on package updates
**Impact:** Low — resolved automatically.

**Details:** The Chromium binary lives in `/nix/store/<hash>-chromium-<version>/bin/chromium`. The hash changes when the Nix package is updated. The app resolves the path at runtime via `which chromium`, so the change is transparent.

**Only breaks if:** `chromium` is removed from `replit.nix` — then `which chromium` fails and all PDF generation fails.

---

### Campaign SSE uses query-param token (not header)
**Impact:** Security — JWT is visible in server access logs and browser history.

**Why:** The browser's `EventSource` API cannot send custom headers. This is a known browser limitation. The query-param approach is the standard workaround for SSE authentication.

**Mitigation:** The token expires after 7 days. HTTPS (Replit uses HTTPS) encrypts the URL in transit. Server logs strip query strings from logged URLs (see `app.ts` pino serializer — `req.url?.split("?")[0]`).

---

## Workspace and Multi-Tab Usage

### Workspace IDs are not globally unique — scoped per user
**Details:** Workspace "1" for User A and workspace "1" for User B are completely separate storage namespaces. The `workspaceId` alone doesn't identify anything — it only has meaning combined with the user ID.

**Why this matters:** If a bug bypasses `requireAuth` and uses raw `workspaceId` for storage, cross-user data access would be possible. The `getStorageKey()` function must be used for all storage operations.

---

### Tab state is frontend-only
**Details:** The list of workspace tabs, their names, and which tab is active are React state — they're not persisted. Refreshing the page resets to a single default workspace tab.

**Workaround:** None. This is intentional — the app is designed for active sessions, not for saving work across sessions.
