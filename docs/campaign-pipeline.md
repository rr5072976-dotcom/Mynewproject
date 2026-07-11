# Campaign Pipeline

## Overview

A campaign is a bulk email operation that sends personalized emails (with optional personalized PDF attachments) to a list of recipients. The pipeline is split into two sequential stages to decouple PDF generation from sending, and uses Server-Sent Events (SSE) to stream real-time progress to the browser.

---

## Two-Stage Architecture

### Why Two Stages?

**Problem with interleaved generation+send:**
If you generate the PDF and send the email in a single loop, any Chromium crash mid-campaign means some recipients got emails and some didn't, with no way to know which without checking logs.

**Solution: generate all PDFs first, then send all emails.**

- Stage 1 (Preparing): All PDFs generated and written to disk before any email is sent
- Stage 2 (Sending): Reads pre-built PDFs from disk, sends email, deletes PDF immediately

If Stage 1 partially fails (some PDFs couldn't be generated), Stage 2 still sends to those recipients — just without an attachment. The campaign never aborts mid-send.

---

## Campaign Lifecycle

### 1. Start Request

```
POST /api/gmail/campaign/start
Headers: Authorization: Bearer <jwt>
Body: {
  workspaceId: "1",
  from: "sender@gmail.com",
  senderDisplayName: "My Company",
  subject: "Your invoice #INVOICE#",
  body: "Hi #NAME#, please find your invoice attached.",
  pdfHtml: "<html>...</html>",       // optional — omit to send without attachment
  recipients: [
    { email: "alice@example.com", name: "Alice" },
    { email: "bob@example.com" }
  ],
  bodyLines: ["Line A", "Line B"],          // optional — rotated per recipient
  perRecipientBody: { "bob@example.com": "Custom body for Bob" }  // optional override
}
```

**What happens immediately (synchronous):**
1. `requireAuth` verifies JWT → `req.user` populated
2. Input validation (workspaceId, from, subject, recipients required)
3. `storageKey = "u{userId}-w{workspaceId}"` computed and stored in campaign
4. All per-recipient tag values resolved **once, up-front** (see Tags section)
5. Campaign object created in memory, `runCampaign()` fired as background Promise
6. Response: `{ campaignId: "uuid" }` returned immediately

The client does not wait for the campaign to finish — it gets the ID and opens the SSE stream.

### 2. SSE Stream

```
GET /api/gmail/campaign/:id/stream?token=<jwt>
```

**Why query param auth?** `EventSource` (the browser's SSE API) does not support custom headers. The JWT is passed as `?token=` and `requireAuth` checks this as a fallback when the `Authorization` header is absent.

**On connect:**
- Client receives a `state` event immediately with current campaign status
- Last 30 log entries replayed for reconnecting clients

**Event types:**

| Event `type` | Fields | When |
|---|---|---|
| `state` | `stage, total, prepDone, prepFailed, sendDone, sendFailed` | On SSE connect (snapshot) |
| `stage` | `stage, total` | When campaign transitions between stages |
| `prep_progress` | `done, failed, total` | After each PDF is processed |
| `send_progress` | `done, failed, total` | After each email attempt |
| `log` | `level, message, timestamp` | Every log entry |
| `done` | `sendDone, sendFailed, prepFailed, total` | Campaign complete |

**Reconnection:** If the SSE connection drops (network hiccup, page reload), the client can reconnect. The state snapshot and log replay mean the client catches up immediately.

---

## Tag System

Tags are placeholders in the subject line, email body, sender display name, and PDF HTML that get replaced with per-recipient values before sending.

### Built-in Tags

| Tag | Description | Example |
|---|---|---|
| `#EMAIL#` | Recipient's email address | `alice@example.com` |
| `#NAME#` | Recipient's name (or capitalized email prefix) | `Alice` |
| `#INVOICE#` | Random invoice number | `04821-XKQR-3847` |
| `#NUMBER#` | Random 12-15 digit number | `847261930472816` |
| `#AMOUNT#` | Random dollar amount `$200-$899.xx` | `534.72` |

### Tag Resolution Timing

**All tag values are resolved once at campaign start**, not at send time. This ensures the PDF content and email body always match — the same `#INVOICE#` that appears in the PDF appears in the email body.

```typescript
const vars: Record<string, string> = {
  EMAIL: email,
  NAME: name,
  INVOICE: _randomInvoice(),   // resolved once per recipient at start time
  NUMBER: _randomNumberTag(),
  AMOUNT: _randomAmount(),
};
recipient.resolvedBody = _applyTags(bodyTemplate, vars);
recipient.resolvedSubject = _applyTags(subject, vars);
recipient.pdfHtml = _applyTags(pdfHtmlTemplate, vars);  // applied per-recipient in Stage 1
```

### Body Rotation

If `bodyLines` is provided (array of strings), each recipient gets the next line in round-robin order:
```
Recipient 0 → bodyLines[0]
Recipient 1 → bodyLines[1]
Recipient 2 → bodyLines[2]
Recipient 3 → bodyLines[0]  (wraps)
```

### Per-Recipient Body Override

`perRecipientBody` is a `{ [email]: bodyText }` map. If an email has an entry here, it overrides both the `body` template and `bodyLines` rotation.

---

## Stage 1: Preparing Attachments

```typescript
// Only runs if pdfHtml is provided
await getBrowser();  // warm-up call — ensures Chromium is ready

for (const recipient of campaign.recipients) {
  let succeeded = false;
  for (let attempt = 0; attempt <= PDF_RETRY_MAX; attempt++) {  // 3 total attempts
    try {
      const html = _applyTags(campaign.pdfHtml, recipient.vars);
      const { pdfBuffer } = await renderHtmlToPdf(html);
      const pdfPath = path.join(tmpDir, `pdf-${recipient.index}.pdf`);
      fs.writeFileSync(pdfPath, pdfBuffer);
      recipient.pdfPath = pdfPath;
      recipient.pdfStatus = "done";
      succeeded = true;
      break;
    } catch (err) {
      if (attempt < PDF_RETRY_MAX) { /* log warning, retry */ }
      else { recipient.pdfStatus = "failed"; campaign.prepFailed++; }
    }
  }
}
```

**If no PDF template:** Stage 1 is skipped entirely — all recipients are immediately marked `pdfStatus = "done"` and Stage 2 begins.

---

## Stage 2: Sending Emails

```typescript
const credentials = loadCredentials(campaign.storageKey);  // user-scoped storage
const token = loadToken(campaign.storageKey);
const oauth2Client = createOAuth2Client(credentials);
oauth2Client.setCredentials(token);
const gmailApi = google.gmail({ version: "v1", auth: oauth2Client });

for (const recipient of campaign.recipients) {
  // Read pre-built PDF if available
  if (hasPdf && recipient.pdfStatus === "done" && recipient.pdfPath) {
    attachmentBase64 = fs.readFileSync(recipient.pdfPath).toString("base64");
  }

  // Build MIME message
  const mime = buildMimeMessage(recipient, attachmentBase64);
  const raw = Buffer.from(mime).toString("base64url");  // Gmail API format

  // Send
  await gmailApi.users.messages.send({ userId: "me", requestBody: { raw } });

  // Clean up immediately
  if (recipient.pdfPath) fs.unlinkSync(recipient.pdfPath);
}
```

**MIME construction:**
- With attachment: `multipart/mixed` with `text/plain` body + `application/pdf` attachment
- Without attachment: `text/plain` only
- Base64 is wrapped at 76-char line width per RFC 2822

**Gmail API raw message format:**
The MIME is base64-encoded and then URL-safe base64 converted (`+` → `-`, `/` → `_`, trailing `=` stripped).

---

## In-Memory Campaign Store

Campaigns live in a `Map<string, Campaign>` in server memory:

```typescript
const _campaigns = new Map<string, Campaign>();
```

**Eviction:** Each campaign is deleted from the map 10 minutes after completion. Reconnecting to an evicted campaign returns 404.

**No persistence:** Server restart clears all campaign state. In-progress campaigns are lost. This is a known limitation — see [known-issues.md](./known-issues.md).

---

## Campaign Object Structure

```typescript
interface Campaign {
  id: string;               // UUID
  workspaceId: string;      // Raw workspace tab ID ("1", "2", etc.)
  storageKey: string;       // "u{userId}-w{workspaceId}" — used for all disk I/O
  stage: CampaignStage;     // "preparing" | "sending" | "done"
  recipients: CampaignRecipient[];
  prepDone: number;
  prepFailed: number;
  sendDone: number;
  sendFailed: number;
  logs: LogEntry[];          // Last 30 replayed on SSE reconnect
  sseListeners: Set<(chunk: string) => void>;
  tmpDir: string;            // /tmp/campaign-{id}/
  pdfHtml: string;           // Template (tags not yet applied)
  from: string;
}
```

---

## Error Handling

| Scenario | Behavior |
|---|---|
| PDF generation fails (all retries) | Recipient marked `pdfStatus = "failed"`, email sent without attachment |
| Email send fails | Recipient marked `sendStatus = "failed"`, campaign continues |
| No credentials/token at Stage 2 | Campaign aborts with fatal error pushed via SSE |
| Chromium crash during Stage 1 | Browser auto-restarts on next PDF request; current recipient retried |
| SSE client disconnects | Listener removed from `sseListeners`; campaign continues in background |
| Server restart | Campaign lost (in-memory only); SSE returns 404 on reconnect |
