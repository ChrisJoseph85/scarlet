import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import {
  cancelGoogleDriveAuth, disconnectGoogleDrive, googleDriveStatus, googleDriveToken, setGoogleDriveLinked, startGoogleDriveAuth,
} from "./googleDriveAuth.js";
import { writeCredentials } from "./credentialFiles.js";
import { editorToken } from "../auth.js";

const browser = globalThis.fetch;
const scope = "https://www.googleapis.com/auth/drive.file";
const builtIn = vi.hoisted(() => ({ secret: "" }));
vi.mock("./youtubeClient.js", () => ({
  DEFAULT_YOUTUBE_CLIENT_ID: "packaged-client",
  get DEFAULT_YOUTUBE_CLIENT_SECRET() { return builtIn.secret; },
}));

let app: ScarletApp;
let directory: string;
let logs: string[];
let user: string;
let post: (form: URLSearchParams) => Response | Promise<Response>;
let requests: { url: URL; headers: Headers; form: URLSearchParams }[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-drive-auth-"));
  logs = [];
  requests = [];
  builtIn.secret = "";
  user = "editor";
  app = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), log: line => logs.push(line),
    env: { SCARLET_GOOGLE_DRIVE_CLIENT_ID: "drive-client", SCARLET_GOOGLE_DRIVE_CLIENT_SECRET: "private-client-secret" },
  });
  post = form => Response.json(form.has("code")
    ? { access_token: `access-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600, scope }
    : { access_token: "access-new", expires_in: 3600 });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const form = new URLSearchParams(init.body?.toString());
    requests.push({ url: new URL(url), form, headers: new Headers(init.headers) });
    if (url === "https://oauth2.googleapis.com/token") return post(form);
    if (url.startsWith("https://www.googleapis.com/drive/v3/about?")) {
      return Response.json({ user: { emailAddress: user + "@example.org", permissionId: user } });
    }
    throw new Error("Unexpected external request");
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function start() {
  const { authUrl } = await startGoogleDriveAuth(app.ctx);
  const params = new URL(authUrl).searchParams;
  const redirect = new URL(params.get("redirect_uri")!);
  const callback = async (query = "code=private-code&picked_file_ids=file_1,file-2,file_1") =>
    (await browser(`${redirect}?state=${params.get("state")}&${query}`)).text();
  return { params, redirect, callback };
}

async function connect() {
  const session = await start();
  expect(await session.callback()).toContain("Google Drive connected");
  return session;
}

it("uses only a complete Drive override or the packaged Google desktop app", async () => {
  const { ctx } = app;
  ctx.options.env = {};
  expect(googleDriveStatus(ctx)).toEqual({ configured: false, connecting: false, connected: false, allowLinked: false });
  await expect(startGoogleDriveAuth(ctx)).rejects.toMatchObject({ code: "drive_not_configured" });
  builtIn.secret = "packaged-secret";
  ctx.options.env.SCARLET_GOOGLE_DRIVE_CLIENT_ID = "unpaired";
  expect(googleDriveStatus(ctx).configured).toBe(false);
  delete ctx.options.env.SCARLET_GOOGLE_DRIVE_CLIENT_ID;
  expect((await connect()).params.get("client_id")).toBe("packaged-client");
  expect(requests[0]!.form.get("client_secret")).toBe("packaged-secret");
});

it("lets local desktop builds use a private Google desktop client without exposing it or changing release sign-in", async () => {
  const { ctx } = app;
  ctx.options.env = { HOME: directory, APPDATA: directory, XDG_CONFIG_HOME: directory };
  const config = process.platform === "darwin" ? join(directory, "Library", "Application Support") : directory;
  const folder = join(config, "Scarlet Development");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "google-drive-desktop.json");
  const client = { client_id: "local-test.apps.googleusercontent.com", client_secret: "local-private", auth_uri: "https://example.invalid" };
  writeFileSync(path, JSON.stringify({ installed: client }), { mode: 0o600 });
  expect(googleDriveStatus(ctx).configured).toBe(false);
  ctx.options.desktopPid = process.pid;
  const session = await connect();
  expect(session.params.get("client_id")).toBe(client.client_id);
  expect(requests[0]!.form.get("client_secret")).toBe(client.client_secret);
  expect(JSON.stringify(googleDriveStatus(ctx)) + logs.join("")).not.toContain(client.client_secret);
  ctx.options.env.SCARLET_RELEASE_CHANNEL = "stable";
  expect(googleDriveStatus(ctx).configured).toBe(false);
  delete ctx.options.env.SCARLET_RELEASE_CHANNEL;
  builtIn.secret = "built-in";
  expect((await start()).params.get("client_id")).toBe("packaged-client");
  cancelGoogleDriveAuth(ctx);
  builtIn.secret = "";
  for (const invalid of ["{", JSON.stringify({ web: client }), JSON.stringify({ installed: { ...client, client_secret: "" } })]) {
    writeFileSync(path, invalid);
    expect(googleDriveStatus(ctx).configured).toBe(false);
  }
});

it("checks the real loopback callback and PKCE, then stores only encrypted owner-only credentials", async () => {
  const { ctx } = app;
  const { params, redirect, callback } = await start();
  expect(redirect.hostname).toBe("127.0.0.1");
  expect(params.get("scope")).toBe(scope);
  expect(params.get("trigger_onepick")).toBe("true");
  expect(params.get("allow_multiple")).toBe("true");
  expect(params.get("include_granted_scopes")).toBe("false");
  expect(params.get("access_type")).toBe("offline");
  expect(params.get("client_id")).toBe("drive-client");
  expect(params.get("code_challenge_method")).toBe("S256");
  expect(params.has("client_secret")).toBe(false);
  expect((await browser(new URL("/favicon.ico", redirect))).status).toBe(404);
  expect((await browser(redirect + "?state=wrong&code=private-code")).status).toBe(400);
  expect(requests).toHaveLength(0);
  expect(googleDriveStatus(ctx).connecting).toBe(true);
  expect(await callback()).toContain("Google Drive connected");
  const { form } = requests[0]!;
  expect(form.get("client_secret")).toBe("private-client-secret");
  expect(form.get("code")).toBe("private-code");
  expect(form.get("redirect_uri")).toBe(redirect.toString());
  expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(params.get("code_challenge"));
  expect(requests[1]!.headers.get("Authorization")).toBe("Bearer access-editor");
  expect(requests[1]!.url.searchParams.get("fields")).toContain("emailAddress");
  expect(googleDriveStatus(ctx)).toEqual({
    configured: true, connecting: false, connected: true, account: "editor@example.org", allowLinked: false, pickedIds: ["file_1", "file-2"],
  });
  const authFile = join(directory, "google-drive-auth.json");
  const raw = readFileSync(authFile, "utf8");
  expect(JSON.parse(raw).v).toBe(2);
  expect(raw).not.toContain("editor@example.org");
  expect(raw + logs.join("") + JSON.stringify(googleDriveStatus(ctx))).not.toMatch(/access-editor|refresh-editor|private-code|private-client-secret/);
  if (process.platform !== "win32") {
    expect(statSync(authFile).mode & 0o077).toBe(0);
    expect(statSync(join(directory, "google-drive-auth.key")).mode & 0o077).toBe(0);
  }
  expect(await googleDriveToken(ctx)).toBe("access-editor");
  writeFileSync(authFile, JSON.stringify({ accessToken: "forged", refreshToken: "refresh-editor", allowLinked: true }));
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: false, allowLinked: false });
  await expect(googleDriveToken(ctx)).rejects.toMatchObject({ status: 401 });
});

it("requires opt-in for each account and forgets only Drive on disconnect, without revoking YouTube", async () => {
  const { ctx } = app;
  writeFileSync(ctx.paths.youtubeAuth, "saved-youtube");
  writeFileSync(ctx.paths.youtubeKey, "saved-youtube-key");
  expect(() => setGoogleDriveLinked(ctx, true)).toThrow();
  await connect();
  expect(setGoogleDriveLinked(ctx, true).allowLinked).toBe(true);
  await connect();
  expect(googleDriveStatus(ctx).allowLinked).toBe(true);
  user = "second";
  expect(await (await start()).callback()).toContain("connected account");
  expect(googleDriveStatus(ctx)).toMatchObject({ account: "editor@example.org", allowLinked: true });
  disconnectGoogleDrive(ctx);
  await connect();
  expect(googleDriveStatus(ctx)).toMatchObject({ allowLinked: false, account: "second@example.org" });
  expect(await googleDriveToken(ctx)).toBe("access-second");
  setGoogleDriveLinked(ctx, true);
  expect(disconnectGoogleDrive(ctx)).toMatchObject({ connected: false, allowLinked: false });
  expect(requests.some(r => r.url.pathname.includes("revoke"))).toBe(false);
  expect(readFileSync(ctx.paths.youtubeAuth, "utf8")).toBe("saved-youtube");
  expect(readFileSync(ctx.paths.youtubeKey, "utf8")).toBe("saved-youtube-key");
  expect(existsSync(join(directory, "google-drive-auth.json"))).toBe(false);
  expect(existsSync(join(directory, "google-drive-auth.key"))).toBe(false);
});

it("refuses partial consent and never reflects OAuth errors or codes", async () => {
  const { ctx } = app;
  post = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", scope: "other" });
  for (const query of ["error=private-failure", "code=private-code&picked_file_ids=file"]) {
    const html = await (await start()).callback(query);
    expect(html).toContain("Couldn’t connect Google Drive");
    expect(googleDriveStatus(ctx)).toMatchObject({ connecting: false, connected: false });
    expect(html + JSON.stringify(googleDriveStatus(ctx)) + logs.join("")).not.toContain("private-");
  }
  expect(requests).toHaveLength(1);
  expect(await (await start()).callback("error=access_denied")).toContain("cancelled");
});

it("does not let a cancelled sign-in save a late response or supersede a new sign-in", async () => {
  const pending = Promise.withResolvers<Response>();
  post = () => pending.promise;
  const cancelled = (await start()).callback().catch(() => "");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(cancelGoogleDriveAuth(app.ctx).connecting).toBe(false);
  const replacement = await start();
  pending.resolve(Response.json({ access_token: "stale", refresh_token: "stale" }));
  await cancelled;
  expect(googleDriveStatus(app.ctx)).toMatchObject({ connecting: true, connected: false });
  expect(requests).toHaveLength(1);
  await replacement.callback("error=access_denied");
});

it("shares an active refresh and preserves a preference changed during it", async () => {
  const { ctx } = app;
  await connect();
  const pending = Promise.withResolvers<Response>();
  post = () => pending.promise;
  const first = googleDriveToken(ctx, true);
  const second = googleDriveToken(ctx, true);
  expect(requests).toHaveLength(3);
  expect(requests[2]!.form.get("refresh_token")).toBe("refresh-editor");
  setGoogleDriveLinked(ctx, true);
  pending.resolve(Response.json({ access_token: "access-new", refresh_token: "refresh-new" }));
  expect(await Promise.all([first, second])).toEqual(["access-new", "access-new"]);
  expect(googleDriveStatus(ctx).allowLinked).toBe(true);
  expect(await googleDriveToken(ctx)).toBe("access-new");
  post = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await expect(googleDriveToken(ctx, true)).rejects.toMatchObject({ status: 401 });
  expect(requests[3]!.form.get("refresh_token")).toBe("refresh-new");
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: false, allowLinked: false, error: expect.stringContaining("Reconnect") });
});

it("cannot restore a disconnected account when a token refresh finishes late", async () => {
  const { ctx } = app;
  await connect();
  const pending = Promise.withResolvers<Response>();
  post = () => pending.promise;
  const first = googleDriveToken(ctx, true);
  disconnectGoogleDrive(ctx);
  pending.resolve(Response.json({ access_token: "late" }));
  await expect(first).rejects.toMatchObject({ status: 401 });
  expect(googleDriveStatus(ctx).connected).toBe(false);
});

it("keeps a replacement sign-in open when the previous grant expires", async () => {
  const { ctx } = app;
  await connect();
  const pending = Promise.withResolvers<Response>();
  const original = post;
  post = () => pending.promise;
  const refresh = googleDriveToken(ctx, true);
  const replacement = await start();
  pending.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
  await expect(refresh).rejects.toMatchObject({ status: 401 });
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: false, connecting: true });
  user = "new";
  post = original;
  await replacement.callback();
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: true, account: "new@example.org" });
});

it("distinguishes a disabled Drive API without surfacing Google's private error details", async () => {
  const google = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => url.includes("/drive/v3/about")
    ? Response.json({ error: { details: [{ reason: "SERVICE_DISABLED" }], message: "private-project" } }, { status: 403 })
    : google(url, init));
  const html = await (await start()).callback();
  const status = googleDriveStatus(app.ctx);
  expect(status.connected).toBe(false);
  expect(status.error).toContain("Google Drive API");
  expect(html + JSON.stringify(status) + logs.join("")).not.toContain("private-project");
});

it("never reuses a previous all-files token or its linked-computer grant", async () => {
  const { ctx } = app;
  writeCredentials(join(directory, "google-drive-auth.json"), join(directory, "google-drive-auth.key"), {
    account: "editor@example.org", permissionId: "editor", clientId: "drive-client", allowLinked: true,
    accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() + 3_600_000,
  });
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: false, needsReconnect: true, allowLinked: false });
  await expect(googleDriveToken(ctx)).rejects.toMatchObject({ status: 401 });
  await expect(googleDriveToken(ctx, true)).rejects.toMatchObject({ status: 401 });
  expect(requests).toHaveLength(0);
  await connect();
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: true, allowLinked: false });
  expect(googleDriveStatus(ctx).needsReconnect).toBeUndefined();
});

it("rejects malformed selections and tokens with any wider permission", async () => {
  for (const value of ["", "abc%2Fdef", "id,,id", Array.from({ length: 101 }, (_, i) => String(i)).join(",")]) {
    expect(await (await start()).callback("code=private-code&picked_file_ids=" + value)).toContain("Choose between");
  }
  expect(requests).toHaveLength(0);
  for (const grant of [undefined, scope + " https://www.googleapis.com/auth/drive.readonly"]) {
    post = () => Response.json({ access_token: "wide", refresh_token: "wide", scope: grant });
    expect(await (await start()).callback()).toContain("Couldn’t connect");
    expect(googleDriveStatus(app.ctx).connected).toBe(false);
  }
});

it("filters Picker by a validated link and resolves only the returned IDs, in order, without importing anything", async () => {
  const { ctx } = app;
  const call = (route: string, body: object) => app.app.request("/api/connectors/google-drive/" + route, {
    method: "POST", headers: { authorization: "Bearer " + editorToken(ctx), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect((await call("connect", { link: "https://drive.google.com.evil.test/open?id=a" })).status).toBe(400);
  const response = await call("connect", { link: "https://drive.google.com/file/d/abc/view?resourcekey=secret" });
  const { authUrl } = await response.json() as { authUrl: string };
  const params = new URL(authUrl).searchParams;
  expect(params.get("file_ids")).toBe("abc");
  expect(authUrl).not.toContain("resourcekey");
  const redirect = params.get("redirect_uri") + "?state=" + params.get("state") + "&code=test&picked_file_ids=abc,def";
  expect(await (await browser(redirect)).text()).toContain("Google Drive connected");
  expect((await call("search", { pickedIds: ["abc", "forged"] })).status).toBe(403);
  expect((await call("search", { pickedIds: ["abc"], query: "mixed" })).status).toBe(400);
  const lookup = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://www.googleapis.com");
    expect(init.method ?? "GET").toBe("GET");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer access-editor");
    const id = url.pathname.split("/").at(-1)!;
    return Response.json({ id, name: id + ".mov", size: "123", mimeType: "video/quicktime", capabilities: { canDownload: true } });
  });
  vi.stubGlobal("fetch", lookup);
  const selection = await call("search", { pickedIds: ["abc", "def"] });
  expect(await selection.json()).toEqual({ files: [
    { id: "abc", name: "abc.mov", size: 123 }, { id: "def", name: "def.mov", size: 123 },
  ] });
  expect(lookup).toHaveBeenCalledTimes(2);
  disconnectGoogleDrive(ctx);
  expect(googleDriveStatus(ctx).pickedIds).toBeUndefined();
});
