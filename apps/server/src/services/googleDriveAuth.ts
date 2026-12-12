import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { isAbsolute, join } from "node:path";
import type { ConnectorStatus } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, HttpError } from "../errors.js";
import { readCredentials, readPrivateFile, removePrivateFiles, writeCredentials } from "./credentialFiles.js";
import { callbackHtml, createOAuthChallenge, finishCallbackResponse, matchesOAuthState } from "./desktopOAuth.js";
import { DEFAULT_YOUTUBE_CLIENT_ID, DEFAULT_YOUTUBE_CLIENT_SECRET } from "./youtubeClient.js";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const CALLBACK = "/oauth/google-drive/callback";
const SIGN_IN_FAILED = "Couldn’t connect Google Drive. Try connecting again.";
const RECONNECT = "Reconnect Google Drive in Settings to use your files.";

interface Credentials {
  scope: typeof SCOPE;
  clientId: string;
  account: string;
  permissionId?: string;
  allowLinked: boolean;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface SignIn {
  server: Server;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
}
interface State {
  pending?: SignIn;
  pickedIds?: string[];
  error?: string;
  refreshing?: Promise<string>;
}
const states = new WeakMap<Ctx, State>();

function stateFor(ctx: Ctx): State {
  let state = states.get(ctx);
  if (!state) {
    state = {};
    states.set(ctx, state);
    ctx.shutdown.addEventListener("abort", () => closeSignIn(state!), { once: true });
  }
  return state;
}

function client(ctx: Ctx) {
  const env = ctx.options.env ?? process.env;
  const id = env.SCARLET_GOOGLE_DRIVE_CLIENT_ID?.trim();
  const secret = env.SCARLET_GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  // Never send a built-in secret alongside a different client ID.
  if (id || secret) return id && secret ? { client_id: id, client_secret: secret } : undefined;
  const bundledSecret = DEFAULT_YOUTUBE_CLIENT_SECRET || (
    (!ctx.env.youtubeClientId || ctx.env.youtubeClientId === DEFAULT_YOUTUBE_CLIENT_ID) && ctx.env.youtubeClientSecret
  );
  if (DEFAULT_YOUTUBE_CLIENT_ID && bundledSecret) {
    return { client_id: DEFAULT_YOUTUBE_CLIENT_ID, client_secret: bundledSecret };
  }

  // Locally built desktop apps can start outside a shell, without build-time credentials.
  // Only use the downloaded desktop client. Never take endpoint URLs from the file.
  if (!ctx.options.desktopPid || env.SCARLET_RELEASE_CHANNEL?.trim()) return;
  const config = process.platform === "darwin" ? env.HOME && join(env.HOME, "Library", "Application Support")
    : process.platform === "win32" ? env.APPDATA : env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, ".config"));
  if (!config || !isAbsolute(config)) return;
  try {
    const raw = readPrivateFile(join(config, "Scarlet Development", "google-drive-desktop.json"));
    const installed = raw && JSON.parse(raw)?.installed;
    const id = installed?.client_id, secret = installed?.client_secret;
    if (typeof id === "string" && /^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(id) &&
        typeof secret === "string" && secret.trim()) {
      return { client_id: id, client_secret: secret.trim() };
    }
  } catch { /* Missing or invalid local setup leaves this build unconfigured. */ }
}

const authFile = (ctx: Ctx) => join(ctx.paths.root, "google-drive-auth.json");
const keyFile = (ctx: Ctx) => join(ctx.paths.root, "google-drive-auth.key");

function readStored(ctx: Ctx): Credentials | undefined {
  try {
    const saved = readCredentials(authFile(ctx), keyFile(ctx)) as Credentials | undefined;
    if (saved?.accessToken && saved.refreshToken && saved.clientId === client(ctx)?.client_id) return saved;
  } catch { /* Missing or unreadable private credentials grant no access. */ }
}

// Older installations stored a whole-Drive token without a scope. Never use it,
// even for a refresh or as a fallback if the new sign-in is cancelled.
function read(ctx: Ctx) {
  const saved = readStored(ctx);
  return saved?.scope === SCOPE ? saved : undefined;
}

function save(ctx: Ctx, value: Credentials) {
  try {
    writeCredentials(authFile(ctx), keyFile(ctx), value);
  } catch {
    throw new HttpError(500, "drive_storage", "Couldn’t save your Google Drive sign-in on this computer.");
  }
}

