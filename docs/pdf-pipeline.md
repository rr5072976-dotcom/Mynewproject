# HTML-to-PDF Pipeline

## Why Puppeteer?

The app generates PDFs from arbitrary HTML templates supplied by the user. Puppeteer + Chromium is used because:

1. **Pixel-perfect rendering** — Chrome's print engine renders CSS exactly as a browser would, including custom fonts, flexbox, grid, and modern CSS
2. **No server-side HTML parser needed** — the full browser handles all rendering complexity
3. **A4 output with proper margins** — Chromium's PDF API handles page breaks, headers, and print media queries correctly

Alternatives considered:
- **wkhtmltopdf** — abandonware, poor CSS support
- **html-pdf / node-html-pdf** — same rendering engine but less maintained, no headless mode control
- **puppeteer-html-pdf** — wrapper that restarts browser per call (too slow for bulk campaigns)

---

## Architecture: Browser Singleton + Page Pool

### Why a Singleton Browser?
Launching a new Chromium instance takes **2-5 seconds** and ~150MB RAM. Restarting it for every PDF request would make campaigns unusably slow. The browser is launched once and kept alive.

### Why a Page Pool?
Each Chromium page (tab) uses ~30-50MB RAM. Creating a new page per request is expensive. A pool of reusable pages amortizes this cost. Concurrency is capped at `PAGE_POOL_MAX = 2` to balance throughput against memory pressure.

### How the Pool Works

```
acquirePage():
  if idle pages available → take one immediately
  else if activePageCount < PAGE_POOL_MAX → create new page
  else → queue and wait (Promise) until a page is released

releasePage(page):
  if waiters in queue → hand page directly to next waiter
  else → push back to idle pool
```

This means at most 2 pages are active simultaneously. Additional requests queue until a page is free.

### Browser Crash Recovery

```typescript
browser.on("disconnected", () => {
  _browser = null;
  _browserLaunching = null;
  _clearPagePool();
});
```

If Chromium crashes or is killed, all pooled pages are discarded and the next `getBrowser()` call re-launches a fresh instance. The page pool starts fresh.

---

## Chromium Resolution

At startup, the app resolves the Chromium executable path using a priority list:

```typescript
async function resolveChromiumPath(): Promise<string> {
  // 1. Puppeteer's bundled Chromium (if downloaded)
  const bundled = await Promise.resolve(puppeteer.executablePath()); // async in v25+
  if (bundled && fs.existsSync(bundled)) return bundled;

  // 2. System Chromium from PATH or Nix store
  for (const bin of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
    const p = execSync(`which ${bin}`).trim();
    if (p && fs.existsSync(p)) return p;
  }

  throw new Error("No Chromium executable found");
}
```

In the Replit environment, `PUPPETEER_SKIP_DOWNLOAD=true` prevents bundled Chromium download. The system Chromium from Nix (`chromium` package in `replit.nix`) is used instead.

**Current Nix Chromium path:**
```
/nix/store/qa9cnw4v5xkxyip6mb9kxqfq1z4x2dx1-chromium-138.0.7204.100/bin/chromium
```
(Path includes hash — changes on Nix package updates, but `which chromium` always resolves it correctly.)

---

## Launch Arguments

```typescript
puppeteer.launch({
  executablePath,
  headless: true,
  timeout: 60000,          // 60s launch timeout (default 30s was too short)
  args: [
    "--no-sandbox",                    // Required in container environments
    "--disable-setuid-sandbox",        // Same
    "--disable-gpu",                   // No GPU in server environment
    "--disable-dev-shm-usage",         // /dev/shm is small in containers; use /tmp instead
    "--disable-software-rasterizer",   // Avoid CPU-based rasterizer overhead
    "--no-zygote",                     // Prevents fork issues in sandboxed environments
    "--disable-extensions",            // Unnecessary in headless mode
    "--disable-background-networking", // Reduces noise
    "--disable-default-apps",          // Same
    "--mute-audio",                    // No audio needed
  ],
})
```

**Critical args and why they matter:**

| Arg | Why |
|---|---|
| `--no-sandbox` | Containers don't have kernel namespaces for Chrome's sandbox |
| `--disable-dev-shm-usage` | Default `/dev/shm` (64MB) causes crashes when rendering large HTML |
| `--no-zygote` | Without it, Chromium tries to fork a zygote process which can fail in restricted environments |
| ~~`--single-process`~~ | **Removed — causes WS endpoint timeout.** This flag breaks Puppeteer's WebSocket communication channel |

