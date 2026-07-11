# Authentication System

## Overview

The app uses **JWT-based stateless authentication** with two roles: `admin` and `user`. There are no sessions or cookies — the token lives in `localStorage` and is sent as a `Bearer` header on every API request.

---

## Database Schema

```sql
CREATE TABLE users (
  id           SERIAL PRIMARY KEY,
  username     TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'user',   -- 'admin' | 'user'
  status       TEXT NOT NULL DEFAULT 'active', -- 'active' | 'disabled'
  created_at   TIMESTAMP NOT NULL DEFAULT NOW()
);
```

Managed via Drizzle ORM (`lib/db/src/schema/users.ts`).

---

## Default Admin Account

On every server startup, `seedAdmin()` is called from `src/index.ts`. It checks whether any admin user exists and creates one if not:

```
Username: Black4824
Password: 4824
Role:     admin
```

This means a clean deployment always has a working admin login immediately. The seed is safe to call repeatedly — it only inserts if no admin exists.

---

## Token Lifecycle

### Login
1. `POST /api/auth/login` with `{ username, password }`
2. Server fetches user by username, runs `bcrypt.compare(password, passwordHash)` (12 rounds)
3. If the account is `disabled`, returns 403 before checking credentials
4. On success, signs JWT: `jwt.sign({ id, username, role }, SESSION_SECRET, { expiresIn: "7d" })`
5. Returns `{ token, role, username }` — no cookie, no session

### Storage
- Token stored in `localStorage["app_token"]`
- `AuthProvider` reads it on mount via `loadInitialState()`, parses the payload with `parseJwt()` (base64 decode of the middle segment)
- `setAuthTokenGetter(() => localStorage.getItem("app_token"))` is registered in `main.tsx` — this hooks into `customFetch` so all React Query calls include the header automatically

### Logout
- `localStorage.removeItem("app_token")` + React state reset
- No server-side token invalidation (stateless JWT — tokens remain valid until expiry)
- **Implication**: if you disable a user, their existing token works until it expires (7 days). For immediate lockout, password reset is the workaround.

### Expiry
- Tokens expire after 7 days
- No refresh token mechanism — user must log in again
- Expired token → `requireAuth` returns 401 → React redirects to `/login`

---

## Middleware

### `requireAuth`
```typescript
// src/middlewares/auth.ts

// Checks Authorization: Bearer header first.
// Falls back to ?token= query param (needed for SSE / EventSource).
// On success: populates req.user = { id, username, role }
// On failure: 401 JSON response
```

### `requireAdmin`
```typescript
// Calls requireAuth first, then checks req.user.role === "admin"
// On failure: 403 JSON response
```

### Why query-param fallback for SSE?
`EventSource` (the browser API for Server-Sent Events) cannot send custom headers. The SSE stream URL includes `?token=<jwt>` so the server can still authenticate the connection. The token is URL-encoded to handle any special characters.

---

## Frontend Route Guards

```typescript
// src/App.tsx

function PrivateRoute({ component, adminOnly = false }) {
  if (!isAuthenticated) return <Redirect to="/login" />
  if (adminOnly && user?.role !== "admin") return <Redirect to="/" />
  return <Component />
}
```

Routes:
- `/login` → public (redirects to `/` if already authenticated)
- `/` → requires auth
- `/admin` → requires auth + `role === "admin"`
- `/callback` → public (OAuth redirect — token may not exist yet in the new tab)

---

## Admin Dashboard (`/admin`)

Full CRUD over the users table. All endpoints require `requireAdmin` middleware.

| Action | Endpoint |
|---|---|
| List all users | `GET /api/auth/users` |
| Create user | `POST /api/auth/users` |
| Edit username/role | `PUT /api/auth/users/:id` |
| Reset password | `PUT /api/auth/users/:id/password` |
| Toggle status | `PUT /api/auth/users/:id/status` |
| Delete user | `DELETE /api/auth/users/:id` |

**Self-protection guards:**
- Admin cannot delete their own account (returns 400)
- Admin cannot disable their own account (returns 400)
- These are server-side checks, not just UI disabled state

---

## User Isolation

Each authenticated user's Google credentials and tokens are stored under a **user-scoped storage key**:

```
storageKey = "u{userId}-w{workspaceId}"
```

For example:
- User 1 (id=1), workspace tab "1" → key `u1-w1`
- User 2 (id=2), workspace tab "1" → key `u2-w1`

The key is computed server-side from `req.user.id` (from the verified JWT) — a client cannot spoof it by sending a different `workspaceId`. This means two users using the same workspace tab number store completely separate credentials.

See [architecture.md](./architecture.md) for the full user isolation diagram.

---

## Security Notes

- Passwords are hashed with **bcrypt, 12 rounds** — deliberately slow to resist brute force
- JWT secret comes from `SESSION_SECRET` env variable (Replit Secret); falls back to a hardcoded dev string if missing (never acceptable in production)
- Tokens are stateless — there is no server-side revocation. Disabling an account prevents future logins but existing tokens remain valid until expiry
- The `/api/auth/login` endpoint is the only auth route without `requireAuth` — all others are protected
- Admin seeding happens at startup, not at request time
