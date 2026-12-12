import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v3";
import { NarrationId, type NarrationOptions, type NarrationPage, type NarrationRequest } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, forbidden, HttpError } from "../errors.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { isCompleteUncompressedWav } from "../util.js";
import { readCredentials, removePrivateFiles, writeCredentials } from "./credentialFiles.js";
import { assertDiskSpace, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { safeFileName } from "./fileName.js";
import { ingestMedia, writeHashedFile } from "./ingest.js";

export const NarrationPreferences = z.object({
  revision: z.string().uuid(), voiceId: NarrationId.optional(), modelId: NarrationId.optional(), allowExternal: z.boolean(),
}).strict();
export const NarrationKey = z.string().trim().regex(/^[!-~]{8,512}$/);
const Account = NarrationPreferences.extend({ apiKey: NarrationKey });
type Account = z.infer<typeof Account>;
const authPath = (ctx: Ctx) => join(ctx.paths.root, "narration-auth.json");
const keyPath = (ctx: Ctx) => join(ctx.paths.root, "narration-auth.key");
const storageError = () => new HttpError(500, "narration_storage", "Couldn’t save your ElevenLabs connection on this computer.");
const changed = () => conflict("narration_changed", "Your ElevenLabs connection changed. Check Settings → Connectors before trying again.");

function read(ctx: Ctx) {
  try {
    // Keep accepting the same keys as the original narration reader, which used Node's hex decoder directly.
    const account = readCredentials(authPath(ctx), keyPath(ctx), "node-hex");
    if (account !== undefined) return Account.parse(account);
  } catch { /* An unreadable or damaged credential never grants access. */ }
}

function save(ctx: Ctx, account: Account) {
  try { writeCredentials(authPath(ctx), keyPath(ctx), account); }
  catch { throw storageError(); }
  return publicStatus(account);
}

function publicStatus(account?: Account) {
  if (!account) return { connected: false };
  const { voiceId, modelId, allowExternal, revision } = account;
  return { connected: true, voiceId, modelId, allowExternal, revision };
}

export const narrationStatus = (ctx: Ctx) => publicStatus(read(ctx));

export function narrationAccount(ctx: Ctx, external = false) {
  const account = read(ctx);
  if (!account) throw forbidden("Connect ElevenLabs narration in Settings → Connectors on the project computer. Keep API keys out of chat.");
  if (external && !account.allowExternal) throw forbidden("Allow external tools to use ElevenLabs narration in Settings → Connectors first.");
  return account;
}

export async function connectNarration(ctx: Ctx, apiKey: string, signal: AbortSignal) {
  if (read(ctx)) throw changed();
  // Test read access only. Neither connecting nor browsing consumes a narration take.
  const account = { apiKey, allowExternal: false, revision: randomUUID() };
  const [voices, models] = await Promise.all([
    narrationPage(account, { list: "voices" }, signal), narrationPage(account, { list: "models" }, signal),
  ]);
  signal.throwIfAborted();
  if (read(ctx)) throw changed();
  return { status: save(ctx, account), voices, models };
}

export function changeNarration(ctx: Ctx, revision: string, preferences?: z.infer<typeof NarrationPreferences>) {
  const account = narrationAccount(ctx);
  if (account.revision !== revision) throw changed();
  if (preferences) return save(ctx, { apiKey: account.apiKey, ...preferences, revision: randomUUID() });
  try { removePrivateFiles(authPath(ctx), keyPath(ctx)); }
  catch { throw storageError(); }
  return publicStatus();
}

const invalid = () => new HttpError(502, "narration_invalid", "ElevenLabs returned an unreadable response. Check your account before retrying.");
const unavailable = () => new HttpError(502, "narration_unavailable", "Couldn’t reach ElevenLabs. Check your connection and usage before retrying.");

// Never forward a provider response or fetch error. Both can contain account details or the script.
async function request(account: Account, path: string, signal: AbortSignal, body?: object) {
  const res = await fetch("https://api.elevenlabs.io/" + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 180000 : 20000)]),
    headers: { "xi-api-key": account.apiKey, ...(body && { "content-type": "application/json" }) },
    ...(body && { body: JSON.stringify(body) }),
  }).catch(() => { throw unavailable(); });
  if (res.ok) return res;
  await res.body?.cancel().catch(() => {});
  const message = res.status === 401 || res.status === 403 ? "Check your ElevenLabs key, permissions, credits and access to 48 kHz WAV."
    : res.status === 429 ? "ElevenLabs is busy or out of credits. Check your usage before trying again."
    : res.status >= 500 ? "ElevenLabs is unavailable. Check your usage before trying again."
    : "ElevenLabs refused the request. Check your voice, speech model, script and pronunciation dictionaries.";
  throw new HttpError(502, "narration_refused", message);
}

async function metadata<S extends z.ZodTypeAny>(account: Account, path: string, signal: AbortSignal, schema: S): Promise<z.output<S>> {
  const response = await request(account, path, signal);
  try {
    const result = schema.parse(await response.json());
    if (JSON.stringify(result).includes(account.apiKey)) throw invalid();
    return result;
  } catch { throw invalid(); }
}