---

## Rendering Process

```typescript
async function renderHtmlToPdf(html: string) {
  const page = await acquirePage();
  try {
    // 1. Load HTML content
    await page.setContent(html, {
      waitUntil: "domcontentloaded",  // NOT "networkidle0" — invalid in Puppeteer v25
      timeout: 20_000,
    });

    // 2. Generate PDF
    const raw = await page.pdf({
      format: "A4",
      printBackground: true,          // Renders background colors/images
      margin: { top: "15mm", bottom: "15mm", left: "15mm", right: "15mm" },
    });

    return { pdfBuffer: Buffer.from(raw), htmlRenderMs, pdfMs };
  } finally {
    releasePage(page);  // Always return page to pool, even on error
  }
}
```

**`waitUntil` options — only these are valid in Puppeteer v25+:**
- `"load"` — waits for `window.load` event
- `"domcontentloaded"` — waits for DOM parsing only (fastest, used here)
- `"networkidle2"` — waits until ≤2 network connections for 500ms
- ~~`"networkidle0"`~~ — **removed in v25**, causes `unsupported waitUntil option` error

**Why `"domcontentloaded"` instead of `"load"`?**
The HTML templates are self-contained (inline CSS, no external resources). `domcontentloaded` fires as soon as the DOM is parsed — no need to wait for external resources that don't exist.

---

## Request Interception (Performance Optimization)

```typescript
async function _setupPage(page: Page): Promise<void> {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const t = req.resourceType();
    if (["document", "stylesheet", "font", "image", "script"].includes(t)) req.continue();
    else req.abort();   // Block: media, websocket, xhr, fetch, etc.
  });
}
```

This prevents the browser from making network requests for external resources during rendering, which would slow down PDF generation and potentially leak data.

---

## Campaign PDF Management

During a campaign, PDFs are written to a temporary directory:

```
/tmp/campaign-{uuid}/
  pdf-0.pdf    ← recipient 0
  pdf-1.pdf    ← recipient 1
  ...
```

**Lifecycle:**
1. Directory created when campaign starts (if PDF template provided)
2. Each PDF written after successful `renderHtmlToPdf()`
3. PDF read and base64-encoded immediately before sending the email
4. PDF deleted from disk immediately after the email is sent (`fs.unlinkSync`)
5. Entire directory forcibly removed on campaign completion

This minimizes disk space usage — only the current recipient's PDF occupies disk at send time.

---

## Performance Characteristics

Typical timings (Replit environment, Chromium 138):

| Operation | Typical Duration |
|---|---|
| Browser cold start | 3–8 seconds |
| PDF from simple HTML | 200–600ms |
| PDF from complex HTML | 500–1500ms |
| Email send (Gmail API) | 300–800ms |

**Campaign throughput example** (100 recipients, with PDF):
- Stage 1 (PDF generation): ~60–150 seconds (sequential, 2-page pool)
- Stage 2 (sending): ~60–80 seconds (sequential Gmail API calls)
- Total: ~2–4 minutes

The page pool with `PAGE_POOL_MAX = 2` means two PDFs can be generated concurrently. In practice the campaign loop is sequential (one recipient at a time) to avoid overwhelming the Gmail API send quota.

---

## Retry Logic

Each PDF generation attempt is retried up to `PDF_RETRY_MAX = 2` times (3 total attempts):

```
Attempt 1 → fail → log warning "retrying…"
Attempt 2 → fail → log warning "retrying…"
Attempt 3 → fail → log error "permanently failed" → mark recipient pdfStatus="failed"
```

A recipient whose PDF failed permanently still has their email sent — without an attachment — to avoid blocking the campaign.

---

## Known Issues and Limitations

See [known-issues.md](./known-issues.md) for the full list. Key PDF-related ones:

- Chromium takes 3–8 seconds on first launch (warm-up time)
- External fonts/images in HTML templates may not render if blocked by request interception
- `/dev/shm` memory limits can cause crashes with very large HTML (use `--disable-dev-shm-usage`)
- Page pool max of 2 limits concurrent PDF generation — tuning this trades memory for speed