export function googleDriveStatus(ctx: Ctx): ConnectorStatus {
  const { pending, error, pickedIds } = stateFor(ctx);
  const stored = readStored(ctx);
  const saved = stored?.scope === SCOPE ? stored : undefined;
  return {
    configured: !!client(ctx), connected: !!saved, connecting: !!pending,
    allowLinked: saved?.allowLinked === true,
    ...(stored && !saved && { needsReconnect: true }),
    ...(saved && pickedIds?.length && { pickedIds }),
    ...(saved && { account: saved.account }), ...(error && { error }),
  };
}

const disconnected = () => new HttpError(401, "drive_not_connected", RECONNECT);

export function setGoogleDriveLinked(ctx: Ctx, allow: boolean) {
  const saved = read(ctx);
  if (!saved) throw disconnected();
  save(ctx, { ...saved, allowLinked: allow });
  return googleDriveStatus(ctx);
}

function closeSignIn(state: State, responding = false) {
  const pending = state.pending;
  if (!pending) return;
  state.pending = undefined;
  clearTimeout(pending.timer);
  pending.controller.abort();
  pending.server.close();
  if (!responding) pending.server.closeAllConnections();
}

export function cancelGoogleDriveAuth(ctx: Ctx) {
  const state = stateFor(ctx);
  closeSignIn(state);
  state.error = undefined;
  return googleDriveStatus(ctx);
}

export function disconnectGoogleDrive(ctx: Ctx) {
  const state = stateFor(ctx);
  closeSignIn(state);
  state.refreshing = undefined;
  state.pickedIds = undefined;
  state.error = undefined;
  forgetCredentials(ctx);
  return googleDriveStatus(ctx);
}

function forgetCredentials(ctx: Ctx) {
  // Google revokes a project's entire grant, including YouTube. Forget only this computer's Drive sign-in.
  try {
    removePrivateFiles(authFile(ctx), keyFile(ctx));
  } catch {
    throw new HttpError(500, "drive_storage", "Couldn’t remove your Google Drive sign-in on this computer.");
  }
}

async function exchange(ctx: Ctx, params: Record<string, string>, signal: AbortSignal) {
  const config = client(ctx);
  if (!config) throw disconnected();
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", redirect: "error", body: new URLSearchParams({ ...config, ...params }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  }).catch(() => { throw new HttpError(503, "drive_offline", "Couldn’t reach Google. Check your connection and try again."); });
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (data?.error === "invalid_grant" || data?.error === "invalid_client") throw disconnected();
  if (!response.ok || typeof data?.access_token !== "string" || !data.access_token) {
    throw new HttpError(502, "drive_sign_in", "Couldn’t verify your Google Drive sign-in. Try again.");
  }
  // Google can omit an unchanged scope on refresh. A new grant must be explicitly per-file.
  if ((params.grant_type === "authorization_code" || data.scope !== undefined) && data.scope !== SCOPE) throw disconnected();
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expiresAt: Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000,
  };
}

async function identify(accessToken: string, signal: AbortSignal) {
  const response = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)", {
    headers: { Authorization: `Bearer ${accessToken}` }, redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const { user, error } = await response.json() as {
    user?: { emailAddress?: string; permissionId?: string };
    error?: { errors?: { reason: string }[]; details?: { reason: string }[] };
  };
  if (response.status === 403 && (error?.errors?.some(e => e.reason === "accessNotConfigured") ||
      error?.details?.some(e => e.reason === "SERVICE_DISABLED"))) {
    throw new HttpError(403, "drive_api_disabled", "The Google Drive API isn’t enabled for this build’s Google app.");
  }
  if (!response.ok || !user?.emailAddress) throw new Error(SIGN_IN_FAILED);
  return { account: user.emailAddress, permissionId: user.permissionId };
}

