/**
 * Local desktop Google OAuth 2.0 (PKCE) and private token storage for YouTube Data API v3.
 *
 * Security invariants:
 * - Tokens and optional user-supplied client secrets are encrypted at rest with AES-256-GCM
 *   using a per-library symmetric key, and both files are written atomically with owner-only
 *   permissions (`0o600` on POSIX, owner-only DACL via `restrictWindowsAccess` on Windows).
 * - OAuth tokens, refresh tokens, client secrets, authorization codes, and PKCE verifiers
 *   NEVER appear in logs, telemetry, error messages, or HTTP responses to the frontend.
 * - The temporary loopback callback server binds strictly to `127.0.0.1` on an ephemeral port,
 *   verifies the CSRF `state` parameter in constant time, and closes automatically on
 *   completion, cancellation, timeout, or engine shutdown.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { YouTubeChannel, YouTubeConfigRequest, YouTubeConnectionStatus } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, HttpError } from "../errors.js";
import { clip, throttledPerCtx } from "../logText.js";
import { decryptPayload, readCredentialKey, readPrivateFile, removePrivateFiles, writeCredentials } from "./credentialFiles.js";
import { callbackHtml, createOAuthChallenge, finishCallbackResponse, matchesOAuthState } from "./desktopOAuth.js";
import { DEFAULT_YOUTUBE_CLIENT_ID, DEFAULT_YOUTUBE_CLIENT_SECRET } from "./youtubeClient.js";

const storeFailures = throttledPerCtx();

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
] as const;

const DEFAULT_AUTH_BASE = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DEFAULT_API_BASE = "https://www.googleapis.com";
const DEFAULT_OAUTH_TIMEOUT_MS = 5 * 60_000;
const REFRESH_LEEWAY_MS = 2 * 60_000;

interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
  connectedAt: string;
  channel?: YouTubeChannel;
  needsReconnect?: boolean;
}

interface StoredYouTubeAuth {
  customClientId?: string;
  customClientSecret?: string;
  tokens?: StoredTokens;
}

interface PendingOAuthSession {
  server: Server;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  authUrl: string;
  clientId: string;
  clientSecret?: string;
  timer: ReturnType<typeof setTimeout>;
  closed: boolean;
}

interface ContextState {
  pending?: PendingOAuthSession;
  lastError?: string;
  refreshing?: Promise<string>;
  shutdownBound?: boolean;
}

const contextStates = new WeakMap<Ctx, ContextState>();

function stateFor(ctx: Ctx): ContextState {
  let state = contextStates.get(ctx);
  if (!state) {
    state = {};
    contextStates.set(ctx, state);
  }
  if (!state.shutdownBound) {
    state.shutdownBound = true;
    ctx.shutdown.addEventListener("abort", () => {
      closePendingSession(state!);
    }, { once: true });
  }
  return state;
}

function readStore(ctx: Ctx): StoredYouTubeAuth {
  const raw = readPrivateFile(ctx.paths.youtubeAuth);
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Read on every status check, so this is logged once a minute. Nothing of the file itself is logged.
    storeFailures(ctx)("parse", "[youtube] the saved YouTube sign-in can’t be read: it reads as disconnected");
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;
  if (obj.v === 2 && typeof obj.iv === "string" && typeof obj.tag === "string" && typeof obj.data === "string") {
    const keyText = readCredentialKey(ctx.paths.youtubeKey);
    if (!keyText) {
      storeFailures(ctx)("key", "[youtube] the key for the saved YouTube sign-in is missing or unreadable: it reads as disconnected");
      return {};
    }
    try {
      const data = decryptPayload(keyText, { iv: obj.iv, tag: obj.tag, data: obj.data });
      return data && typeof data === "object" ? (data as StoredYouTubeAuth) : {};
    } catch {
      storeFailures(ctx)("decrypt", "[youtube] the saved YouTube sign-in couldn’t be decrypted with its key: it reads as disconnected");
      return {};
    }
  }
  // Support legacy/fixture v1 plain object shape inside private storage.
  if (obj.version === 1 && typeof obj.accessToken === "string") {
    return {
      tokens: {
        accessToken: obj.accessToken,
        refreshToken: typeof obj.refreshToken === "string" ? obj.refreshToken : undefined,
        expiresAt: typeof obj.expiresAt === "number" ? obj.expiresAt : Date.now() + 3600_000,
        scope: typeof obj.scope === "string" ? obj.scope : undefined,
        connectedAt: typeof obj.connectedAt === "string" ? obj.connectedAt : new Date().toISOString(),
        channel: obj.channel && typeof obj.channel === "object" ? (obj.channel as YouTubeChannel) : undefined,
      },
    };
  }
  return obj as StoredYouTubeAuth;
}

function writeStore(ctx: Ctx, store: StoredYouTubeAuth): void {
  const empty = !store.customClientId && !store.customClientSecret && !store.tokens;
  if (empty) {
    removePrivateFiles(ctx.paths.youtubeAuth);
    return;
  }
  writeCredentials(ctx.paths.youtubeAuth, ctx.paths.youtubeKey, store);
}

// ---------------------------------------------------------------------------
// OAuth helpers & client resolution
// ---------------------------------------------------------------------------

function maskClientId(id: string): string {
  const clean = id.trim();
  if (clean.length <= 14) return `${clean.slice(0, 4)}…`;
  return `${clean.slice(0, 8)}…${clean.slice(-14)}`;
}

/**
 * Which Google app signs in: the one named in the environment, else the editor's own saved in Settings, else the one
 * built into this build (`youtubeClient.ts`). The built-in one reads as "env" too: either way it is Scarlet's, not the
 * editor's, and needs nothing from them.
 */
