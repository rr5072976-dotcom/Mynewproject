# Gmail OAuth and API Integration

## Overview

Each user supplies their own Google Cloud OAuth 2.0 credentials (downloaded from Google Cloud Console). The app stores these credentials on disk and uses them to obtain tokens via the Authorization Code flow. All Gmail API calls are made server-side using the `googleapis` Node.js library.

---

## OAuth Credential Types

Google supports two credential types in the downloaded JSON:

| Type | Key in JSON | Use Case |
|---|---|---|
| Web application | `web` | Recommended for server-side apps |
| Desktop/installed | `installed` | Older projects; still supported |

The app detects which type is present by checking `credentials.web ?? credentials.installed`.

**Required fields in the JSON:**
- `client_id`
- `client_secret`
- `redirect_uris` (array — first entry used by default)

---

## Required Google API Scopes

```
https://www.googleapis.com/auth/gmail.send
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/userinfo.email
```

`gmail.readonly` is requested so the app can verify the connection (fetch profile). `userinfo.email` is used to show the authenticated email address in the UI.

---

## Storage — Per-User, Per-Workspace

Credentials and tokens are stored as JSON files in `.gmail-tester-data/` at the workspace root.

**File naming convention:**
```
credentials-u{userId}-w{workspaceId}.json   ← OAuth client credentials
token-u{userId}-w{workspaceId}.json         ← Access + refresh tokens
```

Examples:
```
.gmail-tester-data/
  credentials-u1-w1.json   ← User 1, tab 1
  token-u1-w1.json
  credentials-u2-w1.json   ← User 2, tab 1 (completely separate)
  token-u2-w1.json
  credentials-u1-w2.json   ← User 1, tab 2
  token-u1-w2.json
```

`workspaceId` is sanitized (only `[a-zA-Z0-9_-]` allowed) before being used in filenames to prevent path traversal.

The `storageKey` is **always computed server-side** from the authenticated user's JWT — a client cannot specify a different user's storage by changing `workspaceId`.

### Finding the Storage Directory

The server walks up from `process.cwd()` looking for `pnpm-workspace.yaml` to locate the workspace root reliably, regardless of where the process is started from.

---

## The OAuth Authorization Flow

### Step 1 — Upload Credentials
```
POST /api/gmail/credentials
Body: { workspaceId: "1", credentials: { web: { ... } } }

Server:
  1. Validates JSON structure (must have web or installed key)
  2. Checks required fields (client_id, client_secret, redirect_uris)
  3. Saves to .gmail-tester-data/credentials-u{uid}-w{wid}.json
  4. Returns { success: true, logs: [...] }
```

### Step 2 — Start OAuth
```
GET /api/gmail/auth/start?workspaceId=1

Server:
  1. Loads credentials from disk
  2. Creates OAuth2 client (uses first redirect_uri)
  3. Generates consent URL with:
     - access_type: "offline"    → ensures refresh_token is returned
     - prompt: "consent"         → always shows consent screen (forces fresh refresh_token)
     - scope: [send, readonly, userinfo.email]
     - state: workspaceId        → echoed back by Google in the redirect
  4. Returns { authUrl, logs }
```

### Step 3 — User Grants Consent
- Frontend opens `authUrl` in a new tab
- User approves access in Google's UI
- Google redirects to the registered `redirect_uri` (must be the `/callback` URL of this app)
- URL includes `?code=AUTH_CODE&state=WORKSPACE_ID`

### Step 4 — Exchange Code for Token
```
POST /api/gmail/auth/exchange
Body: { code: "AUTH_CODE", workspaceId: "1" }
Headers: Authorization: Bearer JWT   ← sent by oauth-callback.tsx

Server:
  1. requireAuth verifies JWT → req.user.id available
  2. Computes storageKey = "u{uid}-w{wid}"
  3. Loads credentials to get client_id, client_secret, redirect_uri
  4. POSTs directly to Google token endpoint (not via googleapis library)
  5. Merges with any existing token (preserves refresh_token if Google omits it)
  6. Saves merged token to disk
  7. Returns { success: true, logs }
```

**Important:** The same `redirect_uri` used when generating the consent URL must be used during the exchange. Mismatch causes a `redirect_uri_mismatch` error from Google.

**Why manual fetch instead of googleapis library for exchange?**
The googleapis library's `getToken()` method can be finicky about redirect URI handling. The manual POST gives full control and makes the request transparent in logs.

### Step 5 — Token Refresh (Automatic)
- The `googleapis` library automatically refreshes the access token when it detects it is expired, using the stored `refresh_token`
- No manual refresh logic needed — the library handles it transparently when `setCredentials()` is called with a token that has a `refresh_token`

---

## Token Structure (on disk)

```json
{
  "access_token": "ya29.xxx",
  "refresh_token": "1//xxx",
  "expiry_date": 1720000000000,
  "scope": "https://www.googleapis.com/auth/gmail.send ...",
  "token_type": "Bearer"
}
```

**Token merging:** On re-authentication, Google may not return a new `refresh_token` if one already exists. The exchange handler preserves the existing `refresh_token` in this case.

**Why `prompt: "consent"` always?**
Without it, Google only returns a `refresh_token` on the very first authorization. Subsequent authorizations return only an `access_token`. Always forcing the consent screen ensures a fresh `refresh_token` every time, which prevents the token from eventually expiring permanently.

---

## API Endpoints Reference

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/gmail/credentials` | ✓ | Upload OAuth credentials JSON |
| `GET` | `/api/gmail/auth/start` | ✓ | Get Google consent URL |
| `POST` | `/api/gmail/auth/exchange` | ✓ | Exchange code for token |
| `GET` | `/api/gmail/auth/status` | ✓ | Check if credentials + token exist |
| `DELETE` | `/api/gmail/auth/logout` | ✓ | Delete stored token |
| `GET` | `/api/gmail/token-info` | ✓ | Fetch email, scopes, expiry from Google |
| `GET` | `/api/gmail/test` | ✓ | Verify Gmail API access (profile fetch) |
| `POST` | `/api/gmail/send` | ✓ | Send a single email |
| `POST` | `/api/gmail/generate-pdf` | ✓ | Generate PDF from HTML |
| `POST` | `/api/gmail/campaign/start` | ✓ | Start bulk campaign |
| `GET` | `/api/gmail/campaign/:id/stream` | ✓ (query param) | SSE progress stream |

All endpoints require authentication. The SSE stream authenticates via `?token=<jwt>` in the URL.

---

## Common OAuth Errors

| Error | Cause | Fix |
|---|---|---|
| `redirect_uri_mismatch` | Registered URI in GCP doesn't match the one used | Add the exact callback URL to Google Cloud Console → OAuth → Authorized redirect URIs |
| `invalid_grant` | Code already used or expired | Re-start the OAuth flow (codes are single-use, expire in ~10 min) |
| `No credentials found` | Credentials file missing for this user+workspace | Re-upload the credentials JSON |
| `Not authenticated` | Token file missing | Complete the OAuth flow |
| `Token file preserved` from old flow | `refresh_token` absent in new token response | Expected behavior — old refresh token is preserved automatically |

See [troubleshooting.md](./troubleshooting.md) for full error entries with log examples.