export async function startGoogleDriveAuth(ctx: Ctx, fileId?: string): Promise<{ authUrl: string }> {
  const config = client(ctx);
  if (!config) throw badRequest("drive_not_configured", "Google Drive sign-in is unavailable in this build.");
  const state = stateFor(ctx);
  closeSignIn(state);
  state.error = undefined;
  state.pickedIds = undefined;
  const server = createServer();
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => {
    if (state.pending?.server !== server) return;
    closeSignIn(state);
    state.error = "Google sign-in timed out. Try connecting again.";
  }, 5 * 60_000);
  timer.unref();
  state.pending = { server, timer, controller };
  try {
    ctx.shutdown.throwIfAborted();
    server.listen({ port: 0, host: "127.0.0.1", signal });
    await once(server, "listening", { signal });
    signal.throwIfAborted();
  } catch {
    if (state.pending?.server === server) closeSignIn(state);
    throw new HttpError(500, "drive_loopback", "Couldn’t open Google sign-in on this computer.");
  }
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    closeSignIn(state);
    throw new HttpError(500, "drive_loopback", "Couldn’t open Google sign-in on this computer.");
  }
  const redirect = `http://127.0.0.1:${addr.port}${CALLBACK}`;
  const { codeVerifier, codeChallenge, state: csrf } = createOAuthChallenge();
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({
    client_id: config.client_id, redirect_uri: redirect, response_type: "code", scope: SCOPE, state: csrf,
    trigger_onepick: "true", allow_multiple: "true", include_granted_scopes: "false",
    ...(fileId && { file_ids: fileId }),
    code_challenge: codeChallenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent",
  }).toString();

  let claimed = false;
  server.on("request", async (req, res) => {
    const url = URL.parse(req.url ?? "/", redirect);
    if (req.method !== "GET" || url?.pathname !== CALLBACK) {
      res.writeHead(404, { Connection: "close" }).end();
      return;
    }
    if (claimed || !matchesOAuthState(url, csrf)) {
      finishCallbackResponse(res, 400, callbackHtml("Sign-in didn’t match", "Return to Scarlet and try again.", false));
      return;
    }
    claimed = true;
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    let message: string | undefined;
    try {
      if (!code || error) throw new Error(SIGN_IN_FAILED);
      const ids = [...new Set((url.searchParams.get("picked_file_ids") ?? "").split(","))];
      if (ids.length > 100 || ids.some(id => !/^[a-zA-Z0-9_-]{1,256}$/.test(id))) {
        throw badRequest("drive_selection", "Choose between 1 and 100 files in Google Drive.");
      }
      const tokens = await exchange(ctx, {
        grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: codeVerifier,
      }, signal);
      signal.throwIfAborted();
      const identity = await identify(tokens.accessToken, signal);
      signal.throwIfAborted();
      // Choosing more files must not switch an active project to a different Google account.
      const previous = read(ctx);
      if (previous && (previous.permissionId ? previous.permissionId !== identity.permissionId : previous.account !== identity.account)) {
        throw badRequest("drive_account", "Choose files with the connected account, or disconnect it in Settings first.");
      }
      const same = previous && identity.permissionId && previous.permissionId === identity.permissionId ? previous : undefined;
      const refreshToken = tokens.refreshToken || same?.refreshToken;
      if (!refreshToken) throw new Error(SIGN_IN_FAILED);
      save(ctx, { ...tokens, ...identity, scope: SCOPE, clientId: config.client_id, refreshToken, allowLinked: same?.allowLinked === true });
      state.pickedIds = ids;
      state.refreshing = undefined;
    } catch (cause) {
      message = error === "access_denied" ? "Google sign-in was cancelled."
        : cause instanceof HttpError && ["drive_api_disabled", "drive_selection", "drive_account"].includes(cause.code) ? cause.message : SIGN_IN_FAILED;
    }
    if (signal.aborted) return;
    state.error = message;
    closeSignIn(state, true);
    finishCallbackResponse(res, 200, callbackHtml(
      message ? "Couldn’t connect Google Drive" : "Google Drive connected",
      `${message ? message + " " : ""}You can close this tab and return to Scarlet.`, !message,
    ), server);
  });
  return { authUrl: auth.toString() };
}

export async function googleDriveToken(ctx: Ctx, forceRefresh = false): Promise<string> {
  const saved = read(ctx);
  if (!saved) throw disconnected();
  if (!forceRefresh && saved.expiresAt > Date.now() + 120_000) return saved.accessToken;
  const state = stateFor(ctx);
  if (state.refreshing) return state.refreshing;
  const run = exchange(ctx, { grant_type: "refresh_token", refresh_token: saved.refreshToken }, ctx.shutdown)
    .then(tokens => {
      const current = read(ctx);
      // Preserve any linked-computer preference changed while Google was answering. Never revive an old account.
      if (state.refreshing !== run || !current || current.accessToken !== saved.accessToken ||
          current.refreshToken !== saved.refreshToken) throw disconnected();
      save(ctx, { ...current, ...tokens, refreshToken: tokens.refreshToken || current.refreshToken });
      return tokens.accessToken;
    }, error => {
      if (error instanceof HttpError && error.status === 401 && state.refreshing === run) {
        const current = read(ctx);
        if (current?.accessToken === saved.accessToken && current.refreshToken === saved.refreshToken) {
          forgetCredentials(ctx);
          if (!state.pending) state.error = RECONNECT;
        }
      }
      throw error;
    }).finally(() => {
      if (state.refreshing === run) state.refreshing = undefined;
    });
  state.refreshing = run;
  return run;
}