function resolveClientConfig(ctx: Ctx, store = readStore(ctx)): {
  clientId?: string;
  clientSecret?: string;
  source: "env" | "custom" | "none";
} {
  if (ctx.env.youtubeClientId) {
    return {
      clientId: ctx.env.youtubeClientId,
      clientSecret: ctx.env.youtubeClientSecret,
      source: "env",
    };
  }
  if (store.customClientId) {
    return {
      clientId: store.customClientId,
      clientSecret: store.customClientSecret,
      source: "custom",
    };
  }
  const builtInSecret = DEFAULT_YOUTUBE_CLIENT_SECRET || ctx.env.youtubeClientSecret;
  if (DEFAULT_YOUTUBE_CLIENT_ID && builtInSecret) {
    return {
      clientId: DEFAULT_YOUTUBE_CLIENT_ID,
      clientSecret: builtInSecret,
      source: "env",
    };
  }
  return { source: "none" };
}

function fetchImpl(ctx: Ctx): typeof fetch {
  return ctx.options.youtube?.fetch ?? globalThis.fetch;
}

function publishStatus(ctx: Ctx): YouTubeConnectionStatus {
  const status = getYouTubeStatus(ctx);
  ctx.bus.publish({ type: "youtube.connection.updated", status });
  return status;
}

function closePendingSession(state: ContextState, opts: { forceSockets?: boolean } = { forceSockets: true }): Server | undefined {
  const pending = state.pending;
  if (!pending) return undefined;
  state.pending = undefined;
  clearTimeout(pending.timer);
  if (!pending.closed) {
    pending.closed = true;
    try { pending.server.close(); } catch { /* ignore */ }
    if (opts.forceSockets !== false) {
      try { pending.server.closeAllConnections?.(); } catch { /* ignore */ }
    }
  }
  return pending.server;
}

