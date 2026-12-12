/**
 * The extra model providers: Ollama and LM Studio, which run models on this computer, OpenRouter, which routes to
 * many hosted models, and a custom endpoint, any server or proxy the editor names that speaks Anthropic's API. None
 * is a harness of its own: each run goes through Claude Code pointed at the provider's Anthropic-compatible endpoint.
 * This file says where each provider is, whether it is up and which models it has, and the environment that points
 * Claude Code at it.
 */
import { isIPv4 } from "node:net";
import { AGENT_LABEL, PROVIDER_DEFAULT_URL, sideCheckSlots, type AgentAvailability, type AgentId, type ExtraProvider } from "@scarlet/shared";
import type { ProvidersConfig } from "./config.js";
import { MODEL_ID } from "./modelCatalog.js";
import { inputModalities } from "./inputModalities.js";

export type FetchFn = typeof fetch;

/** How long one probe of a provider may take, so a provider that is down never holds up the CLI checks. */
export const PROBE_TIMEOUT_MS = 2500;

/** Attribution headers sent on OpenRouter requests so OpenRouter can track usage for Scarlet. */
const OPENROUTER_HEADERS = {
  "HTTP-Referer": "https://github.com/Forward-Future/scarlet",
  "X-Title": "Scarlet",
} as const;

const OPENROUTER_HEADER_LINES = Object.entries(OPENROUTER_HEADERS).map(([key, value]) => `${key}: ${value}`).join("\n");

/** The two providers that run models on this computer. */
export const LOCAL_PROVIDERS = ["ollama", "lmstudio"] as const satisfies readonly ExtraProvider[];

export function isLocalProvider(agent: string): boolean {
  return (LOCAL_PROVIDERS as readonly string[]).includes(agent);
}

/** Where each provider is, as agent.json and the environment set it up. */
export interface ResolvedProviders {
  ollama: { url: string; disabled: boolean };
  lmstudio: { url: string; disabled: boolean };
  openrouter: { url: string; apiKey?: string; disabled: boolean };
  /** No address means it isn't set up. */
  custom: { url?: string; apiKey?: string; disabled: boolean };
}

const DEFAULT_PORT = { ollama: 11434, lmstudio: 1234 } as const;

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/**
 * A local server's address as Ollama reads OLLAMA_HOST: `host:port`, a bare host, `0.0.0.0` or a full URL. With no
 * scheme it is http on the default port. A custom endpoint (0) has no port of its own and may be sent a key, so a name
 * on the internet is https there. `0.0.0.0` (listen everywhere) is reached on 127.0.0.1. A user
 * name, password, query and trailing `/v1` are dropped: the address goes on Claude Code's command line, which other
 * programs can read, and Claude Code adds `/v1` itself. Undefined when it isn't an address at all.
 */
export function normalizeHost(value: string | undefined, defaultPort: number): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const candidate = hasScheme ? raw : raw.startsWith(":") ? `http://127.0.0.1${raw}` : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  // Parse the original authority again. The provisional HTTP parser already removed an explicit :80.
  if (!hasScheme && !defaultPort && onTheInternet(url.hostname)) url = new URL(`https://${raw}`);
  if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
  // With a scheme the scheme's own port applies, as in Ollama; without one, the provider's.
  if (!hasScheme && !url.port && defaultPort) url.port = String(defaultPort);
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
  return `${url.origin}${path}`;
}

/** A name other people's computers can look up, unlike an IP address, `localhost` or a name on the editor's own network. */
const onTheInternet = (name: string) => name.includes(".") && !/^[\d.]+$/.test(name) && !name.startsWith("[")
  && !/\.(localhost|local|lan|internal|home\.arpa|ts\.net)$/.test(name);

