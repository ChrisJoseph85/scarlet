import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { detect, formatAvailability, type ExecFn } from "./detect.js";
import { claimableAgents } from "./host.js";
import {
  detectCustom, detectLmStudio, detectOllama, detectOpenRouter, detectProviders, normalizeHost, parallelLimits, providerRunEnv, resolveProviders,
  type FetchFn,
} from "./providers.js";
import { buildClaudeCommand, runAgent, RUNNERS, runnerFor } from "./runners/index.js";
import type { RunAgentOptions } from "./runners/types.js";

/** A stand-in for the network: each route's JSON reply (or status), and a note of every request made. */
function fakeFetch(routes: Record<string, unknown | ((init: RequestInit | undefined) => unknown)>, seen: Array<{ url: string; init?: RequestInit }> = []): FetchFn {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    const key = init?.method === "POST" ? `POST ${url} ${String(init.body)}` : url;
    const route = routes[key];
    if (route === undefined) throw new TypeError("fetch failed");
    const reply = typeof route === "function" ? route(init) : route;
    if (typeof reply === "number") return new Response("{}", { status: reply });
    return Response.json(reply);
  }) as FetchFn;
}

const OLLAMA = "http://127.0.0.1:11434";
const LMSTUDIO = "http://127.0.0.1:1234";
const CUSTOM = "http://127.0.0.1:10100";
const show = (model: string) => `POST ${OLLAMA}/api/show ${JSON.stringify({ model })}`;

describe("resolveProviders", () => {
  it("normalizes Ollama-style host values", () => {
    expect(normalizeHost("0.0.0.0", 11434)).toBe("http://127.0.0.1:11434");
    expect(normalizeHost("0.0.0.0:9000", 11434)).toBe("http://127.0.0.1:9000");
    expect(normalizeHost("gpu-box", 11434)).toBe("http://gpu-box:11434");
    expect(normalizeHost("gpu-box:8080", 1234)).toBe("http://gpu-box:8080");
    expect(normalizeHost(":9000", 11434)).toBe("http://127.0.0.1:9000");
    expect(normalizeHost("http://localhost:1234/v1/", 1234)).toBe("http://localhost:1234");
    expect(normalizeHost("https://ollama.example.com/", 11434)).toBe("https://ollama.example.com");
    expect(normalizeHost("http://localhost:11434/", 11434)).toBe("http://localhost:11434");
    expect(normalizeHost("  ", 11434)).toBeUndefined();
    expect(normalizeHost("ftp://x", 11434)).toBeUndefined();
    expect(normalizeHost(undefined, 11434)).toBeUndefined();
    // A custom endpoint has no port of its own, and its address goes on Claude Code's command line: no password.
    expect(normalizeHost("gateway.example", 0)).toBe("https://gateway.example");
    expect(normalizeHost("gateway.example:80", 0)).toBe("https://gateway.example:80");
    expect(normalizeHost("http://gateway.example", 0)).toBe("http://gateway.example");
    for (const own of ["localhost:4000", "gpu-box:4000", "gpu-box.local:4000", "10.0.0.5:4000"]) expect(normalizeHost(own, 0)).toBe(`http://${own}`);
    expect(normalizeHost("https://ana:s3cret@gateway.example/anthropic/v1?x=1", 0)).toBe("https://gateway.example/anthropic");
  });

  it("takes agent.json first, then the environment, then the defaults", () => {
    expect(resolveProviders(undefined, {})).toEqual({
      ollama: { url: OLLAMA, disabled: false },
      lmstudio: { url: LMSTUDIO, disabled: false },
      openrouter: { url: "https://openrouter.ai/api", disabled: false },
      custom: { disabled: false },
    });
    const env = { OLLAMA_HOST: "0.0.0.0", LMSTUDIO_HOST: "studio:4321", OPENROUTER_API_KEY: "sk-or-env" };
    expect(resolveProviders(undefined, env)).toMatchObject({
      ollama: { url: OLLAMA }, lmstudio: { url: "http://studio:4321" }, openrouter: { apiKey: "sk-or-env" },
    });
    const file = { ollama: { url: "http://box:11434", disabled: true }, lmstudio: { disabled: false }, openrouter: { apiKey: "sk-or-file" } };
    expect(resolveProviders(file, env)).toMatchObject({
      ollama: { url: "http://box:11434", disabled: true }, lmstudio: { url: "http://studio:4321", disabled: false }, openrouter: { apiKey: "sk-or-file" },
    });
    // An empty key in the file leaves the environment's.
    expect(resolveProviders({ openrouter: { apiKey: " " } }, env).openrouter.apiKey).toBe("sk-or-env");
    // A custom endpoint: agent.json, else SCARLET_CUSTOM_URL and SCARLET_CUSTOM_API_KEY, else not set up.
    const customEnv = { SCARLET_CUSTOM_URL: "127.0.0.1:10100/v1", SCARLET_CUSTOM_API_KEY: "sk-gw-env" };
    expect(resolveProviders(undefined, customEnv).custom).toEqual({ url: CUSTOM, apiKey: "sk-gw-env", disabled: false });
    expect(resolveProviders({ custom: { url: "https://gw.example", apiKey: "sk-gw-file", disabled: true } }, customEnv).custom)
      .toEqual({ url: "https://gw.example", apiKey: "sk-gw-file", disabled: true });
    // The environment's key stays with the environment's server.
    expect(resolveProviders({ custom: { url: "https://gw.example" } }, customEnv).custom).toEqual({ url: "https://gw.example", disabled: false });
    expect(resolveProviders({ custom: { url: `${CUSTOM}/v2` } }, customEnv).custom).toEqual({ url: `${CUSTOM}/v2`, apiKey: "sk-gw-env", disabled: false });
    expect(resolveProviders({ custom: { url: "gw.example" } }, {}).custom).toEqual({ url: "https://gw.example", disabled: false });
    expect(resolveProviders({ custom: { url: "ftp://nope" } }, {}).custom).toEqual({ disabled: false });
  });

  it("uses a custom key only with a valid address from its own source, including after an environment change", async () => {
    const env = { SCARLET_CUSTOM_URL: "https://second.example" };
    for (const url of [undefined, "ftp://invalid"]) {
      const fromFile = resolveProviders({ custom: { url, apiKey: "saved" } }, env);
      const fromEnv = resolveProviders({ custom: { url: env.SCARLET_CUSTOM_URL } }, { SCARLET_CUSTOM_URL: url, SCARLET_CUSTOM_API_KEY: "inherited" });
      for (const p of [fromFile, fromEnv]) {
        expect(p.custom.apiKey).toBeUndefined();
        const seen: Array<{ url: string; init?: RequestInit }> = [];
        await detectCustom(p.custom.url!, p.custom.apiKey, fakeFetch({ "https://second.example/v1/models": { data: [] } }, seen));
        expect(seen).toHaveLength(1);
        expect(seen[0]!.init?.headers).toBeUndefined();
        expect(providerRunEnv("custom", "m", {}, p)).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: "custom" } });
      }
    }
    const pair = { SCARLET_CUSTOM_URL: "https://GATEWAY.example:443/original", SCARLET_CUSTOM_API_KEY: "paired" };
    expect(resolveProviders({ custom: { url: "https://gateway.example/new" } }, pair).custom.apiKey).toBe("paired");
    expect(resolveProviders({ custom: { url: "https://gateway.example:444/new" } }, pair).custom.apiKey).toBeUndefined();
  });
});