/** What went wrong, for the log: a code or a kind, never a message, which could carry the request's address and its sign-in code. */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return clip(code, 40);
  return error instanceof Error ? error.name : "unknown";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function getYouTubeStatus(ctx: Ctx): YouTubeConnectionStatus {
  const store = readStore(ctx);
  const state = stateFor(ctx);
  const cfg = resolveClientConfig(ctx, store);
  const base = {
    configured: !!cfg.clientId,
    configSource: cfg.source,
    ...(cfg.clientId && { clientIdHint: maskClientId(cfg.clientId) }),
    hasCustomClientId: !!store.customClientId,
    hasCustomClientSecret: !!store.customClientSecret,
  };

  if (state.pending && !state.pending.closed) {
    return {
      ...base,
      state: "connecting",
      authUrl: state.pending.authUrl,
      ...(store.tokens?.channel && { channel: store.tokens.channel, connectedAt: store.tokens.connectedAt }),
    };
  }

  if (store.tokens?.accessToken) {
    return {
      ...base,
      state: store.tokens.needsReconnect ? "error" : "connected",
      channel: store.tokens.channel,
      connectedAt: store.tokens.connectedAt,
      ...(store.tokens.needsReconnect && {
        needsReconnect: true,
        error: "Your YouTube sign-in expired or was revoked. Reconnect your account.",
      }),
    };
  }

  if (state.lastError) {
    return {
      ...base,
      state: "error",
      error: state.lastError,
    };
  }

  return {
    ...base,
    state: "disconnected",
  };
}

export function updateYouTubeConfig(ctx: Ctx, patch: YouTubeConfigRequest): YouTubeConnectionStatus {
  const store = readStore(ctx);
  if (patch.clientId !== undefined) {
    const trimmed = patch.clientId?.trim() || "";
    if (!trimmed) delete store.customClientId;
    else store.customClientId = trimmed;
  }
  if (patch.clientSecret !== undefined) {
    const trimmed = patch.clientSecret?.trim() || "";
    if (!trimmed) delete store.customClientSecret;
    else store.customClientSecret = trimmed;
  }
  writeStore(ctx, store);
  stateFor(ctx).lastError = undefined;
  ctx.log("[youtube] updated OAuth client configuration");
  return publishStatus(ctx);
}

export async function startYouTubeConnect(ctx: Ctx): Promise<{ authUrl: string; status: YouTubeConnectionStatus }> {
  const store = readStore(ctx);
  const cfg = resolveClientConfig(ctx, store);
  if (!cfg.clientId) {
    throw badRequest("youtube_not_configured", "This build can’t sign in to YouTube by itself yet. Add your own Google app in Settings first.");
  }

  const state = stateFor(ctx);
  closePendingSession(state);
  state.lastError = undefined;

  const { codeVerifier, codeChallenge, state: oauthState } = createOAuthChallenge();
  const server = createServer();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== "number") {
    server.close();
    throw new HttpError(500, "youtube_loopback_failed", "Couldn’t start the local sign-in listener.");
  }

  const redirectUri = `http://127.0.0.1:${addr.port}/oauth/youtube/callback`;
  const authBase = ctx.options.youtube?.authBaseUrl ?? DEFAULT_AUTH_BASE;
  const auth = new URL(authBase);
  auth.searchParams.set("client_id", cfg.clientId);
  auth.searchParams.set("redirect_uri", redirectUri);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", YOUTUBE_SCOPES.join(" "));
  auth.searchParams.set("state", oauthState);
  auth.searchParams.set("code_challenge", codeChallenge);
  auth.searchParams.set("code_challenge_method", "S256");
  auth.searchParams.set("access_type", "offline");
  auth.searchParams.set("prompt", "consent");
  const authUrl = auth.toString();

  const timeoutMs = ctx.options.youtube?.oauthTimeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (state.pending?.server === server) {
      closePendingSession(state);
      state.lastError = "Google sign-in timed out. Try connecting again.";
      ctx.log("[youtube] oauth timed out");
      // Nothing catches a timer: a status that can't be read must not stop the engine.
      try {
        publishStatus(ctx);
      } catch (error) {
        ctx.log(`[youtube] oauth timeout couldn’t publish its status: ${failureCode(error)}`);
      }
    }
  }, timeoutMs);
  timer.unref();

  // A second Connect that started while this one opened its listener is waiting by now: close it, or its listener
  // stays open until Scarlet quits.
  closePendingSession(state);

  const session: PendingOAuthSession = {
    server,
    state: oauthState,
    codeVerifier,
    redirectUri,
    authUrl,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    timer,
    closed: false,
  };
  state.pending = session;

  server.on("request", (req, res) => {
    // Nothing else catches this: a request that can't be read, or a status that can't be published, gets an answer
    // and a line in the log instead of stopping the engine.
    handleOAuthCallback(ctx, state, session, req, res).catch((error: unknown) => {
      ctx.log(`[youtube] oauth callback failed: ${failureCode(error)}`);
      try {
        if (res.headersSent) res.end();
        else finishCallbackResponse(res, 400, callbackHtml("Couldn’t connect YouTube", "Return to Scarlet and try connecting again.", false), session.closed ? server : undefined);
      } catch { /* the connection has gone */ }
    });
  });

  ctx.log("[youtube] oauth sign-in started");
  const status = publishStatus(ctx);
  return { authUrl, status };
}