const name = z.string().min(1).max(1024);
const cursor = z.string().min(1).max(2048).nullish();
const voicePage = z.object({
  voices: z.array(z.object({ voice_id: NarrationId, name: name.nullish() })), has_more: z.boolean(), next_page_token: cursor,
});
const modelList = z.array(z.object({ model_id: NarrationId, name: name.nullish(), can_do_text_to_speech: z.boolean().optional() }));
const dictionaryPage = z.object({
  pronunciation_dictionaries: z.array(z.object({ id: NarrationId, name, latest_version_id: NarrationId })),
  has_more: z.boolean(), next_cursor: cursor,
});

export async function narrationPage(account: Account, query: NarrationOptions, signal: AbortSignal): Promise<NarrationPage> {
  const params = new URLSearchParams({ page_size: "100" });
  if (query.list === "models") {
    const models = await metadata(account, "v1/models", signal, modelList);
    return { items: models.filter(m => m.can_do_text_to_speech).map(m => ({ id: m.model_id, name: m.name ?? m.model_id })) };
  }
  if (query.list === "voices") {
    params.set("include_total_count", "false");
    if (query.cursor) params.set("next_page_token", query.cursor);
    const page = await metadata(account, `v2/voices?${params}`, signal, voicePage);
    if (page.has_more && !page.next_page_token) throw invalid();
    return { items: page.voices.map(v => ({ id: v.voice_id, name: v.name ?? v.voice_id })), ...(page.has_more && { nextCursor: page.next_page_token! }) };
  }
  params.set("include_archived", "false");
  if (query.cursor) params.set("cursor", query.cursor);
  const page = await metadata(account, `v1/pronunciation-dictionaries?${params}`, signal, dictionaryPage);
  if (page.has_more && !page.next_cursor) throw invalid();
  return {
    items: page.pronunciation_dictionaries.map(d => ({ id: d.id, name: d.name, latestVersion: d.latest_version_id })),
    ...(page.has_more && { nextCursor: page.next_cursor! }),
  };
}

const maxTake = 384 * 1024 * 1024;
async function* audioChunks(res: Response) {
  if (!res.body || Number(res.headers.get("content-length")) > maxTake) {
    await res.body?.cancel().catch(() => {});
    throw invalid();
  }
  let size = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxTake) throw invalid();
      yield value;
    }
    if (res.headers.has("content-length") && Number(res.headers.get("content-length")) !== size) throw invalid();
  } finally { await reader.cancel().catch(() => {}); }
}

export async function generateNarration(ctx: Ctx, account: Account, projectId: string, body: NarrationRequest,
  signal: AbortSignal, check: () => void, taskId?: string) {
  const voiceId = body.voiceId ?? account.voiceId, modelId = body.modelId ?? account.modelId;
  if (!voiceId || !modelId) throw badRequest("narration_selection", "Choose a voice and speech model in Settings → Connectors or provide voiceId and modelId from narration_options.");
  const transcription = await importTranscriptionPolicy(ctx);
  await assertDiskSpace(ctx.paths.tmp, maxTake, "save narration", ctx.options.env);
  const dictionaries = await Promise.all((body.pronunciationDictionaries ?? []).map(async ({ id, version }) => {
    if (version !== "latest") return { id, version };
    const result = await metadata(account, `v1/pronunciation-dictionaries/${id}`, signal, z.object({ id: z.literal(id), latest_version_id: NarrationId }));
    return { id, version: result.latest_version_id };
  }));
  const settings = body.voiceSettings;
  const staged = join(ctx.paths.tmp, `narration-${randomUUID()}.wav`);
  check();
  const res = await request(account, `v1/text-to-speech/${voiceId}?output_format=wav_48000`, signal, {
    text: body.text, model_id: modelId,
    ...(settings && { voice_settings: {
      stability: settings.stability, similarity_boost: settings.similarityBoost, style: settings.style,
      use_speaker_boost: settings.speakerBoost, speed: settings.speed,
    } }),
    ...(dictionaries.length && { pronunciation_dictionary_locators: dictionaries.map(d => ({ pronunciation_dictionary_id: d.id, version_id: d.version })) }),
  });
  try {
    const hash = await writeHashedFile(staged, audioChunks(res), signal);
    const handle = await open(staged, "r");
    try {
      if (!await isCompleteUncompressedWav(handle, 48000)) throw invalid();
    } finally { await handle.close(); }
    check();
    const title = safeFileName(body.name ?? "").replace(/\.wav$/i, "").trim() || "Narration";
    const media = await ingestMedia(ctx, { id: projectId }, { type: "upload", path: staged, hash }, {
      name: title + ".wav", versionedTake: true, transcription, checkAttempt: check,
      by: { by: "agent", name: "ElevenLabs", model: modelId, taskId, createdAt: now() },
    });
    return {
      mediaId: media.id, name: media.name, duration: media.duration, sampleRate: 48000, voiceId, modelId,
      pronunciationDictionaries: dictionaries, transcription: media.transcriptionOnImport ? "queued" : "unavailable",
    };
  } catch (err) {
    if (isOutOfDiskError(err)) throw outOfDiskError("save narration");
    if (err instanceof HttpError && err.code !== "probe_failed") throw err;
    throw new HttpError(502, "narration_import", "Couldn’t save this narration. Check your ElevenLabs usage before generating another take.");
  } finally { await rm(staged, { force: true }).catch(() => {}); }
}