describe("detecting the providers", () => {
  it("updates the available inputs on a fresh list, keeping a timed-out local answer", async () => {
    const tags = { [`${OLLAMA}/api/tags`]: { models: [{ name: "sample" }] } };
    const refresh = async (capabilities?: string[]) => {
      const answer = capabilities ? { [show("sample")]: { capabilities } } : {};
      return (await detectOllama(OLLAMA, fakeFetch({ ...tags, ...answer }))).modelOptions?.sample;
    };
    expect(await refresh(["tools", "completion", "vision"])).toMatchObject({ inputModalities: ["text", "image"] });
    expect(await refresh()).toMatchObject({ inputModalities: ["text", "image"] });
    expect(await refresh(["tools", "completion"])).toMatchObject({ inputModalities: ["text"] });
    expect(await refresh(["vision"])).toBeUndefined();
    expect(await refresh()).toBeUndefined();
  });

  it("keeps image input distinct from video and ignores output formats and malformed declarations", async () => {
    const native = { data: [{ id: "a", type: "vlm" }, { id: "b", type: "llm" }] };
    const studio = await detectLmStudio(LMSTUDIO, fakeFetch({ [`${LMSTUDIO}/api/v0/models`]: native }));
    expect(studio.modelOptions?.a?.inputModalities).toEqual(["text", "image"]);
    expect(studio.modelOptions?.b?.inputModalities).toEqual(["text"]);
    const entries = { data: [
      { id: "a", architecture: { input_modalities: ["text", "audio", "video", "file", "audio"], output_modalities: ["image"] } },
      { id: "b", input_modalities: ["text"], output_modalities: ["audio"] },
      { id: "c", input_modalities: "image" }, { id: "d", input_modalities: ["file"] },
    ] };
    const routed = await detectOpenRouter("key", fakeFetch({ "https://openrouter.ai/api/v1/models?supported_parameters=tools": entries }));
    const custom = await detectCustom(CUSTOM, undefined, fakeFetch({ [`${CUSTOM}/v1/models`]: entries }));
    const legacy = await detectLmStudio(LMSTUDIO, fakeFetch({ [`${LMSTUDIO}/v1/models`]: entries }));
    for (const found of [routed, custom, legacy]) {
      expect(found.modelOptions?.a?.inputModalities).toEqual(["text", "audio", "video"]);
      expect(found.modelOptions?.b?.inputModalities).toEqual(["text"]);
      expect(found.modelOptions?.c).not.toHaveProperty("inputModalities");
      expect(found.modelOptions?.d).not.toHaveProperty("inputModalities");
    }
  });

  it("keeps Ollama's models that call tools, and all but embedding models on an Ollama without capabilities", async () => {
    const fetchFn = fakeFetch({
      [`${OLLAMA}/api/tags`]: { models: [{ name: "qwen3:8b" }, { name: "gemma3:4b" }, { name: "nomic-embed-text:latest" }, { name: "llama3.1:8b" }, { name: "old-embed" }] },
      [`${OLLAMA}/api/version`]: { version: "0.12.3" },
      [show("qwen3:8b")]: { capabilities: ["completion", "tools", "thinking"] },
      [show("gemma3:4b")]: { capabilities: ["completion", "vision"] },
      [show("nomic-embed-text:latest")]: { capabilities: ["embedding"] },
      [show("llama3.1:8b")]: { details: {} },
      [show("old-embed")]: { details: {} },
    });
    const found = await detectOllama(OLLAMA, fetchFn);
    const [current, legacy] = found.models!;
    expect(found).toEqual({
      id: "ollama", installed: true, loggedIn: true, version: "0.12.3",
      models: ["qwen3:8b", "llama3.1:8b"],
      modelLabels: { "qwen3:8b": "qwen3:8b", "llama3.1:8b": "llama3.1:8b" },
      modelOptions: { [current!]: { efforts: [], speeds: [], inputModalities: ["text"] }, [legacy!]: { efforts: [], speeds: [] } },
    });
    expect(await detectOllama(OLLAMA, fakeFetch({}))).toEqual({ id: "ollama", installed: false });
  });

  it("leaves out an Ollama model whose probe got no answer, until one answers, and then stands by the last answer", async () => {
    // An address of this test's own: what a model last answered is kept for as long as the process runs.
    const url = "http://127.0.0.1:11999";
    const at = (model: string) => `POST ${url}/api/show ${JSON.stringify({ model })}`;
    const tags = { [`${url}/api/tags`]: { models: [{ name: "qwen3:8b" }, { name: "gemma3:4b" }, { name: "llama3.1:8b" }, { name: "busy:70b" }] } };
    const models = async (shows: Record<string, unknown>) => (await detectOllama(url, fakeFetch({ ...tags, ...shows }))).models;

    // No probe answered (the server was busy loading a model): none is known to call tools, so none is offered.
    expect(await models({})).toEqual([]);
    // Each answer decides: tools, no tools, an older Ollama with no list (and its refusal of the question), and still nothing for one.
    expect(await models({ [at("qwen3:8b")]: { capabilities: ["completion", "tools"] }, [at("gemma3:4b")]: { capabilities: ["completion"] }, [at("llama3.1:8b")]: 400 }))
      .toEqual(["qwen3:8b", "llama3.1:8b"]);
    // Nothing answers again: what each last said stands, and the one never heard from stays out.
    expect(await models({})).toEqual(["qwen3:8b", "llama3.1:8b"]);
    // A later answer replaces the earlier one.
    expect(await models({ [at("qwen3:8b")]: { capabilities: ["completion"] }, [at("busy:70b")]: { capabilities: ["tools"] } })).toEqual(["llama3.1:8b", "busy:70b"]);
    expect(await models({})).toEqual(["llama3.1:8b", "busy:70b"]);
    // The same names at another address were never asked there.
    const other = "http://gpu-box:11434";
    expect((await detectOllama(other, fakeFetch({ [`${other}/api/tags`]: tags[`${url}/api/tags`] }))).models).toEqual([]);
  });

  it("reads LM Studio's own list, else the OpenAI-style one", async () => {
    const own = fakeFetch({ [`${LMSTUDIO}/api/v0/models`]: { data: [{ id: "qwen/qwen3-8b", type: "llm" }, { id: "gemma-3", type: "vlm" }, { id: "text-embedding-nomic", type: "embeddings" }] } });
    expect((await detectLmStudio(LMSTUDIO, own)).models).toEqual(["qwen/qwen3-8b", "gemma-3"]);
    const openai = fakeFetch({ [`${LMSTUDIO}/api/v0/models`]: 404, [`${LMSTUDIO}/v1/models`]: { data: [{ id: "qwen/qwen3-8b" }, { id: "text-embedding-nomic-embed" }] } });
    expect(await detectLmStudio(LMSTUDIO, openai)).toMatchObject({ installed: true, loggedIn: true, models: ["qwen/qwen3-8b"], modelLabels: { "qwen/qwen3-8b": "qwen/qwen3-8b" } });
    expect(await detectLmStudio(LMSTUDIO, fakeFetch({}))).toEqual({ id: "lmstudio", installed: false });
  });

  it("lists OpenRouter's tool models with their names and checks the key, sending it only in the header", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const models = { data: [{ id: "anthropic/claude-sonnet-4", name: "Anthropic: Claude Sonnet 4" }, { id: "qwen/qwen3-coder:free", name: "Qwen3 Coder (free)" }, { id: "bad id", name: "Bad" }] };
    const fetchFn = fakeFetch({ "https://openrouter.ai/api/v1/models?supported_parameters=tools": models, "https://openrouter.ai/api/v1/key": { data: {} } }, seen);
    expect(await detectOpenRouter("sk-or-1", fetchFn)).toEqual({
      id: "openrouter", installed: true, loggedIn: true, auth: "api_key",
      models: ["anthropic/claude-sonnet-4", "qwen/qwen3-coder:free"],
      modelLabels: { "anthropic/claude-sonnet-4": "Anthropic: Claude Sonnet 4", "qwen/qwen3-coder:free": "Qwen3 Coder (free)" },
      modelOptions: { "anthropic/claude-sonnet-4": { efforts: [], speeds: [] }, "qwen/qwen3-coder:free": { efforts: [], speeds: [] } },
    });
    const modelsCall = seen.find((s) => s.url.includes("/models"))!;
    expect(modelsCall.init?.headers).toMatchObject({
      "HTTP-Referer": "https://github.com/Forward-Future/scarlet",
      "X-Title": "Scarlet",
    });
    const keyCall = seen.find((s) => s.url.endsWith("/key"))!;
    expect(keyCall.init?.headers).toMatchObject({
      authorization: "Bearer sk-or-1",
      "HTTP-Referer": "https://github.com/Forward-Future/scarlet",
      "X-Title": "Scarlet",
    });
    expect(seen.filter((s) => s.url.includes("sk-or-1"))).toEqual([]);
    const refused = fakeFetch({ "https://openrouter.ai/api/v1/models?supported_parameters=tools": models, "https://openrouter.ai/api/v1/key": 401 });
    expect(await detectOpenRouter("sk-or-bad", refused)).toMatchObject({ installed: true, loggedIn: false, auth: "api_key" });
  });

  it("lists a custom endpoint's models, sending its key only as a bearer token, and says when it refuses the key", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const models = { data: [
      { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", type: "model" },
      { id: "qwen3-coder", object: "model" }, { id: "text-embedding-3-small", object: "model" }, { id: "bad id" },
    ] };
    expect(await detectCustom(CUSTOM, "sk-gw-1", fakeFetch({ [`${CUSTOM}/v1/models`]: models }, seen))).toEqual({
      id: "custom", installed: true, loggedIn: true, auth: "api_key",
      models: ["claude-sonnet-4-5", "qwen3-coder"],
      modelLabels: { "claude-sonnet-4-5": "Claude Sonnet 4.5", "qwen3-coder": "qwen3-coder" },
      modelOptions: { "claude-sonnet-4-5": { efforts: [], speeds: [] }, "qwen3-coder": { efforts: [], speeds: [] } },
    });
    expect((seen[0]!.init?.headers as Record<string, string>).authorization).toBe("Bearer sk-gw-1");
    expect(seen[0]!.init?.redirect).toBe("error");
    expect(seen.filter((s) => s.url.includes("sk-gw-1"))).toEqual([]);
    // No key: no header, and no claim of one.
    const open: Array<{ url: string; init?: RequestInit }> = [];
    const keyless = await detectCustom(CUSTOM, undefined, fakeFetch({ [`${CUSTOM}/v1/models`]: models }, open));
    expect(keyless).toMatchObject({ installed: true, loggedIn: true, models: ["claude-sonnet-4-5", "qwen3-coder"] });
    expect(keyless).not.toHaveProperty("auth");
    expect(open[0]!.init?.headers).toBeUndefined();
    // A refusal is reachable but signed out; anything else that fails is not there.
    for (const status of [401, 403]) {
      expect(await detectCustom(CUSTOM, "sk-gw-bad", fakeFetch({ [`${CUSTOM}/v1/models`]: status })))
        .toMatchObject({ installed: true, loggedIn: false, models: [] });
    }
    expect(await detectCustom(CUSTOM, "k", fakeFetch({ [`${CUSTOM}/v1/models`]: 500 }))).toEqual({ id: "custom", installed: false });
    expect(await detectCustom(CUSTOM, "k", fakeFetch({}))).toEqual({ id: "custom", installed: false });
  });

  it("requires HTTPS for remote keys during discovery and runs, preserving loopback and keyless LAN use", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    for (const url of ["192.0.2.1:4000", "[2001:db8::1]:4000", "10.0.0.8", "http://gateway.example", "http://127.example", "http://localhost.example"]) {
      const p = resolveProviders({ custom: { url, apiKey: "test" } }, {});
      expect(await detectCustom(p.custom.url!, p.custom.apiKey, fakeFetch({}, seen))).toEqual({ id: "custom", installed: false });
      expect(providerRunEnv("custom", "m", {}, p)).toEqual({ error: expect.stringContaining("https://") });
    }
    expect(seen).toEqual([]);
    for (const url of ["https://192.0.2.1", "http://localhost", "http://127.0.0.2", "http://[::1]"]) {
      const p = resolveProviders({ custom: { url, apiKey: "test" } }, {});
      expect(providerRunEnv("custom", "m", {}, p)).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: "test" } });
      expect(await detectCustom(url, "test", fakeFetch({ [`${url}/v1/models`]: { data: [] } }))).toMatchObject({ installed: true });
    }
    const lan = resolveProviders({ custom: { url: "http://gpu-box" } }, {});
    expect(providerRunEnv("custom", "m", {}, lan)).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: "custom" } });
    expect(await detectCustom(lan.custom.url!, undefined, fakeFetch({ "http://gpu-box/v1/models": { data: [] } }))).toMatchObject({ installed: true });
  });

  it("reports a provider switched off, without a key, or without Claude Code as not installed", async () => {
    const seen: Array<{ url: string }> = [];
    const fetchFn = fakeFetch({ [`${LMSTUDIO}/api/v0/models`]: { data: [{ id: "m", type: "llm" }] } }, seen);
    const providers = resolveProviders({ ollama: { disabled: true } }, {});
    const found = await detectProviders(providers, fetchFn, true);
    expect(found.map((a) => [a.id, a.installed])).toEqual([["ollama", false], ["lmstudio", true], ["openrouter", false], ["custom", false]]);
    expect(seen.map((s) => s.url)).toEqual([`${LMSTUDIO}/api/v0/models`]);
    expect(await detectProviders(providers, fetchFn, false)).toEqual([
      { id: "ollama", installed: false }, { id: "lmstudio", installed: false }, { id: "openrouter", installed: false }, { id: "custom", installed: false },
    ]);
    // A custom endpoint with an address is asked; switched off, it isn't.
    const gateway = fakeFetch({ [`${CUSTOM}/v1/models`]: { data: [{ id: "m" }] } }, seen);
    const custom = (disabled: boolean) => resolveProviders({ ollama: { disabled: true }, lmstudio: { disabled: true }, custom: { url: CUSTOM, disabled } }, {});
    expect((await detectProviders(custom(false), gateway, true))[3]).toMatchObject({ id: "custom", installed: true, models: ["m"] });
    expect((await detectProviders(custom(true), gateway, true))[3]).toEqual({ id: "custom", installed: false });
  });

  it("adds the providers after the CLI harnesses, without the CLI model probe", async () => {
    const exec: ExecFn = async (file, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "2.1.0", stderr: "" };
      if (file === "claude") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }), stderr: "" };
      return { code: 1, stdout: "Not logged in", stderr: "" };
    };
    const asked: string[] = [];
    const fetchFn = fakeFetch({
      [`${OLLAMA}/api/tags`]: { models: [{ name: "qwen3:8b" }] },
      [`${OLLAMA}/api/version`]: { version: "0.12.3" },
      [show("qwen3:8b")]: { capabilities: ["tools"] },
    });
    const agents = await detect({
      exec, find: async (name) => (name === "claude" ? "claude" : null), home: "/nonexistent-home", env: {}, fetch: fetchFn,
      catalog: async (agent) => { asked.push(agent); return undefined; }, models: { ollama: "qwen3:8b" },
    });
    expect(agents.map((a) => [a.id, a.installed])).toEqual([
      ["claude", true], ["codex", false], ["gemini", false], ["opencode", false], ["ollama", true], ["lmstudio", false], ["openrouter", false], ["custom", false],
    ]);
    expect(asked).toEqual(["claude"]);
    expect(agents[4]).toMatchObject({ model: "qwen3:8b", models: ["qwen3:8b"] });
    expect(formatAvailability(agents).split("\n").slice(4)).toEqual([
      "ollama  0.12.3  running  model qwen3:8b  (models: qwen3:8b)",
      "lmstudio not available",
      "openrouter not available",
      "custom  not available",
    ]);
  });
});