async function handleOAuthCallback(
  ctx: Ctx,
  state: ContextState,
  session: PendingOAuthSession,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/oauth/youtube/callback") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  if (!matchesOAuthState(url, session.state)) {
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(callbackHtml("Sign-in didn’t match", "This browser tab didn’t match the active sign-in request. Return to Scarlet and try again.", false));
    ctx.log("[youtube] oauth callback rejected: state mismatch");
    return;
  }

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const message = oauthError === "access_denied"
      ? "Google sign-in was cancelled."
      : "Google couldn’t complete sign-in. Try again.";
    state.lastError = message;
    const srv = closePendingSession(state, { forceSockets: false });
    ctx.log(`[youtube] oauth callback returned error: ${oauthError}`);
    publishStatus(ctx);
    finishCallbackResponse(res, 200, callbackHtml("Couldn’t connect YouTube", `${message} You can close this tab and return to Scarlet.`, false), srv);
    return;
  }

  const code = url.searchParams.get("code");
  if (!code) {
    state.lastError = "Google didn’t return a sign-in code. Try again.";
    const srv = closePendingSession(state, { forceSockets: false });
    ctx.log("[youtube] oauth callback missing authorization code");
    publishStatus(ctx);
    finishCallbackResponse(res, 400, callbackHtml("Couldn’t connect YouTube", "Missing authorization code. You can close this tab and return to Scarlet.", false), srv);
    return;
  }

  // Cancel, Disconnect, a newer sign-in or the timeout can land while Google answers: this sign-in is then no longer
  // the one waiting, and it neither signs in nor reports a failure.
  const noLongerWaiting = () => {
    if (state.pending === session) return false;
    ctx.log("[youtube] oauth callback ignored: sign-in no longer waiting");
    finishCallbackResponse(res, 400, callbackHtml("Sign-in didn’t match", "This browser tab didn’t match the active sign-in request. Return to Scarlet and try again.", false));
    return true;
  };

  try {
    const tokenRes = await exchangeCodeForTokens(ctx, session, code);
    const channel = await fetchChannelInfo(ctx, tokenRes.accessToken);
    if (noLongerWaiting()) return;
    const current = readStore(ctx);
    current.tokens = {
      accessToken: tokenRes.accessToken,
      // Google can omit this on repeat consent. A previous channel's token would silently
      // switch the upload back to that channel as soon as the new access token expired.
      refreshToken: tokenRes.refreshToken ?? (current.tokens?.channel?.id === channel.id ? current.tokens.refreshToken : undefined),
      expiresAt: Date.now() + Math.max(60, tokenRes.expiresIn) * 1000,
      scope: tokenRes.scope,
      connectedAt: new Date().toISOString(),
      channel,
      needsReconnect: false,
    };
    writeStore(ctx, current);
    state.lastError = undefined;
    const srv = closePendingSession(state, { forceSockets: false });
    ctx.log("[youtube] connected YouTube channel");
    publishStatus(ctx);
    finishCallbackResponse(
      res,
      200,
      callbackHtml(
        "YouTube connected",
        `Connected${channel.title ? ` as ${channel.title}` : ""}. You can close this tab and return to Scarlet.`,
        true,
      ),
      srv,
    );
  } catch (err) {
    if (noLongerWaiting()) return;
    const message = err instanceof HttpError ? err.message : "Couldn’t finish connecting YouTube. Try again.";
    state.lastError = message;
    const srv = closePendingSession(state, { forceSockets: false });
    ctx.log(`[youtube] oauth token exchange failed: ${err instanceof HttpError ? err.code : "unknown"}`);
    publishStatus(ctx);
    finishCallbackResponse(res, 200, callbackHtml("Couldn’t connect YouTube", `${message} You can close this tab and return to Scarlet.`, false), srv);
  }
}

