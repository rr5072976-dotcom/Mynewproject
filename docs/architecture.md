# Project Architecture

## Overview

Gmail Bulk Sender is a full-stack monorepo application that allows authenticated users to send bulk personalized emails via the Gmail API, with optional dynamically-generated PDF attachments.

```
Browser (React + Vite)
        │  HTTP / SSE
        ▼
Express API Server (Node.js)
        │  Drizzle ORM
        ▼
PostgreSQL (Replit-managed)

        + Puppeteer → Chromium (PDF generation, in-process)
        + googleapis (Gmail API calls)
        + .gmail-tester-data/ (OAuth credential files on disk)
```

---

## Monorepo Structure

```
/ (workspace root)
├── artifacts/
│   ├── api-server/          ← Express backend (Node 24 / TypeScript)
│   ├── gmail-tester/        ← React frontend (Vite / TypeScript)
│   └── mockup-sandbox/      ← Design canvas (not part of the app)
├── lib/
│   ├── db/                  ← Drizzle ORM schema + DB client
│   ├── api-client-react/    ← Generated React Query hooks + customFetch
│   ├── api-spec/            ← OpenAPI spec (source of truth for code generation)
│   └── api-zod/             ← Generated Zod schemas from OpenAPI spec
├── docs/                    ← This documentation
└── pnpm-workspace.yaml      ← Workspace package declarations
```

Package manager: **pnpm workspaces**. All packages are linked internally via `@workspace/*` namespace.

---

## Frontend — `artifacts/gmail-tester`

**Stack:** React 18, Vite, Wouter (routing), TanStack Query (server state), Tailwind CSS, Radix UI, shadcn/ui components.

### Entry Point Flow
```
main.tsx
  → setAuthTokenGetter(...)   ← injects JWT into every API call
  → <App />
      → QueryClientProvider
      → TooltipProvider
      → AuthProvider           ← JWT state in localStorage
      → WouterRouter           ← base path from import.meta.env.BASE_URL
          → Router (Switch)
              /login           → <Login />
              /admin           → <PrivateRoute adminOnly> → <AdminDashboard />
              /                → <PrivateRoute> → <Home />
              /callback        → <OAuthCallback />
```

### Key Files

| File | Role |
|---|---|
| `src/main.tsx` | Entry point; registers JWT getter for all API calls |
| `src/App.tsx` | Root providers, routing, PrivateRoute guard |
| `src/context/auth-context.tsx` | JWT storage/parsing, login/logout logic |
| `src/pages/home.tsx` | Main workspace — Gmail setup, campaign send UI, SSE progress |
| `src/pages/login.tsx` | Login card (unauthenticated entry point) |
| `src/pages/admin.tsx` | Admin dashboard — user CRUD |
| `src/pages/oauth-callback.tsx` | Google OAuth redirect handler |

### Authentication Flow (Frontend)
1. `AuthProvider` reads `localStorage["app_token"]` on mount and parses it
2. `setAuthTokenGetter(() => localStorage.getItem("app_token"))` is called in `main.tsx` — this makes **every** generated React Query hook automatically attach `Authorization: Bearer <token>`
3. Raw `fetch()` calls (campaign start, OAuth exchange) manually prepend the token header
4. `EventSource` (SSE) passes token as `?token=<jwt>` in the URL (browsers cannot set headers on EventSource)

---

## Backend — `artifacts/api-server`

**Stack:** Express 5, TypeScript, esbuild (bundler), Pino (logging), Drizzle ORM, bcryptjs, jsonwebtoken, Puppeteer, googleapis.

### Build Process
```
pnpm run dev
  → node ./build.mjs           ← esbuild bundles everything into dist/index.mjs
  → node --enable-source-maps ./dist/index.mjs
```

Source maps are enabled so stack traces point to TypeScript source line numbers.

### Request Pipeline
```
Incoming HTTP request
  → pinoHttp (request logging — strips query params from logged URL)
  → cors()
  → express.json() + express.urlencoded()
  → app.use("/api", router)
      → /api/auth/*   → authRouter    (no blanket auth — login is open)
      → /api/gmail/*  → gmailRouter   (router.use(requireAuth) — all routes protected)
      → /api/health   → healthRouter
```

### Key Files

| File | Role |
|---|---|
| `src/index.ts` | Binds to `PORT`, calls `seedAdmin()`, starts Express |
| `src/app.ts` | Express app setup — middleware chain, mounts `/api` router |
| `src/routes/index.ts` | Combines sub-routers |
| `src/routes/auth.ts` | Auth endpoints + `seedAdmin()` |
| `src/routes/gmail.ts` | Gmail OAuth, PDF generation, email send, campaign system |
| `src/middlewares/auth.ts` | `requireAuth` / `requireAdmin` JWT middleware |
| `src/lib/logger.ts` | Pino logger instance |

