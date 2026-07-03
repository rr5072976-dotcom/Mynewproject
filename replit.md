# Gmail API Tester

A developer tool for testing the Gmail API — supports Google OAuth 2.0 flow, connection testing, bulk email sending with optional PDF attachments, and a real-time log panel.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 8080)
- `pnpm --filter @workspace/gmail-tester run dev` — run the React frontend (port 19098)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5 + `googleapis` v173
- Frontend: React + Vite, Wouter, TanStack Query, Tailwind CSS (dark theme)
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `lib/api-spec/openapi.yaml` — OpenAPI spec (source of truth for all API contracts)
- `artifacts/api-server/src/routes/gmail.ts` — all Gmail/OAuth backend logic
- `artifacts/gmail-tester/src/pages/home.tsx` — main UI (credentials upload, compose, send)
- `artifacts/gmail-tester/src/pages/oauth-callback.tsx` — OAuth popup callback page
- `artifacts/gmail-tester/src/components/log-panel.tsx` — real-time log display
- `.gmail-tester-data/` — credential and token storage (workspace root, gitignored)

## Architecture decisions

- **Credentials never hardcoded** — Google OAuth credentials are supplied by the user at runtime via drag-and-drop JSON upload, stored to disk as `.gmail-tester-data/credentials-<workspaceId>.json`. Tokens live alongside them.
- **Workspace isolation** — each browser tab carries a `workspaceId` (stored in localStorage) so multiple users/projects can share the server without credential collisions.
- **PDF attachment via html2canvas + jsPDF** — the frontend renders the email body to an off-screen DOM node, snapshots it with html2canvas, and embeds the PNG into a jsPDF document. This is more reliable than jsPDF's built-in `.html()` renderer for CSS-heavy content.
- **No database required** — the app stores everything as JSON files. The `@workspace/db` workspace package is imported by the API server but only fails at startup if `DATABASE_URL` is unset; gmail.ts itself does not use the DB.

## Product

- Step-by-step OAuth 2.0 setup guide (credentials upload → consent → token exchange)
- Multi-workspace support via browser tab isolation
- Compose & Send form with optional sender display name and PDF attachment
- Real-time log panel showing every API call with level-coded output (info/success/error/warning)
- Token info display (email, scopes, expiry)

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- The `googleapis` package is in `artifacts/api-server/package.json` as a production dependency (not devDependency) since it runs in the server bundle.
- Credentials and tokens are persisted under `.gmail-tester-data/` at the workspace root. This directory must exist before the server tries to write to it (created automatically on first write).
- The OAuth callback (`/callback`) exchanges the code without a workspaceId in the request body — this is intentional for the popup flow; the workspaceId is not needed there because the token exchange uses the same workspaceId that was active when auth started.
- The API server imports `@workspace/db` which throws if `DATABASE_URL` is not set. Provision a database or stub the import if Gmail-only usage is needed.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