async function exchangeCodeForTokens(
  ctx: Ctx,
  session: PendingOAuthSession,
  code: string,
): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number; scope?: string }> {
  const tokenUrl = ctx.options.youtube?.tokenUrl ?? DEFAULT_TOKEN_URL;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: session.clientId,
    redirect_uri: session.redirectUri,
    code_verifier: session.codeVerifier,
  });
  if (session.clientSecret) body.set("client_secret", session.clientSecret);

  const res = await fetchImpl(ctx)(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ctx.shutdown]),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== "string") {
    const errCode = typeof json.error === "string" ? json.error : "token_exchange_failed";
    const errDesc = typeof json.error_description === "string" ? json.error_description.toLowerCase() : "";
    if (errCode === "invalid_client") {
      throw new HttpError(400, "youtube_invalid_client", "Google didn’t accept this Google app. Check its Client ID and secret in Settings and try again.");
    }
    if (errCode === "invalid_request" && errDesc.includes("client_secret")) {
      throw new HttpError(
        400,
        "youtube_missing_client_secret",
        "Google requires this app’s Client secret to finish sign-in. Paste both the Client ID and Client secret in Settings and try again.",
      );
    }
    throw new HttpError(502, errCode, "Couldn’t complete Google sign-in. Try connecting again.");
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
    expiresIn: typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : 3600,
    scope: typeof json.scope === "string" ? json.scope : undefined,
  };
}

async function fetchChannelInfo(ctx: Ctx, accessToken: string): Promise<YouTubeChannel> {
  const apiBase = (ctx.options.youtube?.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const res = await fetchImpl(ctx)(`${apiBase}/youtube/v3/channels?part=snippet&mine=true`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ctx.shutdown]),
  });
  if (res.status === 401) {
    throw new HttpError(401, "youtube_reconnect_required", "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.");
  }
  if (!res.ok) {
    throw new HttpError(502, "youtube_channel_lookup_failed", "Signed in to Google, but couldn’t read your YouTube channel.");
  }
  const json = (await res.json().catch(() => ({}))) as {
    items?: Array<{
      id?: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        thumbnails?: { default?: { url?: string }; medium?: { url?: string } };
      };
    }>;
  };
  const item = json.items?.[0];
  if (!item?.id || !item.snippet?.title) {
    throw new HttpError(400, "youtube_no_channel", "This Google account doesn’t have a YouTube channel yet. Create one on YouTube, then connect again.");
  }
  const handle = item.snippet.customUrl?.trim();
  return {
    id: item.id,
    title: item.snippet.title,
    ...(handle && { handle: handle.startsWith("@") ? handle : `@${handle}` }),
    ...(item.snippet.thumbnails?.default?.url && { thumbnailUrl: item.snippet.thumbnails.default.url }),
  };
}

export function cancelYouTubeConnect(ctx: Ctx): YouTubeConnectionStatus {
  const state = stateFor(ctx);
  closePendingSession(state);
  state.lastError = undefined;
  ctx.log("[youtube] oauth sign-in cancelled");
  return publishStatus(ctx);
}

