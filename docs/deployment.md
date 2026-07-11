# Deployment and Environment Setup

## Replit Environment

The project runs on Replit's Autoscale deployment infrastructure. The environment is defined by:

- **Runtime:** Node.js 24 (via Nix)
- **Package manager:** pnpm (workspaces)
- **Stack:** PNPM_WORKSPACE
- **Deployment type:** Autoscale

---

## Nix System Dependencies

Defined in `replit.nix`. The critical system package is:

```nix
{ pkgs }: {
  deps = [
    pkgs.nodejs-24_x
    pkgs.chromium        # Required for Puppeteer PDF generation
  ];
}
```

**Why Chromium via Nix?**
Puppeteer normally downloads its own Chromium during `npm install`. In Replit's environment, `PUPPETEER_SKIP_DOWNLOAD=true` is set to prevent this — the download fails or takes too long. Instead, the system Chromium from Nix is used.

**Finding the Chromium path:**
```bash
which chromium
# → /nix/store/<hash>-chromium-<version>/bin/chromium
```

The Nix store hash changes when Chromium is updated, but `which chromium` always resolves correctly regardless of the hash.

---

## Environment Variables

### Required at Runtime

| Variable | Source | Description |
|---|---|---|
| `PORT` | Replit-injected | Port number the Express server must bind to |
| `DATABASE_URL` | Replit PostgreSQL integration | PostgreSQL connection string |
| `SESSION_SECRET` | Replit Secret | JWT signing key — must be set before deployment |
| `PUPPETEER_SKIP_DOWNLOAD` | Replit env | Set to `true` — prevents bundled Chromium download |

### Setting Secrets

In Replit:
1. Open **Secrets** panel (lock icon)
2. Add `SESSION_SECRET` with a strong random value (e.g., `openssl rand -hex 32`)

**Never** commit `SESSION_SECRET` to source code. If it's absent, the server falls back to a hardcoded dev string — this is insecure and will log a warning.

---

## Workflows

Three workflows are configured:

| Workflow Name | Command | Purpose |
|---|---|---|
| `artifacts/gmail-tester: web` | `pnpm --filter @workspace/gmail-tester run dev` | Vite dev server (frontend) |
| `artifacts/api-server: API Server` | `pnpm --filter @workspace/api-server run dev` | Express server (backend) |
| `artifacts/mockup-sandbox: Component Preview Server` | `pnpm --filter @workspace/mockup-sandbox run dev` | Design canvas (internal) |

### API Server Dev Command

```
pnpm run dev
  = NODE_ENV=development pnpm run build && pnpm run start

pnpm run build
  = node ./build.mjs   (esbuild — bundles TypeScript to dist/index.mjs)

pnpm run start
  = node --enable-source-maps ./dist/index.mjs
```

Source maps are enabled so Pino log traces point to TypeScript source lines.

---

## Database

Replit provides a managed PostgreSQL instance. Connection details are in `DATABASE_URL`.

### Running Migrations

```bash
# From workspace root
pnpm --filter @workspace/db run db:push    # Push schema changes to database
pnpm --filter @workspace/db run db:studio  # Open Drizzle Studio (DB GUI)
```

### Schema Location
`lib/db/src/schema/users.ts` — the `users` table.

### Initial State
- Database starts empty
- `seedAdmin()` runs on server startup and creates the default admin if no admin exists
- No other seed data

---

## Path-Based Routing

Replit uses a shared proxy with path-based routing. Each artifact maps to a unique URL path.

**Do not hardcode `localhost` or `$REPLIT_DEV_DOMAIN`** in application code. Use `import.meta.env.BASE_URL` (Vite-injected) for frontend URL resolution.

All API calls from the frontend use relative paths (`/api/...`) — the proxy routes them to the correct backend port.

---

## Persistent Storage

| What | Where | Survives restart? |
|---|---|---|
| User accounts | PostgreSQL | ✓ Yes |
| OAuth credentials (per user) | `.gmail-tester-data/` (disk) | ✓ Yes (filesystem persists in Replit) |
| OAuth tokens | `.gmail-tester-data/` (disk) | ✓ Yes |
| In-progress campaigns | Server memory (`Map`) | ✗ No — lost on restart |
| Campaign temp PDFs | `/tmp/campaign-{id}/` | ✗ No — `/tmp` is ephemeral |

---

## Deployment Checklist

Before deploying to production:

1. **`SESSION_SECRET` is set** as a Replit Secret (not an env var visible in code)
2. **`DATABASE_URL` is connected** — Replit PostgreSQL integration active
3. **`PUPPETEER_SKIP_DOWNLOAD=true`** is set — prevents install-time download failure
4. **`chromium` is in `replit.nix`** — otherwise PDF generation will fail
5. **`PORT` environment variable** — Replit injects this automatically; the server reads it on startup
6. Run `pnpm install` if dependencies changed
7. Check that `pnpm --filter @workspace/api-server run build` succeeds before starting
8. Verify `seedAdmin()` runs cleanly on first startup (check logs for `[auth] Default admin account created`)

---

## Common Deployment Issues

### Server won't start
```
Error: PORT environment variable is required but was not provided.
```
**Cause:** `PORT` not injected. This should never happen in Replit workflows — workflows receive `PORT` automatically.
**Fix:** Ensure the workflow is running under Replit's workflow system, not via a raw shell command.

### PDF generation fails immediately
```
Error: No Chromium executable found.
```
**Cause:** `chromium` not in `replit.nix`, or Nix hasn't been rebuilt.
**Fix:** Add `pkgs.chromium` to `replit.nix` and restart the workflow.

### Auth failures on all requests
```
{ "error": "Unauthorized" }   on every API call
```
**Cause:** `SESSION_SECRET` mismatch between when tokens were signed and the current server.
**Fix:** Tokens signed with the old secret are invalid. Users must log in again. If you rotated `SESSION_SECRET`, all sessions are immediately invalidated.

### Database connection errors
```
Error: connect ECONNREFUSED 127.0.0.1:5432
```
**Cause:** `DATABASE_URL` not set, or Replit PostgreSQL integration not added.
**Fix:** Add the PostgreSQL integration in Replit and ensure `DATABASE_URL` appears in the environment.
