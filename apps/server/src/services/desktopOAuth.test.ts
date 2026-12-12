import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { callbackHtml, createOAuthChallenge, matchesOAuthState } from "./desktopOAuth.js";

it("creates independent sign-ins with unpadded base64url S256 challenges", () => {
  const { codeVerifier, codeChallenge, state } = createOAuthChallenge();
  expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(codeChallenge).toBe(createHash("sha256").update(codeVerifier).digest("base64url"));
  expect(state).toMatch(/^[a-f0-9]{48}$/);
  const next = createOAuthChallenge();
  expect(next.codeVerifier).not.toBe(codeVerifier);
  expect(next.state).not.toBe(state);
});

it("matches only the callback for this sign-in, including when the returned bytes have a different length", () => {
  const { state } = createOAuthChallenge();
  const url = new URL("http://127.0.0.1/callback");
  expect(matchesOAuthState(url, state)).toBe(false);
  for (const returned of [state, createOAuthChallenge().state, state.slice(1), "é".repeat(state.length)]) {
    url.searchParams.set("state", returned);
    expect(matchesOAuthState(url, state)).toBe(returned === state);
  }
});

it("escapes both the title and account names shown on the callback page", () => {
  const html = callbackHtml("Sign-in <done>", 'Use "A & B" <studio>', true);
  expect(html).toContain("<title>Sign-in &lt;done&gt; — Scarlet</title>");
  expect(html).toContain("<h1>Sign-in &lt;done&gt;</h1>");
  expect(html).toContain("<p>Use &quot;A &amp; B&quot; &lt;studio&gt;</p>");
});