/** Revoke only with Google. A timeout or rejected request leaves the editor to check the grant there. */
async function revokeYouTubeToken(ctx: Ctx, token: string): Promise<boolean> {
  try {
    const response = await fetchImpl(ctx)(ctx.options.youtube?.revokeUrl ?? DEFAULT_REVOKE_URL, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.any([AbortSignal.timeout(4000), ctx.shutdown]),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function disconnectYouTube(ctx: Ctx): Promise<{ status: YouTubeConnectionStatus; revocationUnconfirmed?: boolean }> {
  const state = stateFor(ctx);
  closePendingSession(state);
  state.lastError = undefined;
  state.refreshing = undefined;
  let revokeToken: string | undefined;
  let removed = false;
  try {
    const store = readStore(ctx);
    revokeToken = store.tokens?.refreshToken ?? store.tokens?.accessToken;
    delete store.tokens;
    writeStore(ctx, store);
    removed = true;
  } catch {
    // Still ask Google to revoke access if we could read the sign-in but couldn't remove it.
    ctx.log("[youtube] couldn't remove the saved YouTube sign-in");
  }

  const revoked = !!revokeToken && await revokeYouTubeToken(ctx, revokeToken);
  if (!removed) {
    const access = revoked ? "Google confirmed access was revoked." : "Check Scarlet’s access in your Google Account under Third-party connections.";
    throw new HttpError(500, "youtube_storage", `Couldn’t remove your YouTube sign-in on this computer. Try Disconnect again. ${access}`);
  }
  ctx.log("[youtube] disconnected YouTube account on this computer");
  // A failed remote revoke is a warning for this action only. Never change a newer sign-in's status.
  const status = publishStatus(ctx);
  return { status, ...(!revoked && status.state === "disconnected" && { revocationUnconfirmed: true }) };
}

/**
 * Returns a valid OAuth access token for YouTube API calls, automatically refreshing it when
 * expired or close to expiry. Never logs or returns refresh tokens.
 */
export async function getValidYouTubeAccessToken(ctx: Ctx, opts: { forceRefresh?: boolean } = {}): Promise<string> {
  const store = readStore(ctx);
  const tokens = store.tokens;
  if (!tokens?.accessToken) {
    throw new HttpError(401, "youtube_not_connected", "Connect your YouTube account in Settings before uploading.");
  }
  if (tokens.needsReconnect && !opts.forceRefresh) {
    throw new HttpError(401, "youtube_reconnect_required", "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.");
  }
  if (!opts.forceRefresh && tokens.expiresAt > Date.now() + REFRESH_LEEWAY_MS) {
    return tokens.accessToken;
  }

  const state = stateFor(ctx);
  if (state.refreshing) return state.refreshing;

  // Disconnect invalidates an in-flight refresh even when the old credentials could not be removed.
  const stillRefreshing = (): boolean => state.refreshing === run;
  const run = (async (): Promise<string> => {
    const latest = readStore(ctx);
    const cur = latest.tokens;
    if (!cur?.refreshToken) {
      if (cur) {
        cur.needsReconnect = true;
        writeStore(ctx, latest);
        publishStatus(ctx);
      }
      throw new HttpError(401, "youtube_reconnect_required", "Your YouTube sign-in expired. Reconnect your account in Settings.");
    }
    const cfg = resolveClientConfig(ctx, latest);
    if (!cfg.clientId) {
      throw new HttpError(401, "youtube_not_configured", "YouTube sign-in isn’t set up any more. Check Settings and reconnect YouTube.");
    }
    const tokenUrl = ctx.options.youtube?.tokenUrl ?? DEFAULT_TOKEN_URL;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cur.refreshToken,
      client_id: cfg.clientId,
    });
    if (cfg.clientSecret) body.set("client_secret", cfg.clientSecret);

    let res: Response;
    try {
      res = await fetchImpl(ctx)(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ctx.shutdown]),
      });
    } catch (error) {
      if (!ctx.shutdown.aborted) ctx.log(`[youtube] token refresh couldn’t reach Google: ${clip((error as Error)?.message ?? String(error))}`);
      throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again.");
    }

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // Disconnect or a new sign-in can land while Google answers. What is stored now is what gets updated: a sign-in
    // that has gone stays gone, and one that replaced it keeps its own tokens.
    const stored = readStore(ctx);
    const now = stored.tokens;
    if (!stillRefreshing() || !now?.accessToken) {
      throw new HttpError(401, "youtube_not_connected", "Connect your YouTube account in Settings before uploading.");
    }
    if (now.refreshToken !== cur.refreshToken || now.accessToken !== cur.accessToken) return now.accessToken;
    if (!res.ok || typeof json.access_token !== "string") {
      const errCode = typeof json.error === "string" ? json.error : "";
      if (res.status === 400 || res.status === 401 || errCode === "invalid_grant") {
        now.needsReconnect = true;
        writeStore(ctx, stored);
        publishStatus(ctx);
        ctx.log(`[youtube] token refresh rejected: reconnect required (HTTP ${res.status}${errCode ? ` ${clip(errCode, 40)}` : ""})`);
        throw new HttpError(401, "youtube_reconnect_required", "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.");
      }
      ctx.log(`[youtube] token refresh failed: HTTP ${res.status}${errCode ? ` ${clip(errCode, 40)}` : ""}`);
      throw new HttpError(502, "youtube_refresh_failed", "Couldn’t refresh your YouTube sign-in. Try again.");
    }

    const expiresIn = typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : 3600;
    now.accessToken = json.access_token;
    if (typeof json.refresh_token === "string" && json.refresh_token) now.refreshToken = json.refresh_token;
    now.expiresAt = Date.now() + Math.max(60, expiresIn) * 1000;
    now.needsReconnect = false;
    writeStore(ctx, stored);
    ctx.log("[youtube] refreshed access token");
    publishStatus(ctx);
    return now.accessToken;
  })().finally(() => {
    if (state.refreshing === run) state.refreshing = undefined;
  });

  state.refreshing = run;
  return run;
}

