import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WsEvent, YouTubeConnectionStatus } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { editorToken } from "../auth.js";
import { HttpError } from "../errors.js";
import {
  getValidYouTubeAccessToken,
  getYouTubeStatus,
  markYouTubeNeedsReconnect,
} from "./youtubeAuth.js";

const blockedRemovals = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmSync(...args: Parameters<typeof fs.rmSync>) {
    if (blockedRemovals.has(String(args[0]))) throw Object.assign(new Error("private storage detail"), { code: "EACCES" });
    fs.rmSync(...args);
  } };
});

// Windows makes a file owner-only by launching PowerShell (`restrictWindowsAccess`). No test launches it: this stands in
// for it and is reached only while a test says the platform is Windows (`onWindows`).
const windowsAccess = vi.hoisted(() => ({ restricted: [] as string[], fail: undefined as Error | undefined }));
vi.mock("../privateStorage.js", () => ({
  restrictWindowsAccess: (path: string) => {
    windowsAccess.restricted.push(path);
    if (windowsAccess.fail) throw windowsAccess.fail;
  },
}));
// The Google app built into a packaged build (`youtubeClient.ts`) is empty in the source: a test fills it in to stand in for one.
const builtIn = vi.hoisted(() => ({ id: "", secret: "" }));
vi.mock("./youtubeClient.js", () => ({
  get DEFAULT_YOUTUBE_CLIENT_ID() { return builtIn.id; },
  get DEFAULT_YOUTUBE_CLIENT_SECRET() { return builtIn.secret; },
}));
const realPlatform = process.platform;
/** Has the engine take this computer for Windows until the test ends. Gives the files it made owner-only, in order. */
function onWindows(fail?: Error): string[] {
  windowsAccess.restricted.length = 0;
  windowsAccess.fail = fail;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  return windowsAccess.restricted;
}

// Google is a fake fetch: every test says how it answers, and nothing leaves the machine. The loopback sign-in
// listener is real and is reached with the real fetch on 127.0.0.1, as the browser would.
const GOOGLE = "https://google.test";
const CLIENT_ID = "env-client-id-123456789.apps.googleusercontent.com";

interface Call { url: URL; method: string; form: URLSearchParams; headers: Headers }
type Reply = (call: Call) => Response | Promise<Response>;

let directory: string;
let calls: Call[];
let reply: Reply;
let logs: string[];
const opened: ScarletApp[] = [];

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const channelReply = (snippet: Record<string, unknown> = { title: "Scarlet Studio", customUrl: "@scarlet", thumbnails: { default: { url: "https://img.test/a.jpg" } } }) =>
  json(200, { items: [{ id: "UC_1", snippet }] });

function google(overrides: { token?: Reply; channels?: Reply; revoke?: Reply } = {}): Reply {
  return call => {
    if (call.url.pathname === "/token") {
      if (overrides.token) return overrides.token(call);
      return call.form.get("grant_type") === "refresh_token"
        ? json(200, { access_token: "ya29.refreshed", expires_in: 3600 })
        : json(200, { access_token: "ya29.first", refresh_token: "1//refresh-one", expires_in: 3600, scope: "s" });
    }
    if (call.url.pathname === "/youtube/v3/channels") return overrides.channels ? overrides.channels(call) : channelReply();
    if (call.url.pathname === "/revoke") return overrides.revoke ? overrides.revoke(call) : new Response(null, { status: 200 });
    return new Response("not found", { status: 404 });
  };
}

const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const call: Call = {
    url: new URL(String(input)),
    method: init.method ?? "GET",
    form: new URLSearchParams(typeof init.body === "string" ? init.body : ""),
    headers: new Headers(init.headers),
  };
  calls.push(call);
  return reply(call);
}) as typeof fetch;

