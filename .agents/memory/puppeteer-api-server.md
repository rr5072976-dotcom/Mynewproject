---
name: Puppeteer in api-server
description: Puppeteer v25 quirks encountered in the Gmail API Tester api-server route.
---

In puppeteer v25 (`^25.3.0`), `puppeteer.executablePath()` returns `Promise<string>`, not `string`. Always `await Promise.resolve(puppeteer.executablePath())` to handle both sync and async signatures.

`waitUntil: "networkidle0"` is not valid in v25. Valid values for `page.setContent()` are `"load" | "domcontentloaded"`. Use `"domcontentloaded"` for HTML-to-PDF flows.

**Why:** TypeScript compile errors (TS2345, TS2322) will block the api-server build if these are wrong.

**How to apply:** Any time puppeteer is used in the api-server, check these two patterns first.
