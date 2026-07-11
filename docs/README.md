# Gmail Bulk Sender — Project Documentation

> **Living documentation.** Every bug solved, architectural decision made, or implementation detail discovered is recorded here. When an issue recurs, check this first.

---

## Navigation

| Document | What It Covers |
|---|---|
| [architecture.md](./architecture.md) | Full-stack structure, request flow, all components |
| [auth-system.md](./auth-system.md) | JWT auth, roles, admin seeding, user isolation |
| [gmail-oauth.md](./gmail-oauth.md) | Google OAuth 2.0 flow, credential storage, token lifecycle |
| [pdf-pipeline.md](./pdf-pipeline.md) | Puppeteer/Chromium setup, page pool, rendering, retries |
| [campaign-pipeline.md](./campaign-pipeline.md) | Two-stage bulk send, SSE streaming, per-recipient tags |
| [deployment.md](./deployment.md) | Replit environment, Nix packages, workflows, env vars |
| [troubleshooting.md](./troubleshooting.md) | Every error encountered — symptoms, root cause, fix |
| [known-issues.md](./known-issues.md) | Limitations, workarounds, design tradeoffs |

---

## Quick Reference

### Default Credentials
| Field | Value |
|---|---|
| Default admin username | `Black4824` |
| Default admin password | `4824` |
| Created automatically on first server start if no admin exists |

### Key Environment Variables
| Variable | Source | Purpose |
|---|---|---|
| `PORT` | Replit-injected | Port the API server binds to |
| `DATABASE_URL` | Replit PostgreSQL | Drizzle ORM connection string |
| `SESSION_SECRET` | Replit Secret | JWT signing key |
| `PUPPETEER_SKIP_DOWNLOAD` | Set permanently in env | Prevents bundled Chromium download |

### API Base Paths
| Path | Service |
|---|---|
| `/api/auth/*` | Authentication (login, user CRUD) |
| `/api/gmail/*` | Gmail OAuth + email sending + campaigns |

### Storage
- Google OAuth credentials and tokens: `.gmail-tester-data/` at workspace root
- File naming: `credentials-u{userId}-w{workspaceId}.json`, `token-u{userId}-w{workspaceId}.json`
- Campaign temp PDFs: `/tmp/campaign-{uuid}/` (auto-deleted after each send)
- Database: Replit-managed PostgreSQL (table: `users`)

---

## How to Update This Documentation

When you solve a new bug or discover an important implementation detail:

1. **Troubleshooting entry** → add to `troubleshooting.md` under the appropriate section
2. **Architecture change** → update `architecture.md` and the relevant subsystem doc
3. **New known limitation** → add to `known-issues.md`
4. **New env var or deployment step** → update `deployment.md`

Use the template in `troubleshooting.md` for every new error entry.