/** Plain HTTP may carry a custom key only on this computer. Check the parsed host, including canonical IPs. */
function canSendCustomKey(address: string): boolean {
  const url = URL.parse(address);
  if (!url) return false;
  const host = url.hostname;
  return url.protocol === "https:" || (url.protocol === "http:" &&
    (host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."))));
}

/** Each provider's address, key and switch: agent.json first, then the environment, then the default. */
export function resolveProviders(config: ProvidersConfig | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedProviders {
  const local = (id: "ollama" | "lmstudio", envVar: string) => {
    const own = config?.[id];
    return {
      url: normalizeHost(own?.url, DEFAULT_PORT[id]) ?? normalizeHost(env[envVar], DEFAULT_PORT[id]) ?? PROVIDER_DEFAULT_URL[id],
      disabled: own?.disabled === true,
    };
  };
  const apiKey = text(config?.openrouter?.apiKey) ?? text(env.OPENROUTER_API_KEY);
  const envUrl = normalizeHost(env.SCARLET_CUSTOM_URL, 0);
  const savedUrl = normalizeHost(config?.custom?.url, 0);
  const customUrl = savedUrl ?? envUrl;
  // Each key needs an address from its own source. A different source may override the path on the same origin.
  const envKeyFits = envUrl && customUrl && new URL(envUrl).origin === new URL(customUrl).origin;
  const customKey = (savedUrl ? text(config?.custom?.apiKey) : undefined) ?? (envKeyFits ? text(env.SCARLET_CUSTOM_API_KEY) : undefined);
  return {
    ollama: local("ollama", "OLLAMA_HOST"),
    lmstudio: local("lmstudio", "LMSTUDIO_HOST"),
    openrouter: { url: PROVIDER_DEFAULT_URL.openrouter, ...(apiKey ? { apiKey } : {}), disabled: config?.openrouter?.disabled === true },
    custom: { ...(customUrl ? { url: customUrl } : {}), ...(customKey ? { apiKey: customKey } : {}), disabled: config?.custom?.disabled === true },
  };
}

// -- detection --------------------------------------------------------------

interface Reply {
  status: number;
  ok: boolean;
  body: unknown;
}

/** One request with its own deadline. Undefined when the server can't be reached or didn't answer in time. */
async function request(fetchFn: FetchFn, url: string, init: RequestInit = {}): Promise<Reply | undefined> {
  try {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const body = await res.json().catch(() => undefined);
    return { status: res.status, ok: res.ok, body };
  } catch {
    return undefined;
  }
}

const list = (body: unknown, key: string): unknown[] => {
  const value = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
  return Array.isArray(value) ? value : [];
};
const field = (item: unknown, key: string) => (item && typeof item === "object" ? text((item as Record<string, unknown>)[key]) : undefined);

interface ProviderEntry {
  id: string;
  label?: string;
  inputModalities?: string[];
}

function listedInputs(item: unknown): string[] | undefined {
  if (!item || typeof item !== "object") return undefined;
  const row = item as { input_modalities?: unknown; architecture?: { input_modalities?: unknown } };
  return inputModalities(row.input_modalities) ?? inputModalities(row.architecture?.input_modalities);
}

/** A reachable provider as the host reports it: its models, by the IDs passed to Claude Code, with no effort or speed. */
function ready(id: ExtraProvider, models: ProviderEntry[], extra: Partial<AgentAvailability> = {}): AgentAvailability {
  const usable = models.filter((m, i) => MODEL_ID.test(m.id) && models.findIndex((n) => n.id === m.id) === i);
  return {
    id,
    installed: true,
    loggedIn: true,
    ...extra,
    models: usable.map((m) => m.id),
    modelLabels: Object.fromEntries(usable.map((m) => [m.id, m.label ?? m.id])),
    modelOptions: Object.fromEntries(usable.map((m) => [m.id, {
      efforts: [], speeds: [], ...(m.inputModalities && { inputModalities: m.inputModalities }),
    }])),
  };
}

/** Entries that were offered at the last successful probe, keyed by address and name. */
const ollamaLastAnswer = new Map<string, ProviderEntry>();

/**
 * Whether to offer a model, from its `/api/show` probe. An answer decides and is remembered: its `capabilities` list
 * has `tools`, or, from an Ollama that lists none (one from before `capabilities`), it isn't an embedding model. A probe
 * that got no answer says nothing of the model, so the last answer this process got for it at that address stands, and
 * a model never answered for is left out until a probe answers. The desktop host does the same (`ollama_offers`).
 */
function ollamaOffers(url: string, name: string, show: Reply | undefined): ProviderEntry | undefined {
  const key = `${url}\n${name}`;
  if (!show) return ollamaLastAnswer.get(key);
  const caps = show.ok ? (show.body as { capabilities?: unknown } | undefined)?.capabilities : undefined;
  if (Array.isArray(caps) ? !caps.includes("tools") : /embed/i.test(name)) {
    ollamaLastAnswer.delete(key);
    return undefined;
  }
  const inputs = Array.isArray(caps) ? inputModalities(caps.map(c => c === "vision" ? "image" : c === "completion" ? "text" : c)) : undefined;
  const entry = { id: name, inputModalities: inputs };
  ollamaLastAnswer.set(key, entry);
  return entry;
}

/** Ollama's models that can call tools; an Ollama from before `capabilities` keeps all but embedding models. */
export async function detectOllama(url: string, fetchFn: FetchFn): Promise<AgentAvailability> {
  const [tags, version] = await Promise.all([request(fetchFn, `${url}/api/tags`), request(fetchFn, `${url}/api/version`)]);
  if (!tags?.ok) return { id: "ollama", installed: false };
  const names = list(tags.body, "models").map((m) => field(m, "name")).filter((n): n is string => !!n);
  const kept = await Promise.all(names.map(async (name) => {
    const show = await request(fetchFn, `${url}/api/show`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: name }) });
    return ollamaOffers(url, name, show);
  }));
  const v = field(version?.body, "version");
  return ready("ollama", kept.filter((entry) => entry !== undefined), v ? { version: v } : {});
}

