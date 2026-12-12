/** Shared parts of the desktop OAuth sign-in. Each connector owns its listener, scopes and account checks. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Server, ServerResponse } from "node:http";

export function createOAuthChallenge() {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge, state: randomBytes(24).toString("hex") };
}

export function matchesOAuthState(url: URL, expected: string): boolean {
  const actual = Buffer.from(url.searchParams.get("state") ?? "");
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export function finishCallbackResponse(res: ServerResponse, statusCode: number, html: string, server?: Server): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(html, () => {
    try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  });
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function callbackHtml(title: string, body: string, ok: boolean): string {
  const dot = ok ? "#7ed4b3" : "#ffa09c";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — Scarlet</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #101010; color: #f1f1f1; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  .card { max-width: 420px; padding: 24px 28px; border-radius: 12px; background: #181818; border: 1px solid #333; }
  .row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 999px; background: ${dot}; flex: none; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  p { margin: 0; color: #b2b2b2; font-size: 13px; }
</style>
</head>
<body>
  <div class="card">
    <div class="row"><span class="dot"></span><h1>${escapeHtml(title)}</h1></div>
    <p>${escapeHtml(body)}</p>
  </div>
</body>
</html>`;
}
