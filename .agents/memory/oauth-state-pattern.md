---
name: OAuth state param pattern
description: How workspaceId is threaded through the Google OAuth round-trip in the Gmail Tester app.
---

The `/api/gmail/auth/start` route encodes `workspaceId` in the OAuth `state` parameter when calling `generateAuthUrl({ ..., state: workspaceId })`. Google echoes it back as `?state=` in the redirect URL.

The `/callback` page (`oauth-callback.tsx`) reads `params.get("state")` and forwards it as `workspaceId` in the POST to `/api/gmail/auth/exchange`.

**Why:** The callback popup page has no access to the parent window's localStorage, so workspaceId cannot be read there directly. Using the OAuth state param is the correct RFC 6749 mechanism for carrying application state through the authorization round-trip.

**How to apply:** Any new OAuth-initiated flow that needs per-workspace context should use the same pattern.