/** LM Studio's language models, from its own list when it has one, else the OpenAI-style list without embedding models. */
export async function detectLmStudio(url: string, fetchFn: FetchFn): Promise<AgentAvailability> {
  const own = await request(fetchFn, `${url}/api/v0/models`);
  if (own?.ok) {
    return ready("lmstudio", list(own.body, "data").flatMap(m => {
      const id = field(m, "id");
      const type = field(m, "type");
      if (!id || (type !== "llm" && type !== "vlm")) return [];
      return [{ id, inputModalities: listedInputs(m) ?? (type === "vlm" ? ["text", "image"] : ["text"]) }];
    }));
  }
  const openai = await request(fetchFn, `${url}/v1/models`);
  if (!openai?.ok) return { id: "lmstudio", installed: false };
  return ready("lmstudio", modelEntries(openai.body).map(({ id, inputModalities }) => ({ id, inputModalities })));
}

/** OpenRouter's models that can call tools, and whether it takes the key. The key goes only in the header. */
export async function detectOpenRouter(apiKey: string, fetchFn: FetchFn): Promise<AgentAvailability> {
  const [models, key] = await Promise.all([
    request(fetchFn, "https://openrouter.ai/api/v1/models?supported_parameters=tools", { headers: { ...OPENROUTER_HEADERS } }),
    request(fetchFn, "https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${apiKey}`, ...OPENROUTER_HEADERS } }),
  ]);
  if (!models?.ok) return { id: "openrouter", installed: false };
  const entries = list(models.body, "data").flatMap((m) => {
    const id = field(m, "id");
    return id ? [{ id, label: field(m, "name"), inputModalities: listedInputs(m) }] : [];
  });
  const refused = key?.status === 401 || key?.status === 403;
  return ready("openrouter", entries, { auth: "api_key", ...(refused ? { loggedIn: false } : {}) });
}

/** An Anthropic or OpenAI-style model list's entries: id and name, without embedding models. */
function modelEntries(body: unknown): ProviderEntry[] {
  return list(body, "data").flatMap((m) => {
    const id = field(m, "id");
    if (!id || /embed/i.test(id)) return [];
    const label = field(m, "display_name") ?? field(m, "name");
    return [{ id, label, inputModalities: listedInputs(m) }];
  });
}

/**
 * A custom endpoint's models, from `GET {url}/v1/models` with the key as a bearer token, as Claude Code will send it.
 * A refusal (401 or 403) is reachable but signed out, so Settings can say the key wasn't accepted. The key goes only
 * in the header.
 */
export async function detectCustom(url: string, apiKey: string | undefined, fetchFn: FetchFn): Promise<AgentAvailability> {
  if (apiKey && !canSendCustomKey(url)) return { id: "custom", installed: false };
  const reply = await request(fetchFn, `${url}/v1/models`, apiKey ? { redirect: "error", headers: { authorization: `Bearer ${apiKey}` } } : {});
  const auth = apiKey ? { auth: "api_key" as const } : {};
  if (reply?.status === 401 || reply?.status === 403) return ready("custom", [], { ...auth, loggedIn: false });
  if (!reply?.ok) return { id: "custom", installed: false };
  return ready("custom", modelEntries(reply.body), auth);
}

/**
 * One entry per provider, in order ollama, lmstudio, openrouter, custom, probed together. A provider switched off,
 * out of reach, (OpenRouter) without a key or (a custom endpoint) without an address is not installed; so is each
 * when Claude Code, which runs them, is missing.
 */
export async function detectProviders(providers: ResolvedProviders, fetchFn: FetchFn, claudeInstalled: boolean | Promise<boolean>): Promise<AgentAvailability[]> {
  const off = (id: ExtraProvider): AgentAvailability => ({ id, installed: false });
  const { ollama, lmstudio, openrouter, custom } = providers;
  const probes = await Promise.all([
    ollama.disabled ? off("ollama") : detectOllama(ollama.url, fetchFn).catch(() => off("ollama")),
    lmstudio.disabled ? off("lmstudio") : detectLmStudio(lmstudio.url, fetchFn).catch(() => off("lmstudio")),
    openrouter.disabled || !openrouter.apiKey ? off("openrouter") : detectOpenRouter(openrouter.apiKey, fetchFn).catch(() => off("openrouter")),
    custom.disabled || !custom.url ? off("custom") : detectCustom(custom.url, custom.apiKey, fetchFn).catch(() => off("custom")),
  ]);
  return (await claudeInstalled) ? probes : probes.map((p) => off(p.id as ExtraProvider));
}

// -- claiming ---------------------------------------------------------------

/**
 * Tasks a runtime may run at once on this host, requests and side checks in their own slots. A model on this computer
 * runs one of each at a time: a second would share the same machine's memory and slow both. A custom endpoint is
 * usually a gateway in front of hosted models, so it takes as many as the CLIs. Side checks keep a slot of their own
 * so a request waiting on its own check never waits behind itself.
 */
export function parallelLimits(agent: AgentId, maxParallel: number): { tasks: number; checks: number } {
  return isLocalProvider(agent) ? { tasks: 1, checks: 1 } : { tasks: maxParallel, checks: sideCheckSlots(maxParallel) };
}

// -- running ----------------------------------------------------------------

/** Routing and credentials for the previous endpoint, including arbitrary headers that may contain secrets. */
const ROUTING_VARS = [
  "SCARLET_CUSTOM_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
];

/** Claude Code's model variables: every tier and its subagents use the one model the editor chose. */
const MODEL_VARS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
];