/** Bind an upload to the channel selected before rendering, including across a token refresh. */
export async function getYouTubeUploadToken(ctx: Ctx, channelId: string | undefined, forceRefresh = false): Promise<string> {
  const checkChannel = (token?: string) => {
    const current = readStore(ctx).tokens;
    if ((current && current.channel?.id !== channelId) || (token !== undefined && current?.accessToken !== token)) {
      throw new HttpError(409, "youtube_channel_changed", "Your YouTube sign-in changed. Check the channel and start the upload again.");
    }
  };
  checkChannel();
  const token = await getValidYouTubeAccessToken(ctx, { forceRefresh });
  checkChannel(token);
  // Older saved sign-ins can pair one channel's name with another channel's refresh token.
  // Check the actual destination before sending even the title or description to YouTube.
  if (channelId) {
    let channel: YouTubeChannel;
    try {
      channel = await fetchChannelInfo(ctx, token);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        checkChannel(token);
        if (!forceRefresh) return getYouTubeUploadToken(ctx, channelId, true);
        markYouTubeNeedsReconnect(ctx, token);
      }
      throw error;
    }
    checkChannel(token);
    if (channel.id !== channelId) {
      markYouTubeNeedsReconnect(ctx, token);
      throw new HttpError(401, "youtube_reconnect_required", "Your saved sign-in is for a different YouTube channel. Reconnect your account in Settings.");
    }
  }
  return token;
}

/** A late rejection of an older access token must leave a newer sign-in alone. */
export function markYouTubeNeedsReconnect(ctx: Ctx, rejectedToken?: string): void {
  const store = readStore(ctx);
  if (!store.tokens || (rejectedToken !== undefined && store.tokens.accessToken !== rejectedToken)) return;
  store.tokens.needsReconnect = true;
  writeStore(ctx, store);
  publishStatus(ctx);
}