function makeApp(env: NodeJS.ProcessEnv = { SCARLET_YOUTUBE_CLIENT_ID: CLIENT_ID }) {
  const scarlet = createApp({
    dataDir: mkdtempSync(join(directory, "lib-")),
    skillsSeedDir: join(directory, "empty-seed"),
    env,
    log: line => logs.push(line),
    youtube: {
      authBaseUrl: `${GOOGLE}/auth`,
      tokenUrl: `${GOOGLE}/token`,
      revokeUrl: `${GOOGLE}/revoke`,
      apiBaseUrl: `${GOOGLE}/`,
      oauthTimeoutMs: 30_000,
      fetch: fakeFetch,
    },
  });
  opened.push(scarlet);
  const token = editorToken(scarlet.ctx);
  const api = async <T = { status: YouTubeConnectionStatus }>(method: string, path: string, body?: unknown) => {
    const res = await scarlet.app.request(`/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : undefined) as T };
  };
  const events: YouTubeConnectionStatus[] = [];
  scarlet.ctx.bus.on("ws", (ev: WsEvent) => { if (ev.type === "youtube.connection.updated") events.push(ev.status); });
  return { scarlet, ctx: scarlet.ctx, api, events };
}

/** An older engine's plain token file, which the store still reads. */
function seedLegacyTokens(app: ReturnType<typeof makeApp>, tokens: Record<string, unknown>) {
  writeFileSync(app.ctx.paths.youtubeAuth, JSON.stringify({ version: 1, ...tokens }), { mode: 0o600 });
}

async function startSignIn(app: ReturnType<typeof makeApp>) {
  const start = await app.api<{ authUrl: string; status: YouTubeConnectionStatus }>("POST", "/settings/youtube/connect", {});
  expect(start.status).toBe(200);
  const authUrl = new URL(start.json.authUrl);
  return { authUrl, redirectUri: authUrl.searchParams.get("redirect_uri")!, state: authUrl.searchParams.get("state")!, status: start.json.status };
}

async function callback(redirectUri: string, query: string) {
  const res = await fetch(`${redirectUri}?${query}`);
  return { status: res.status, html: await res.text() };
}

async function connect(app: ReturnType<typeof makeApp>) {
  const { redirectUri, state } = await startSignIn(app);
  const res = await callback(redirectUri, `code=good-code&state=${encodeURIComponent(state)}`);
  expect(res.status).toBe(200);
  return res;
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(HttpError);
  return err as HttpError;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-youtube-auth-test-"));
  calls = [];
  logs = [];
  reply = google();
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
  blockedRemovals.clear();
  windowsAccess.fail = undefined;
  builtIn.id = "";
  builtIn.secret = "";
  while (opened.length) await opened.pop()!.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("masks short and long client ids in the status hint", async () => {
  expect(getYouTubeStatus(makeApp({ SCARLET_YOUTUBE_CLIENT_ID: "short-id" }).ctx).clientIdHint).toBe("shor…");
  expect(getYouTubeStatus(makeApp().ctx).clientIdHint).toBe("env-clie…sercontent.com");
});

it("reads an older plain token file and encrypts it on the next save", async () => {
  const app = makeApp();
  seedLegacyTokens(app, {
    accessToken: "ya29.legacy",
    connectedAt: "2026-01-02T03:04:05.000Z",
    channel: { id: "UC_old", title: "Old Channel" },
    expiresAt: Date.now() + 3_600_000,
  });
  const status = getYouTubeStatus(app.ctx);
  expect(status).toMatchObject({ state: "connected", channel: { title: "Old Channel" }, connectedAt: "2026-01-02T03:04:05.000Z" });
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.legacy");
  expect(calls).toHaveLength(0);

  const saved = await app.api("PUT", "/settings/youtube/config", { clientSecret: "secret-xyz" });
  expect(saved.json.status).toMatchObject({ state: "connected", hasCustomClientSecret: true, configSource: "env" });
  const raw = readFileSync(app.ctx.paths.youtubeAuth, "utf8");
  expect(JSON.parse(raw).v).toBe(2);
  expect(raw).not.toContain("ya29.legacy");
  expect(raw).not.toContain("secret-xyz");
  if (process.platform !== "win32") {
    expect(statSync(app.ctx.paths.youtubeAuth).mode & 0o077).toBe(0);
  }
});

it("gives an older token file without an expiry an hour and treats odd channel data as no channel", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.no-expiry", refreshToken: 7, scope: 3, channel: "not-an-object" });
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.no-expiry");
  const status = getYouTubeStatus(app.ctx);
  expect(status.state).toBe("connected");
  expect(status.channel).toBeUndefined();
  expect(Date.parse(status.connectedAt!)).not.toBeNaN();
});

it("treats an unreadable, odd, tampered or keyless credential file as signed out", async () => {
  const app = makeApp();
  const file = app.ctx.paths.youtubeAuth;
  for (const content of ["not json", "42", "null", "   "]) {
    writeFileSync(file, content, { mode: 0o600 });
    expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
  }
  // A file loosened by hand is made owner-only again when it is read.
  writeFileSync(file, "{}");
  chmodSync(file, 0o644);
  getYouTubeStatus(app.ctx);
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o077).toBe(0);
  }

  await connect(app);
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  const envelope = JSON.parse(readFileSync(file, "utf8")) as { data: string };
  const tampered = Buffer.from(envelope.data, "base64");
  tampered[0] = tampered[0]! ^ 0xff;
  writeFileSync(file, JSON.stringify({ ...envelope, data: tampered.toString("base64") }), { mode: 0o600 });
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");

  await connect(app);
  unlinkSync(app.ctx.paths.youtubeKey);
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
  writeFileSync(app.ctx.paths.youtubeKey, "not-a-key\n", { mode: 0o600 });
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
});

it("reads a custom client saved as a plain object and removes the file once every custom setting is cleared", async () => {
  const app = makeApp({});
  writeFileSync(app.ctx.paths.youtubeAuth, JSON.stringify({ customClientId: "plain-client-0123456789.apps" }), { mode: 0o600 });
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ configured: true, configSource: "custom", hasCustomClientId: true, hasCustomClientSecret: false });

  const cleared = await app.api("PUT", "/settings/youtube/config", { clientId: "", clientSecret: "   " });
  expect(cleared.status).toBe(200);
  expect(cleared.json.status).toMatchObject({ configured: false, configSource: "none", state: "disconnected" });
  expect(cleared.json.status.clientIdHint).toBeUndefined();
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
  // Clearing again with nothing stored is harmless.
  expect((await app.api("PUT", "/settings/youtube/config", { clientId: "" })).json.status.configured).toBe(false);
  expect(logs).toContain("[youtube] updated OAuth client configuration");
});

it("signs in with the Google app built into the build when nothing else is set, after the environment's and the editor's own", async () => {
  // Nothing built in, nothing saved: Connect has no app to sign in with, and says so plainly.
  const bare = makeApp({});
  expect(getYouTubeStatus(bare.ctx)).toMatchObject({ configured: false, configSource: "none" });
  const refused = await bare.api<{ error: { code: string; message: string } }>("POST", "/settings/youtube/connect", {});
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.json)).toContain("This build can’t sign in to YouTube by itself yet.");

  // A built-in client ID without its built-in secret (e.g., a plain source build) is treated as unconfigured so
  // Connect doesn't send the editor through Google sign-in only to fail at token exchange.
  builtIn.id = "builtin-client-0123456789.apps.googleusercontent.com";
  builtIn.secret = "";
  expect(getYouTubeStatus(makeApp({}).ctx)).toMatchObject({ configured: false, configSource: "none" });
  const envSecretOnly = makeApp({ SCARLET_YOUTUBE_CLIENT_SECRET: "dev-env-secret" });
  expect(getYouTubeStatus(envSecretOnly.ctx)).toMatchObject({
    configured: true,
    configSource: "env",
    clientIdHint: "builtin-…sercontent.com",
  });

  // A build with both its own ID and secret is ready at once, and reads as Scarlet's own, as the environment's does.
  builtIn.secret = "builtin-secret";
  const app = makeApp({});
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ configured: true, configSource: "env", clientIdHint: "builtin-…sercontent.com", hasCustomClientId: false });
  const { authUrl, redirectUri, state } = await startSignIn(app);
  expect(authUrl.searchParams.get("client_id")).toBe(builtIn.id);
  await callback(redirectUri, `code=good-code&state=${encodeURIComponent(state)}`);
  const exchange = calls.find(c => c.url.pathname === "/token")!;
  expect(exchange.form.get("client_id")).toBe(builtIn.id);
  expect(exchange.form.get("client_secret")).toBe("builtin-secret");
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");

  // The editor's own app, once saved, is used in its place, and removing it goes back to the built-in one.
  const own = await app.api("PUT", "/settings/youtube/config", { clientId: "own-client-0123456789.apps.googleusercontent.com" });
  expect(own.json.status).toMatchObject({ configured: true, configSource: "custom", clientIdHint: "own-clie…sercontent.com" });
  const removed = await app.api("PUT", "/settings/youtube/config", { clientId: null, clientSecret: null });
  expect(removed.json.status).toMatchObject({ configured: true, configSource: "env", hasCustomClientId: false });

  // The environment's still comes first.
  expect(getYouTubeStatus(makeApp().ctx).clientIdHint).toBe("env-clie…sercontent.com");
});

it("ignores requests to other paths on the sign-in listener and keeps waiting", async () => {
  const app = makeApp();
  const { redirectUri } = await startSignIn(app);
  const res = await fetch(new URL("/favicon.ico", redirectUri));
  expect(res.status).toBe(404);
  expect(await res.text()).toBe("Not found");
  expect(getYouTubeStatus(app.ctx).state).toBe("connecting");
});

it("says plainly when the editor cancels Google sign-in or Google reports another error", async () => {
  const app = makeApp();
  let { redirectUri, state } = await startSignIn(app);
  let res = await callback(redirectUri, `error=access_denied&state=${state}`);
  expect(res.status).toBe(200);
  expect(res.html).toContain("Google sign-in was cancelled. You can close this tab and return to Scarlet.");
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "error", error: "Google sign-in was cancelled." });
  await expect(fetch(redirectUri)).rejects.toThrow();
  expect(calls).toHaveLength(0);

  ({ redirectUri, state } = await startSignIn(app));
  expect(getYouTubeStatus(app.ctx).error).toBeUndefined();
  res = await callback(redirectUri, `error=server_error&state=${state}`);
  expect(res.html).toContain("Google couldn’t complete sign-in. Try again.");
  expect(app.events.at(-1)).toMatchObject({ state: "error", error: "Google couldn’t complete sign-in. Try again." });
  expect(logs).toContain("[youtube] oauth callback returned error: server_error");
});

it("asks to try again when Google returns no sign-in code", async () => {
  const app = makeApp();
  const { redirectUri, state } = await startSignIn(app);
  const res = await callback(redirectUri, `state=${state}`);
  expect(res.status).toBe(400);
  expect(res.html).toContain("Missing authorization code.");
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "error", error: "Google didn’t return a sign-in code. Try again." });
});

it("escapes the page text and sends the env client secret when exchanging the code", async () => {
  const app = makeApp({ SCARLET_YOUTUBE_CLIENT_ID: CLIENT_ID, SCARLET_YOUTUBE_CLIENT_SECRET: "env-secret" });
  reply = google({ channels: () => channelReply({ title: "<Tom & \"Jerry\">", customUrl: "tomjerry" }) });
  const res = await connect(app);
  expect(res.html).toContain("Connected as &lt;Tom &amp; &quot;Jerry&quot;&gt;.");
  const exchange = calls.find(c => c.url.pathname === "/token")!;
  expect(exchange.form.get("grant_type")).toBe("authorization_code");
  expect(exchange.form.get("client_secret")).toBe("env-secret");
  expect(exchange.form.get("code")).toBe("good-code");
  const channelCall = calls.find(c => c.url.pathname === "/youtube/v3/channels")!;
  expect(channelCall.url.toString()).toBe(`${GOOGLE}/youtube/v3/channels?part=snippet&mine=true`);
  expect(channelCall.headers.get("authorization")).toBe("Bearer ya29.first");
  const status = getYouTubeStatus(app.ctx);
  expect(status.channel).toEqual({ id: "UC_1", title: "<Tom & \"Jerry\">", handle: "@tomjerry" });
});

it("tells the editor when Google rejects the OAuth client", async () => {
  const app = makeApp();
  reply = google({ token: () => json(401, { error: "invalid_client" }) });
  const { redirectUri, state } = await startSignIn(app);
  const res = await callback(redirectUri, `code=c&state=${state}`);
  const message = "Google didn’t accept this Google app. Check its Client ID and secret in Settings and try again.";
  expect(res.html).toContain(message);
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "error", error: message });
  expect(logs).toContain("[youtube] oauth token exchange failed: youtube_invalid_client");
});

it("explains when Google rejects a sign-in for a missing client secret", async () => {
  const app = makeApp();
  reply = google({ token: () => json(400, { error: "invalid_request", error_description: "client_secret is missing." }) });
  const { redirectUri, state } = await startSignIn(app);
  const res = await callback(redirectUri, `code=c&state=${state}`);
  const message = "Google requires this app’s Client secret to finish sign-in. Paste both the Client ID and Client secret in Settings and try again.";
  expect(res.html).toContain(message);
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "error", error: message });
  expect(logs).toContain("[youtube] oauth token exchange failed: youtube_missing_client_secret");
});

it("asks to connect again when the code exchange fails in any other way", async () => {
  const app = makeApp();
  for (const token of [
    () => new Response("<html>bad gateway</html>", { status: 502 }),
    () => json(200, { token_type: "Bearer" }),
  ]) {
    reply = google({ token });
    const { redirectUri, state } = await startSignIn(app);
    await callback(redirectUri, `code=c&state=${state}`);
    expect(getYouTubeStatus(app.ctx).error).toBe("Couldn’t complete Google sign-in. Try connecting again.");
  }
  expect(logs).toContain("[youtube] oauth token exchange failed: token_exchange_failed");
});

it("keeps unexpected sign-in failures to a plain sentence", async () => {
  const app = makeApp();
  reply = google({ token: () => { throw new TypeError("fetch failed: secret-host"); } });
  const { redirectUri, state } = await startSignIn(app);
  const res = await callback(redirectUri, `code=c&state=${state}`);
  expect(res.html).toContain("Couldn’t finish connecting YouTube. Try again.");
  expect(res.html).not.toContain("secret-host");
  expect(getYouTubeStatus(app.ctx).error).toBe("Couldn’t finish connecting YouTube. Try again.");
  expect(logs).toContain("[youtube] oauth token exchange failed: unknown");
});

it("explains when the channel can't be read or the account has no channel", async () => {
  const app = makeApp();
  reply = google({ channels: () => json(403, { error: { message: "forbidden" } }) });
  let { redirectUri, state } = await startSignIn(app);
  await callback(redirectUri, `code=c&state=${state}`);
  expect(getYouTubeStatus(app.ctx).error).toBe("Signed in to Google, but couldn’t read your YouTube channel.");

  for (const channels of [() => json(200, { items: [] }), () => new Response("garbage", { status: 200 }), () => json(200, { items: [{ id: "UC_2", snippet: {} }] })]) {
    reply = google({ channels });
    ({ redirectUri, state } = await startSignIn(app));
    await callback(redirectUri, `code=c&state=${state}`);
    expect(getYouTubeStatus(app.ctx)).toMatchObject({
      state: "error",
      error: "This Google account doesn’t have a YouTube channel yet. Create one on YouTube, then connect again.",
    });
  }
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
});

it("shows the connected channel while reconnecting and keeps the refresh token Google doesn't resend", async () => {
  const app = makeApp();
  await connect(app);
  const first = getYouTubeStatus(app.ctx);

  const again = await startSignIn(app);
  expect(again.status).toMatchObject({ state: "connecting", channel: { id: "UC_1", title: "Scarlet Studio", handle: "@scarlet", thumbnailUrl: "https://img.test/a.jpg" }, connectedAt: first.connectedAt });
  // Google sends no refresh token on a repeat consent, and a lifetime too short to trust.
  reply = google({
    token: call => call.form.get("grant_type") === "refresh_token"
      ? json(200, { access_token: "ya29.after-refresh", expires_in: "soon" })
      : json(200, { access_token: "ya29.second", expires_in: 10 }),
    channels: () => channelReply({ title: "Renamed" }),
  });
  await callback(again.redirectUri, `code=c2&state=${again.state}`);
  expect(getYouTubeStatus(app.ctx).channel).toEqual({ id: "UC_1", title: "Renamed" });

  // Sixty seconds of life is inside the two-minute margin, so the first use refreshes with the kept token.
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.after-refresh");
  const refresh = calls.filter(c => c.url.pathname === "/token").at(-1)!;
  expect(refresh.form.get("refresh_token")).toBe("1//refresh-one");
  expect(refresh.form.get("client_id")).toBe(CLIENT_ID);
  expect(refresh.form.has("client_secret")).toBe(false);
  // A non-numeric lifetime counts as an hour, so the next use doesn't refresh again.
  const before = calls.length;
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.after-refresh");
  expect(calls).toHaveLength(before);
});

it("never refreshes a different channel with the previous channel's sign-in", async () => {
  const app = makeApp();
  await connect(app);
  reply = google({
    token: () => json(200, { access_token: "ya29.second", expires_in: 60 }),
    channels: () => json(200, { items: [{ id: "UC_2", snippet: { title: "Second channel" } }] }),
  });
  await connect(app);
  expect(getYouTubeStatus(app.ctx).channel?.id).toBe("UC_2");
  await expect(getValidYouTubeAccessToken(app.ctx)).rejects.toMatchObject({ code: "youtube_reconnect_required" });
  expect(calls.some(c => c.form.get("grant_type") === "refresh_token")).toBe(false);
});

it("closes the waiting listener when a new sign-in starts or the engine shuts down", async () => {
  const app = makeApp();
  const first = await startSignIn(app);
  const second = await startSignIn(app);
  expect(second.redirectUri).not.toBe(first.redirectUri);
  await expect(fetch(first.redirectUri)).rejects.toThrow();
  // The first tab's answer no longer matches the sign-in that is waiting.
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "connecting", authUrl: second.authUrl.toString() });

  opened.splice(opened.indexOf(app.scarlet), 1);
  await app.ctx.close();
  await expect(fetch(second.redirectUri)).rejects.toThrow();
});

it("disconnects even when Google's revoke address can't be reached, revoking the access token when there is no refresh token", async () => {
  const app = makeApp();
  // A missing token means Scarlet cannot confirm the grant was revoked, even if sign-out succeeded.
  const absent = await app.api("POST", "/settings/youtube/disconnect", {});
  expect(absent.json).toMatchObject({ status: { state: "disconnected" }, revocationUnconfirmed: true });
  expect(calls).toHaveLength(0);

  seedLegacyTokens(app, { accessToken: "ya29.only-access", expiresAt: Date.now() + 3_600_000 });
  reply = google({ revoke: () => { throw new TypeError("fetch failed"); } });
  const res = await app.api("POST", "/settings/youtube/disconnect", {});
  expect(res.status).toBe(200);
  expect(res.json).toMatchObject({ status: { state: "disconnected" }, revocationUnconfirmed: true });
  expect(calls.map(c => [c.url.pathname, c.form.get("token")])).toEqual([["/revoke", "ya29.only-access"]]);
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
});

it.each(["success", "rejection", "timeout"])("reports the result of Google revocation separately from local sign-out (%s)", async outcome => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.old", refreshToken: "1//old", expiresAt: Date.now() + 3_600_000 });
  let removedBeforeRevocation = false;
  reply = google({ revoke: () => {
    removedBeforeRevocation = !existsSync(app.ctx.paths.youtubeAuth);
    if (outcome === "timeout") throw new DOMException("timeout detail", "TimeoutError");
    return json(outcome === "success" ? 200 : 503, { error: "Google response detail" });
  } });
  const result = await app.api("POST", "/settings/youtube/disconnect", {});
  expect(result.status).toBe(200);
  expect(removedBeforeRevocation).toBe(true);
  expect(result.json.status.state).toBe("disconnected");
  if (outcome === "success") expect(result.json).not.toHaveProperty("revocationUnconfirmed");
  else expect(result.json).toHaveProperty("revocationUnconfirmed", true);
  expect(app.events.at(-1)?.state).toBe("disconnected");
  expect(calls.map(c => c.form.get("token"))).toEqual(["1//old"]);
  expect(JSON.stringify([result, logs, app.events])).not.toMatch(/ya29\.old|1\/\/old|timeout detail|Google response detail/);
});

it.each([200, 503])("reports local removal failure, still attempts revocation (HTTP %i) and ignores a late refresh", async status => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.old", refreshToken: "1//old", expiresAt: Date.now() - 1 });
  blockedRemovals.add(app.ctx.paths.youtubeAuth);
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({
    token: async () => { await gate; return json(200, { access_token: "ya29.late" }); },
    revoke: () => new Response(null, { status }),
  });
  const refresh = rejection(getValidYouTubeAccessToken(app.ctx));
  await until(() => calls.some(c => c.url.pathname === "/token"));
  const result = await app.api<{ error: { code: string; message: string } }>("POST", "/settings/youtube/disconnect", {});
  answer();
  expect(await refresh).toMatchObject({ code: "youtube_not_connected" });
  expect(result.status).toBe(500);
  expect(result.json.error.code).toBe("youtube_storage");
  expect(result.json.error.message).toContain("Couldn’t remove your YouTube sign-in on this computer");
  expect(result.json.error.message).toContain(status === 200 ? "Google confirmed" : "Google Account");
  expect(calls.at(-1)?.form.get("token")).toBe("1//old");
  expect(JSON.stringify([result, logs])).not.toMatch(/private storage detail|ya29\.old|1\/\/old|disconnected YouTube account/);
  expect(app.events).toEqual([]);
  expect(readFileSync(app.ctx.paths.youtubeAuth, "utf8")).toContain("ya29.old");
  blockedRemovals.clear();
  expect((await app.api("POST", "/settings/youtube/disconnect", {})).json.status.state).toBe("disconnected");
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
});

it("keeps a late revocation warning off a replacement sign-in", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.old" });
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ revoke: async () => { await gate; return new Response(null, { status: 503 }); } });
  const disconnect = app.api("POST", "/settings/youtube/disconnect", {});
  await until(() => calls.some(c => c.url.pathname === "/revoke"));
  seedLegacyTokens(app, { accessToken: "ya29.new" });
  answer();
  const result = await disconnect;
  expect(result.json.status.state).toBe("connected");
  expect(result.json).not.toHaveProperty("revocationUnconfirmed");
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.new");
});

it("asks to connect before uploading when there is no sign-in", async () => {
  const app = makeApp();
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 401, code: "youtube_not_connected", message: "Connect your YouTube account in Settings before uploading." });
});

it("asks to reconnect without calling Google once a sign-in is marked expired", async () => {
  const app = makeApp();
  const before = app.events.length;
  markYouTubeNeedsReconnect(app.ctx);
  expect(app.events).toHaveLength(before);

  await connect(app);
  markYouTubeNeedsReconnect(app.ctx);
  expect(getYouTubeStatus(app.ctx)).toMatchObject({
    state: "error",
    needsReconnect: true,
    error: "Your YouTube sign-in expired or was revoked. Reconnect your account.",
    channel: { title: "Scarlet Studio" },
  });
  expect(app.events.at(-1)?.needsReconnect).toBe(true);
  const count = calls.length;
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 401, code: "youtube_reconnect_required" });
  expect(err.message).toMatch(/Reconnect your account in Settings/);
  expect(calls).toHaveLength(count);

  // A forced refresh that works clears the mark.
  expect(await getValidYouTubeAccessToken(app.ctx, { forceRefresh: true })).toBe("ya29.refreshed");
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "connected" });
  expect(getYouTubeStatus(app.ctx).needsReconnect).toBeUndefined();
});

it("marks an expired sign-in without a refresh token as needing reconnect", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", expiresAt: Date.now() - 1000 });
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 401, code: "youtube_reconnect_required", message: "Your YouTube sign-in expired. Reconnect your account in Settings." });
  expect(calls).toHaveLength(0);
  expect(getYouTubeStatus(app.ctx).needsReconnect).toBe(true);
  expect(app.events.at(-1)?.state).toBe("error");
});

it("can't refresh once the OAuth client id has gone from Settings", async () => {
  const app = makeApp({});
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 401, code: "youtube_not_configured", message: "YouTube sign-in isn’t set up any more. Check Settings and reconnect YouTube." });
  expect(calls).toHaveLength(0);
});

it("sends a custom client's secret when refreshing and stores a rotated refresh token", async () => {
  const app = makeApp({});
  await app.api("PUT", "/settings/youtube/config", { clientId: "custom-client-1234567890", clientSecret: "custom-secret" });
  await connect(app);
  reply = google({ token: () => json(200, { access_token: "ya29.rotated", refresh_token: "1//refresh-two", expires_in: 3600 }) });
  expect(await getValidYouTubeAccessToken(app.ctx, { forceRefresh: true })).toBe("ya29.rotated");
  let refresh = calls.at(-1)!;
  expect(refresh.form.get("client_id")).toBe("custom-client-1234567890");
  expect(refresh.form.get("client_secret")).toBe("custom-secret");
  expect(refresh.form.get("refresh_token")).toBe("1//refresh-one");

  await getValidYouTubeAccessToken(app.ctx, { forceRefresh: true });
  refresh = calls.at(-1)!;
  expect(refresh.form.get("refresh_token")).toBe("1//refresh-two");
  expect(logs).toContain("[youtube] refreshed access token");
  expect(logs.join("\n")).not.toMatch(/refresh-two|custom-secret|ya29\.rotated/);
});

it("shares one refresh between uploads that ask at the same time", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ token: async () => { await gate; return json(200, { access_token: "ya29.shared", expires_in: 3600 }); } });
  const both = Promise.all([getValidYouTubeAccessToken(app.ctx), getValidYouTubeAccessToken(app.ctx)]);
  answer();
  expect(await both).toEqual(["ya29.shared", "ya29.shared"]);
  expect(calls.filter(c => c.url.pathname === "/token")).toHaveLength(1);
  // Once settled, a later forced refresh asks Google again.
  await getValidYouTubeAccessToken(app.ctx, { forceRefresh: true });
  expect(calls.filter(c => c.url.pathname === "/token")).toHaveLength(2);
});

it("reports being offline when Google can't be reached for a refresh", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  reply = google({ token: () => { throw new TypeError("fetch failed"); } });
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 503, code: "youtube_offline", message: "Couldn’t reach YouTube. Check your internet connection and try again." });
  expect(getYouTubeStatus(app.ctx).needsReconnect).toBeUndefined();
});

it("keeps the sign-in after a temporary Google error but asks to reconnect after a rejected one", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  reply = google({ token: () => json(503, { error: "backend_error" }) });
  let err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 502, code: "youtube_refresh_failed", message: "Couldn’t refresh your YouTube sign-in. Try again." });
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");

  reply = google({ token: () => new Response("unauthorized", { status: 401 }) });
  err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err).toMatchObject({ status: 401, code: "youtube_reconnect_required" });
  expect(getYouTubeStatus(app.ctx).needsReconnect).toBe(true);
  expect(logs).toContain("[youtube] token refresh rejected: reconnect required (HTTP 401)");
});

it("asks to reconnect when Google answers a refresh with invalid_grant on an unusual status", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  reply = google({ token: () => json(500, { error: "invalid_grant" }) });
  const err = await rejection(getValidYouTubeAccessToken(app.ctx));
  expect(err.code).toBe("youtube_reconnect_required");
  expect(getYouTubeStatus(app.ctx).needsReconnect).toBe(true);
});

/** One request sent exactly as written, which fetch would tidy first. Resolves with what came back, or with nothing after a wait. */
function rawRequest(redirectUri: string, target: string): Promise<string> {
  return new Promise(resolve => {
    const socket = connectSocket(Number(new URL(redirectUri).port), "127.0.0.1");
    let data = "";
    const done = () => { clearTimeout(timer); socket.destroy(); resolve(data); };
    const timer = setTimeout(done, 1500);
    socket.on("data", chunk => { data += String(chunk); });
    socket.on("close", done);
    socket.on("error", done);
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  });
}

/** What would have stopped the engine: cli.ts exits on either of these. */
function watchForCrashes() {
  const crashes: unknown[] = [];
  const note = (err: unknown) => { crashes.push(err); };
  process.on("unhandledRejection", note);
  process.on("uncaughtException", note);
  return { crashes, stop: () => { process.off("unhandledRejection", note); process.off("uncaughtException", note); } };
}

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(ready()).toBe(true);
};

it("answers a request the sign-in listener can't read instead of stopping the engine", async () => {
  const app = makeApp();
  const { redirectUri, state } = await startSignIn(app);
  const watch = watchForCrashes();
  try {
    for (const target of ["//", "/\\\\", "http://["]) {
      expect(await rawRequest(redirectUri, target)).toMatch(/^HTTP\/1\.1 400 /);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(watch.crashes).toEqual([]);
  } finally {
    watch.stop();
  }
  // The sign-in is still waiting, and the real answer still lands.
  expect(getYouTubeStatus(app.ctx).state).toBe("connecting");
  expect((await callback(redirectUri, `code=good-code&state=${state}`)).status).toBe(200);
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  expect(logs.join("\n")).not.toContain("good-code");
});

it("keeps the engine running when the sign-in's status can't be read after Google's answer", async () => {
  const app = makeApp();
  const { redirectUri, state } = await startSignIn(app);
  // A folder where the saved sign-in belongs can't be read, so the status can't be published.
  mkdirSync(app.ctx.paths.youtubeAuth);
  const watch = watchForCrashes();
  try {
    expect(await rawRequest(redirectUri, `/oauth/youtube/callback?error=access_denied&state=${state}`)).toMatch(/^HTTP\/1\.1 400 /);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(watch.crashes).toEqual([]);
  } finally {
    watch.stop();
  }
  expect(logs.some(line => line.startsWith("[youtube] oauth callback failed"))).toBe(true);
});

it("keeps the engine running when the sign-in times out and its status can't be read", async () => {
  const app = makeApp();
  app.ctx.options.youtube!.oauthTimeoutMs = 40;
  const { redirectUri } = await startSignIn(app);
  mkdirSync(app.ctx.paths.youtubeAuth);
  const watch = watchForCrashes();
  try {
    await until(() => logs.includes("[youtube] oauth timed out"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(watch.crashes).toEqual([]);
  } finally {
    watch.stop();
  }
  await expect(fetch(redirectUri)).rejects.toThrow();
});

it("on Windows, makes each sign-in file owner-only when it is written and once when read, not on every read", async () => {
  const app = makeApp();
  const other = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  const { youtubeAuth, youtubeKey } = app.ctx.paths;
  const restricted = onWindows();
  // A new file is written beside the saved one and moved over it, so what is restricted is the new file.
  const files = () => restricted.map(path => path.replace(/\.[0-9a-f-]{36}$/, " (new)"));

  // The status is read whenever the editor opens Settings or Export: the file is checked the first time only.
  for (let i = 0; i < 5; i++) expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  expect(files()).toEqual([youtubeAuth]);

  // A token refresh reads the saved sign-in several times and writes it once, with its key the first time.
  restricted.length = 0;
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.refreshed");
  expect(files()).toEqual([`${youtubeKey} (new)`, `${youtubeAuth} (new)`]);

  // What Scarlet wrote was restricted as it was written: reading it launches nothing.
  restricted.length = 0;
  for (let i = 0; i < 5; i++) expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.refreshed");
  expect(files()).toEqual([]);

  // Another library's files are their own.
  seedLegacyTokens(other, { accessToken: "ya29.other", expiresAt: Date.now() + 3600_000 });
  getYouTubeStatus(other.ctx);
  getYouTubeStatus(other.ctx);
  expect(files()).toEqual([other.ctx.paths.youtubeAuth]);
});

it("on Windows, checks a sign-in file again on the next read when it couldn't be made owner-only", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.kept", expiresAt: Date.now() + 3600_000 });
  const restricted = onWindows(new Error("powershell.exe could not be started"));
  expect(() => getYouTubeStatus(app.ctx)).toThrow("powershell.exe could not be started");
  expect(() => getYouTubeStatus(app.ctx)).toThrow("powershell.exe could not be started");
  expect(restricted).toEqual([app.ctx.paths.youtubeAuth, app.ctx.paths.youtubeAuth]);
  blockedRemovals.clear();
  windowsAccess.fail = undefined;
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");
  expect(restricted).toHaveLength(3);
});

it("on Windows, keeps the engine running when the sign-in times out and its file can't be made owner-only", async () => {
  const app = makeApp();
  app.ctx.options.youtube!.oauthTimeoutMs = 40;
  seedLegacyTokens(app, { accessToken: "ya29.kept", expiresAt: Date.now() + 3600_000 });
  // The sign-in starts as on a Mac, so the timer is the first to read the file as on Windows, even on Windows itself.
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const { redirectUri } = await startSignIn(app);
  const restricted = onWindows(new Error("powershell.exe could not be started"));
  const watch = watchForCrashes();
  try {
    await until(() => logs.includes("[youtube] oauth timed out"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(watch.crashes).toEqual([]);
  } finally {
    watch.stop();
  }
  // The timer did read the status, and the failure went to the log instead of ending the engine.
  expect(restricted).toEqual([app.ctx.paths.youtubeAuth]);
  expect(logs.some(line => line.startsWith("[youtube] oauth timeout couldn’t publish its status"))).toBe(true);
  await expect(fetch(redirectUri)).rejects.toThrow();
});

it("leaves one listener open when Connect is pressed twice at once", async () => {
  const app = makeApp();
  const [first, second] = await Promise.all([startSignIn(app), startSignIn(app)]);
  const waiting = getYouTubeStatus(app.ctx).authUrl;
  const [kept, dropped] = waiting === second.authUrl.toString() ? [second, first] : [first, second];
  expect(waiting).toBe(kept.authUrl.toString());
  await expect(fetch(dropped.redirectUri)).rejects.toThrow();
  // The one that is waiting still works.
  expect((await callback(kept.redirectUri, `code=good-code&state=${kept.state}`)).status).toBe(200);
  expect(getYouTubeStatus(app.ctx).state).toBe("connected");
});

it("stays disconnected when Disconnect lands while a token refresh is on its way", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ token: async () => { await gate; return json(200, { access_token: "ya29.late", expires_in: 3600 }); } });
  const refresh = getValidYouTubeAccessToken(app.ctx).then(token => ({ token }), (error: unknown) => ({ error }));
  await until(() => calls.some(c => c.url.pathname === "/token"));

  expect((await app.api("POST", "/settings/youtube/disconnect", {})).json.status.state).toBe("disconnected");
  answer();
  expect(await refresh).toMatchObject({ error: { status: 401, code: "youtube_not_connected" } });
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
});

it("stays disconnected when Disconnect lands while Google rejects a token refresh", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//r", expiresAt: Date.now() - 1000 });
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ token: async () => { await gate; return json(400, { error: "invalid_grant" }); } });
  const refresh = getValidYouTubeAccessToken(app.ctx).then(token => ({ token }), (error: unknown) => ({ error }));
  await until(() => calls.some(c => c.url.pathname === "/token"));

  await app.api("POST", "/settings/youtube/disconnect", {});
  answer();
  expect(await refresh).toMatchObject({ error: { status: 401 } });
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
});

it("keeps a new sign-in's tokens when it lands while the old one's refresh is on its way", async () => {
  const app = makeApp();
  seedLegacyTokens(app, { accessToken: "ya29.stale", refreshToken: "1//old", expiresAt: Date.now() - 1000 });
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({
    token: async call => {
      if (call.form.get("grant_type") !== "refresh_token") return json(200, { access_token: "ya29.new-account", refresh_token: "1//new", expires_in: 3600 });
      await gate;
      return json(200, { access_token: "ya29.old-account", expires_in: 3600 });
    },
  });
  const refresh = getValidYouTubeAccessToken(app.ctx);
  await until(() => calls.some(c => c.form.get("grant_type") === "refresh_token"));

  await connect(app);
  answer();
  // The refresh was for the sign-in that has been replaced: uploads use the one that is stored now.
  expect(await refresh).toBe("ya29.new-account");
  expect(await getValidYouTubeAccessToken(app.ctx)).toBe("ya29.new-account");
  await getValidYouTubeAccessToken(app.ctx, { forceRefresh: true });
  expect(calls.at(-1)!.form.get("refresh_token")).toBe("1//new");
});

it("stays cancelled when Cancel lands while the sign-in code is being exchanged", async () => {
  const app = makeApp();
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ token: async () => { await gate; return json(200, { access_token: "ya29.first", refresh_token: "1//refresh-one", expires_in: 3600 }); } });
  const { redirectUri, state } = await startSignIn(app);
  // Cancel closes the browser tab's connection, so its request has no answer to wait for.
  const tab = callback(redirectUri, `code=good-code&state=${state}`).catch(() => undefined);
  await until(() => calls.some(c => c.url.pathname === "/token"));

  expect((await app.api("POST", "/settings/youtube/cancel", {})).json.status.state).toBe("disconnected");
  answer();
  await tab;
  await until(() => calls.some(c => c.url.pathname === "/youtube/v3/channels"));
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(getYouTubeStatus(app.ctx).state).toBe("disconnected");
  expect(existsSync(app.ctx.paths.youtubeAuth)).toBe(false);
  expect(app.events.at(-1)?.state).toBe("disconnected");
});

it("doesn't report a failure for a sign-in the editor cancelled while its code was being exchanged", async () => {
  const app = makeApp();
  let answer!: () => void;
  const gate = new Promise<void>(resolve => { answer = resolve; });
  reply = google({ token: async () => { await gate; return json(401, { error: "invalid_client" }); } });
  const { redirectUri, state } = await startSignIn(app);
  const tab = callback(redirectUri, `code=good-code&state=${state}`).catch(() => undefined);
  await until(() => calls.some(c => c.url.pathname === "/token"));

  await app.api("POST", "/settings/youtube/cancel", {});
  answer();
  await tab;
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(getYouTubeStatus(app.ctx)).toMatchObject({ state: "disconnected" });
  expect(getYouTubeStatus(app.ctx).error).toBeUndefined();
});