/**
 * The environment that points Claude Code at a provider, built on the run's own: the provider's address and token,
 * an empty API key (so `--bare` stays off), no Anthropic sign-in or cloud, and the chosen model for every tier.
 * `settingsEnv` omits the token from Claude Code's `--settings` flag, which is visible on the command line.
 * An error in plain words when the run can't start: no model chosen, no OpenRouter key, or no custom endpoint address.
 * A custom endpoint without a key gets a placeholder token, as a local server does.
 */
export function providerRunEnv(
  agent: ExtraProvider,
  model: string | undefined,
  base: NodeJS.ProcessEnv,
  providers: ResolvedProviders,
): { env: NodeJS.ProcessEnv; settingsEnv: Record<string, string> } | { error: string } {
  const token = agent === "openrouter" ? providers.openrouter.apiKey : agent === "custom" ? providers.custom.apiKey ?? agent : agent;
  if (!token) return { error: "Add an OpenRouter key to use OpenRouter." };
  const url = providers[agent].url;
  if (!url) return { error: "Add the custom endpoint's address to use it." };
  if (agent === "custom" && providers.custom.apiKey && !canSendCustomKey(url)) {
    return { error: "Use an https:// address to send a custom endpoint key to another computer." };
  }
  if (!model) return { error: `Choose a model for ${AGENT_LABEL[agent]} first.` };
  const settingsEnv: Record<string, string> = {
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: "",
    ...Object.fromEntries(MODEL_VARS.map((name) => [name, model])),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
  };
  const drop = new Set([...ROUTING_VARS, ...MODEL_VARS]);
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(base).filter(([k]) => !drop.has(k.toUpperCase())));
  Object.assign(env, settingsEnv, { ANTHROPIC_AUTH_TOKEN: token });
  // Override headers in the user's Claude settings too. Only Scarlet's public attribution can cross endpoints.
  const headers = agent === "openrouter" ? OPENROUTER_HEADER_LINES : "";
  if (headers) env.ANTHROPIC_CUSTOM_HEADERS = headers;
  return { env, settingsEnv: { ...settingsEnv, ANTHROPIC_CUSTOM_HEADERS: headers } };
}