---

## Shared Libraries

### `lib/db`
- Drizzle ORM configured for PostgreSQL
- Schema: `lib/db/src/schema/users.ts` → `users` table
- DB client singleton exported as `db`
- Migrations: managed via Drizzle Kit

### `lib/api-client-react`
- Contains `customFetch` — the fetch wrapper used by all generated hooks
- Key exports: `setBaseUrl()`, `setAuthTokenGetter()` — called once at app startup
- Auth token injection happens in `customFetch` automatically when a getter is registered
- Generated hooks live in `src/generated/api.ts`

### `lib/api-spec`
- OpenAPI 3.x spec (the source of truth)
- Code generation produces the Zod schemas and React Query hooks

### `lib/api-zod`
- Generated Zod schemas from the OpenAPI spec
- Used for runtime validation on both client and server

---

## Data Flow: Complete Request Lifecycle

### Normal API Request
```
1. User action in React component
2. React Query hook or raw fetch() — includes Authorization: Bearer header
3. Express receives request
4. pinoHttp logs method + path (query string stripped)
5. requireAuth verifies JWT → populates req.user
6. Route handler executes
7. Response returned as JSON
8. React Query updates cache, component re-renders
```

### Gmail OAuth Flow
```
1. User uploads credentials JSON → POST /api/gmail/credentials
   Stored: .gmail-tester-data/credentials-u{uid}-w{wid}.json

2. GET /api/gmail/auth/start
   Backend reads credentials, generates Google consent URL
   State param = raw workspaceId (carrier for round-trip)

3. Browser opens consent URL in new tab
   User grants access
   Google redirects to /callback?code=xxx&state=workspaceId

4. /callback page (OAuthCallback component)
   Reads code + state from URL
   POSTs to /api/gmail/auth/exchange with JWT header
   Backend: verifies JWT → computes storageKey → exchanges code for token
   Token merged with any existing → saved to disk

5. Any subsequent Gmail API call:
   Loads credentials + token from disk using storageKey
   Creates oauth2Client, sets credentials
   Makes API call
```

### Campaign Flow
```
1. POST /api/gmail/campaign/start
   → Validates input, resolves all per-recipient tag values up-front
   → Creates Campaign object in memory with storageKey
   → Fires runCampaign() as background Promise (not awaited)
   → Returns campaignId immediately

2. GET /api/gmail/campaign/:id/stream?token=<jwt>
   → SSE connection opened — requireAuth reads token from ?token= query param
   → Client receives state snapshot immediately (replay of last 30 logs)
   → Events pushed: state, stage, prep_progress, send_progress, log, done

3. Stage 1 (runCampaign): Generate all PDFs
   → getBrowser() warms up Chromium
   → For each recipient: renderHtmlToPdf(), save to /tmp/campaign-{id}/pdf-{n}.pdf
   → Retries up to 2× per recipient
   → Pushes prep_progress events via SSE

4. Stage 2 (runCampaign): Send all emails
   → Loads credentials + token using campaign.storageKey
   → For each recipient: reads PDF, builds MIME, calls Gmail API
   → Deletes temp PDF immediately after successful send
   → Pushes send_progress events via SSE

5. Campaign evicted from memory after 10 minutes
   Temp directory forcibly removed on completion
```

---

## User Isolation Architecture

Every user's Google credentials and OAuth tokens are stored under a user-scoped key:

```
storageKey = "u{req.user.id}-w{sanitize(workspaceId)}"

Files:
  .gmail-tester-data/credentials-u1-w1.json   ← user 1, workspace 1
  .gmail-tester-data/token-u1-w1.json
  .gmail-tester-data/credentials-u2-w1.json   ← user 2, workspace 1 (completely separate)
  .gmail-tester-data/token-u2-w1.json
```

`storageKey` is always derived server-side from the verified JWT — a client cannot claim another user's storage by sending a different `workspaceId`. The campaign object carries `storageKey` so the background worker uses the same scoped path even after the request context is gone.

---

## Port and Routing

Replit uses path-based routing. Each artifact maps to a URL path:

| Artifact | Port | Preview Path |
|---|---|---|
| `api-server` | `$PORT` (8080 in dev) | `/api-server` or proxied |
| `gmail-tester` | `$PORT` (Vite) | `/gmail-tester` |

The frontend uses `import.meta.env.BASE_URL` (Vite-injected) as its router base so relative routes work correctly through the Replit proxy. All API calls go to `/api/*` which is served by the Express server.