describe("claiming provider tasks", () => {
  it("claims an extra provider only when it is up and takes its key", () => {
    const claimable = claimableAgents([
      { id: "claude", installed: true, loggedIn: true },
      { id: "codex", installed: true },
      { id: "gemini", installed: true, loggedIn: false },
      { id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b"] },
      { id: "lmstudio", installed: true, loggedIn: true, models: [] },
      { id: "openrouter", installed: true, loggedIn: false, models: ["openai/gpt-5"] },
      { id: "custom", installed: true, loggedIn: true, models: ["claude-sonnet-4-5"] },
    ]);
    expect(claimable.map((a) => a.id)).toEqual(["claude", "codex", "ollama", "custom"]);
    expect(claimableAgents([{ id: "custom", installed: true, loggedIn: false, models: [] }])).toEqual([]);
  });

  it("runs one task at a time on a model on this computer, and the host's limit elsewhere", () => {
    expect(parallelLimits("ollama", 4)).toEqual({ tasks: 1, checks: 1 });
    expect(parallelLimits("lmstudio", 8)).toEqual({ tasks: 1, checks: 1 });
    expect(parallelLimits("openrouter", 4)).toEqual({ tasks: 4, checks: 8 });
    // A gateway in front of hosted models takes the host's limit, not a GPU's.
    expect(parallelLimits("custom", 4)).toEqual({ tasks: 4, checks: 8 });
    expect(parallelLimits("claude", 4)).toEqual({ tasks: 4, checks: 8 });
  });
});

describe("running through a provider", () => {
  const providers = resolveProviders({ openrouter: { apiKey: "sk-or-1" } }, {});
  const base = {
    PATH: "/bin", HOME: "/h",
    ANTHROPIC_API_KEY: "sk-ant", anthropic_auth_token: "tok", CLAUDE_CODE_OAUTH_TOKEN: "oauth", Claude_Code_Use_Bedrock: "1",
    CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_BEDROCK_BASE_URL: "b", ANTHROPIC_VERTEX_BASE_URL: "v", ANTHROPIC_MODEL: "opus",
  };

  it("points Claude Code at the provider with the chosen model for every tier and no Anthropic sign-in", () => {
    const built = providerRunEnv("openrouter", "anthropic/claude-sonnet-4", base, providers);
    expect("env" in built && built.env).toEqual({
      PATH: "/bin", HOME: "/h",
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      ANTHROPIC_AUTH_TOKEN: "sk-or-1",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_SMALL_FAST_MODEL: "anthropic/claude-sonnet-4",
      CLAUDE_CODE_SUBAGENT_MODEL: "anthropic/claude-sonnet-4",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
      ANTHROPIC_CUSTOM_HEADERS: "HTTP-Referer: https://github.com/Forward-Future/scarlet\nX-Title: Scarlet",
    });
    // The token stays off the command line. Only Scarlet's public headers override the user's settings.
    expect("settingsEnv" in built && built.settingsEnv).toEqual({
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "anthropic/claude-sonnet-4",
      ANTHROPIC_SMALL_FAST_MODEL: "anthropic/claude-sonnet-4",
      CLAUDE_CODE_SUBAGENT_MODEL: "anthropic/claude-sonnet-4",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
      ANTHROPIC_CUSTOM_HEADERS: "HTTP-Referer: https://github.com/Forward-Future/scarlet\nX-Title: Scarlet",
    });
    const local = providerRunEnv("ollama", "qwen3:8b", base, providers);
    expect("env" in local && local.env).toMatchObject({ ANTHROPIC_BASE_URL: OLLAMA, ANTHROPIC_AUTH_TOKEN: "ollama", ANTHROPIC_API_KEY: "" });
    expect("env" in local && local.env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
    expect("settingsEnv" in local && local.settingsEnv.ANTHROPIC_CUSTOM_HEADERS).toBe("");
    const studio = providerRunEnv("lmstudio", "qwen/qwen3-8b", base, providers);
    expect("env" in studio && studio.env).toMatchObject({ ANTHROPIC_BASE_URL: LMSTUDIO, ANTHROPIC_AUTH_TOKEN: "lmstudio" });
    expect("env" in studio && studio.env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
    // A custom endpoint: its key as the token, or a placeholder when it needs none. The key never sits in the
    // environment under its own name, nor in the settings that go on the command line.
    const gateway = resolveProviders({ custom: { url: CUSTOM, apiKey: "sk-gw-1" } }, {});
    const custom = providerRunEnv("custom", "claude-sonnet-4-5", { ...base, SCARLET_CUSTOM_API_KEY: "sk-gw-1" }, gateway);
    if (!("env" in custom)) throw new Error(custom.error);
    expect(custom.env).toMatchObject({ ANTHROPIC_BASE_URL: CUSTOM, ANTHROPIC_AUTH_TOKEN: "sk-gw-1", ANTHROPIC_API_KEY: "", ANTHROPIC_MODEL: "claude-sonnet-4-5" });
    expect(custom.env).not.toHaveProperty("SCARLET_CUSTOM_API_KEY");
    expect(JSON.stringify(custom.settingsEnv)).not.toContain("sk-gw-1");
    const keyless = providerRunEnv("custom", "qwen3-coder", base, resolveProviders({ custom: { url: CUSTOM } }, {}));
    expect("env" in keyless && keyless.env).toMatchObject({ ANTHROPIC_BASE_URL: CUSTOM, ANTHROPIC_AUTH_TOKEN: "custom" });
  });

  it.each(["ollama", "lmstudio", "custom", "openrouter"] as const)("isolates %s from the original provider's headers", (agent) => {
    const inherited = {
      ...base,
      ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer dummy\r\nX-Workspace: private:123\nX-Title: Other",
      Anthropic_Custom_Headers: "X-Proxy-Key: dummy",
    };
    const built = providerRunEnv(agent, "m", inherited, { ...providers, custom: { url: CUSTOM, disabled: false } });
    if (!("env" in built)) throw new Error(built.error);
    const expected = agent === "openrouter" ? "HTTP-Referer: https://github.com/Forward-Future/scarlet\nX-Title: Scarlet" : undefined;
    expect(built.env).not.toHaveProperty("Anthropic_Custom_Headers");
    expect(built.env.ANTHROPIC_CUSTOM_HEADERS).toBe(expected);
    expect(built.settingsEnv.ANTHROPIC_CUSTOM_HEADERS).toBe(expected ?? "");
    expect(JSON.stringify(built)).not.toContain("dummy");
  });

  it("says what is missing: a model, or OpenRouter's key", () => {
    expect(providerRunEnv("ollama", undefined, {}, providers)).toEqual({ error: "Choose a model for Ollama first." });
    expect(providerRunEnv("lmstudio", undefined, {}, providers)).toEqual({ error: "Choose a model for LM Studio first." });
    expect(providerRunEnv("openrouter", "m", {}, resolveProviders(undefined, {}))).toEqual({ error: "Add an OpenRouter key to use OpenRouter." });
    expect(providerRunEnv("custom", "m", {}, resolveProviders(undefined, {}))).toEqual({ error: "Add the custom endpoint's address to use it." });
    expect(providerRunEnv("custom", undefined, {}, resolveProviders({ custom: { url: CUSTOM } }, {}))).toEqual({ error: "Choose a model for Custom endpoint first." });
  });

  it("dispatches each provider to its own runner", async () => {
    expect(Object.keys(RUNNERS)).toEqual(["claude", "codex", "gemini", "opencode", "ollama", "lmstudio", "openrouter", "custom"]);
    const opts: RunAgentOptions = { agent: "openrouter", model: "anthropic/claude-sonnet-4", systemPrompt: "SYS", instruction: "x", cwd: tmpdir(), mcp: { command: "node", args: [], env: {} }, onEvent: () => {}, env: {} };
    expect(await runAgent(opts)).toEqual({ ok: false, summary: "", error: "Add an OpenRouter key to use OpenRouter." });
    expect(await runnerFor("ollama")({ ...opts, agent: "ollama", model: undefined })).toEqual({ ok: false, summary: "", error: "Choose a model for Ollama first." });
  });

  it.skipIf(process.platform === "win32")("checks the key destination before launching the custom model runner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-custom-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const bin = join(dir, "claude");
    const received = join(dir, "received");
    await writeFile(bin, `#!/bin/sh
printf '%s %s' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" > "${received}"
cat > /dev/null
echo '{"type":"result","subtype":"success","result":"Done."}'
`, { mode: 0o755 });
    const opts: RunAgentOptions = {
      agent: "custom", model: "m", systemPrompt: "SYS", instruction: "x", cwd: dir, bin,
      mcp: { command: "node", args: [], env: {} }, onEvent: () => {}, env: { PATH: process.env.PATH },
    };
    const send = (url: string, apiKey?: string) => runAgent({
      ...opts, providers: { custom: { url, apiKey } }, env: { ...opts.env, SCARLET_CUSTOM_API_KEY: "unbound" },
    });
    expect(await send("http://gateway.example", "test")).toMatchObject({ ok: false, error: expect.stringContaining("https://") });
    await expect(readFile(received)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await send("https://gateway.example")).toMatchObject({ ok: true });
    expect(await readFile(received, "utf8")).toBe("https://gateway.example custom");
    expect(await send(CUSTOM, "paired")).toMatchObject({ ok: true });
    expect(await readFile(received, "utf8")).toBe(`${CUSTOM} paired`);
  });

  it.skipIf(process.platform === "win32")("runs Claude Code with the provider's environment and without Claude's effort or fast mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-provider-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const bin = join(dir, "claude");
    await writeFile(bin, `#!/bin/sh\nenv > "${dir}/env"\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > /dev/null\necho '{"type":"result","subtype":"success","result":"Done."}'\n`);
    await chmod(bin, 0o755);
    const opts: RunAgentOptions = {
      agent: "ollama", model: "qwen3:8b", effort: "high", fast: true, serviceTier: "fast", systemPrompt: "SYS", instruction: "x", cwd: dir, bin,
      mcp: { command: "node", args: [], env: {} }, onEvent: () => {}, env: { ...base, PATH: process.env.PATH, ANTHROPIC_CUSTOM_HEADERS: "X-Proxy-Key: dummy" }, providers: { ollama: { url: "http://box:11434" } },
    };
    const result = await runAgent(opts);
    expect(result).toMatchObject({ ok: true, summary: "Done." });
    const env = Object.fromEntries((await readFile(join(dir, "env"), "utf8")).trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: "http://box:11434", ANTHROPIC_AUTH_TOKEN: "ollama", ANTHROPIC_API_KEY: "", ANTHROPIC_MODEL: "qwen3:8b", CLAUDE_CODE_SUBAGENT_MODEL: "qwen3:8b" });
    for (const gone of ["CLAUDE_CODE_OAUTH_TOKEN", "Claude_Code_Use_Bedrock", "CLAUDE_CODE_USE_VERTEX", "anthropic_auth_token"]) expect(env).not.toHaveProperty(gone);
    const args = (await readFile(join(dir, "args"), "utf8")).split("\n");
    expect(args).not.toContain("--bare");
    expect(args).not.toContain("--effort");
    expect(args).toContain("--model");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { env?: Record<string, string>; fastMode?: boolean };
    expect(settings.fastMode).toBeUndefined();
    expect(settings.env).toMatchObject({ ANTHROPIC_BASE_URL: "http://box:11434", ANTHROPIC_API_KEY: "", ANTHROPIC_MODEL: "qwen3:8b", CLAUDE_CODE_ATTRIBUTION_HEADER: "0" });
    expect(settings.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS");
    expect(settings.env?.ANTHROPIC_CUSTOM_HEADERS).toBe("");
    expect(await runAgent({ ...opts, agent: "claude" })).toMatchObject({ ok: true });
    expect(await readFile(join(dir, "env"), "utf8")).toContain("ANTHROPIC_CUSTOM_HEADERS=X-Proxy-Key: dummy");
  });

  it("keeps OpenRouter's key off the command line, and plain Claude runs without a settings env", () => {
    const built = providerRunEnv("openrouter", "anthropic/claude-sonnet-4", base, providers);
    if (!("settingsEnv" in built)) throw new Error(built.error);
    const opts = { systemPrompt: "SYS", instruction: "x", mcp: { command: "node", args: [], env: {} } };
    const routed = buildClaudeCommand({ ...opts, settingsEnv: built.settingsEnv }, "claude", "/tmp/ctl");
    expect(routed.args.join(" ")).not.toContain("sk-or-1");
    expect(JSON.parse(routed.args[routed.args.indexOf("--settings") + 1]!).env).toEqual(built.settingsEnv);
    const plain = buildClaudeCommand(opts, "claude", "/tmp/ctl");
    expect(JSON.parse(plain.args[plain.args.indexOf("--settings") + 1]!)).not.toHaveProperty("env");
  });
});
