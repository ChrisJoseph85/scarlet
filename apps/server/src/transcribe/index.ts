import { ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING, type LocalTranscriptionModel, type ServerSettings } from "@scarlet/shared";
import type { Transcript, TranscriptAudioEvent, TranscriptSegment } from "@scarlet/timeline";
import type { HeardAudio } from "@scarlet/render";
import { join, win32 } from "node:path";
import type { Ctx } from "../context.js";
import { conflict } from "../errors.js";
import { FfmpegError } from "../render/ffmpeg.js";
import { dictationSpeed } from "./dictationSpeed.js";
import { bundledWhisperModel, portableWhisperCli } from "./localModel.js";
import { elevenLabsConnectionSignal, elevenLabsCredential, elevenLabsWorkspaceRevision, selectedElevenLabsModel } from "./elevenlabsSetup.js";
import { ElevenLabsProvider } from "./elevenlabs.js";
import { OpenAIProvider } from "./openai.js";
import { hasCrisperWhisper, localRuntimeIssue, resolveLocalRuntime, type LocalRuntime } from "./localRuntime.js";
import { bundledWhisperOnGpu, WhisperCppProvider } from "./whispercpp.js";

export interface TranscribeInput {
  signal?: AbortSignal;
  /** Recheck durable authorization immediately before sending an audio chunk. */
  beforeUpload?: () => void;
  /** Any media file ffmpeg can read. */
  path: string;
  /** The track of `path` to hear, or every track mixed. Absent, its first audio stream. */
  audio?: HeardAudio;
  /** Caller-owned, pre-extracted mono WAV of at most one minute for dialogue analysis. */
  dialogueWindow?: { prompt?: string };
  duration?: number;
  language?: string;
  /** Words the editor said to Scarlet and waits on: a few seconds, read for what they say, not when. */
  dictation?: boolean;
  /** Scratch directory for wav chunks. */
  tmpDir: string;
  /** Optional caller-owned destination for the full 16 kHz mono decode produced by local Whisper. */
  keepWavAt?: string;
  /** How much of the recording the provider has transcribed so far, 0..1. */
  onProgress?: (fraction: number) => void;
  /** Durable prefix of a full recording. Save only the new segments, on the recording's clock,
   * and advance past completed audio even when a chunk contained no words. */
  checkpoint?: { through: number; result: TranscribeResult; save(through: number, chunk: TranscribeResult, fraction?: number): void };
}

export interface TranscribeResult {
  language?: string;
  /**
   * How long a short recording read in one go took, for the log: decoding it, then recognizing its words, and which
   * build of the bundled Whisper read it where there are two.
   */
  timing?: { decodeMs: number; recognizeMs: number; build?: "GPU" | "CPU" };
  /** Optional model display name reported by a custom adapter for this recording. */
  modelLabel?: string;
  audioEvents?: TranscriptAudioEvent[];
  speakerSource?: Transcript["speakerSource"];
  segments: TranscriptSegment[];
}

export interface TranscriptionProvider {
  readonly name: Exclude<ProviderName, "none">;
  readonly localModel?: LocalTranscriptionModel;
  readonly workspaceRevision?: string;
  /** Human-readable identity of the model or adapter selected for this run, without local directories. */
  readonly modelLabel?: string;
  /** Schedule recognition separately when the backend can share the machine with other audio work. */
  readonly separateWhisperLane?: boolean;
  /** Optional pre-warm hook so a local dictation helper starts loading while the editor speaks. */
  warm?(signal?: AbortSignal): Promise<void>;
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
}

export type ProviderName = ServerSettings["transcription"]["provider"];

/** The last local runtime written to the log: a choice is logged when it changes, not on every recording. */
let loggedLocalRuntime: string | undefined;

/** A saved preset identifies its model. A generic local or cloud provider alone does not. */
export function presetLabel(preset?: LocalTranscriptionModel): string | undefined {
  if (preset === "crisperwhisper") return "CrisperWhisper 2.0 large";
  if (preset === "whispercpp") return bundledWhisperModel.displayName;
}

/** Off also applies to explicit API requests, regardless of installed credentials. */
export function effectiveProviderName(provider: ProviderName, override?: string): ProviderName {
  return provider === "none" ? "none" : (override as ProviderName | undefined) ?? provider;
}

/** How well the large model keeps up with dictation on this computer's CPU, kept in the library folder. */
const dictationSpeedOf = (ctx: Ctx) => dictationSpeed(join(ctx.paths.root, "dictation-speed.json"), message => ctx.log(message));

/**
 * The dictation model's file once it is on this computer. Until then a dictation is read with the model the footage
 * is, as before, and the smaller one is fetched meanwhile for the next: nobody waits on a download to be heard. With
 * neither here yet, the dictation waits for the smaller one, a third of the size.
 */
async function dictationModelOnDisk(ctx: Ctx, signal: AbortSignal, background: AbortSignal): Promise<string | undefined> {
  const ready = async (model: Ctx["whisperModel"]) => (await model.status()).state === "ready";
  try {
    const largeReady = await ready(ctx.whisperModel);
    // The large model hears short numbers better: it reads dictations while it keeps up on this computer (dictationSpeed.ts).
    if (largeReady && !dictationSpeedOf(ctx).largeTooSlow) return;
    if (await ready(ctx.dictationModel) || !largeReady) return await ctx.dictationModel.get(signal);
  } catch (error) {
    signal.throwIfAborted();
    ctx.log(`[transcribe] dictation: the smaller model isn't here, so the larger one reads it: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  // Fetched for the next dictation, stopping if transcription settings change or Scarlet closes.
  ctx.dictationModel.get(background).catch(error => {
    if (!background.aborted) {
      ctx.log(`[transcribe] dictation: couldn't fetch the smaller model for next time: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export function elevenLabsTranscriptionIssue(ctx: Ctx): string | undefined {
  if (!elevenLabsCredential(ctx).key) return "Connect ElevenLabs in Settings to transcribe.";
  if (!selectedElevenLabsModel(ctx)) return "Choose an available ElevenLabs recording model in Settings.";
}

/** Null when transcription is not configured. */
export function getTranscriptionProvider(ctx: Ctx, override?: string, snapshot = ctx.repos.settings.transcriptionPolicy(), local?: LocalRuntime, quiet = false): TranscriptionProvider | null {
  const { settings: s, signal: policy } = snapshot;
  const name = effectiveProviderName(s.provider, override);
  let provider: TranscriptionProvider;
  let localModel: LocalTranscriptionModel | undefined;
  let modelLabel: string | undefined;
  let separateWhisperLane = false;
  let elevenLabs: { workspaceRevision: string; signal: AbortSignal; assertCurrent(): void } | undefined;
  switch (name) {
    case "openai":
      if (s.provider !== "openai" || !ctx.env.openaiKey) return null;
      if (s.openaiModel && !win32.isAbsolute(s.openaiModel)) modelLabel = s.openaiModel;
      provider = new OpenAIProvider({ apiKey: ctx.env.openaiKey, model: s.openaiModel, language: s.language, log: message => ctx.log(message) });
      break;
    case "elevenlabs": {
      const { key, source, workspaceRevision } = elevenLabsCredential(ctx);
      const model = selectedElevenLabsModel(ctx, s);
      if (s.provider !== "elevenlabs" || !key || !workspaceRevision || !model) return null;
      const connection = elevenLabsConnectionSignal(ctx);
      elevenLabs = { workspaceRevision, signal: connection, assertCurrent() {
        if (connection.aborted || elevenLabsWorkspaceRevision(ctx) !== workspaceRevision) {
          throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
        }
      } };
      modelLabel = model.label;
      provider = new ElevenLabsProvider({
        apiKey: key, browserSignIn: source === "browser", model: model.id, language: s.language,
        options: { ...s.elevenLabs, numbersFormat: model.numberFormat ? s.elevenLabs?.numbersFormat : undefined,
          secondaryLanguages: model.languageHints ? s.elevenLabs?.secondaryLanguages : undefined },
      });
      break;
    }
    case "whispercpp": {
      const runtime = local ?? resolveLocalRuntime(ctx, s);
      if (!runtime.binary) return null;
      localModel = runtime.active;
      modelLabel = presetLabel(localModel) ?? (runtime.model ? win32.basename(runtime.model)
        : runtime.adapterOwnsModel ? `Model not reported by ${win32.basename(runtime.binary)}` : bundledWhisperModel.displayName);
      separateWhisperLane = runtime.separateWhisperLane ?? false;
      const choice = `[transcribe] local transcription uses ${runtime.active ?? runtime.selected}${runtime.selected !== runtime.active ? ` (${runtime.selected} chosen)` : ""}`
        + `${runtime.bundled ? ", the bundled runtime" : ""}${runtime.gpuBinary ? ", GPU build first" : ""}${runtime.reason ? `: ${runtime.reason}` : ""}`;
      if (!quiet && choice !== loggedLocalRuntime) {
        loggedLocalRuntime = choice;
        ctx.log(choice);
      }
      const background = AbortSignal.any([policy, ctx.shutdown]);
      const model = runtime.model || (runtime.adapterOwnsModel ? undefined
        : (signal?: AbortSignal) => ctx.whisperModel.get(signal ?? background));
      // Scarlet's own weights, read on the CPU: the editor's words go to the smaller model (dictationWhisperModel).
      const quick = !runtime.model && !runtime.adapterOwnsModel && !runtime.script && !bundledWhisperOnGpu(process.platform, process.arch, runtime.binary);
      const readyModel = async (target: Ctx["whisperModel"]) =>
        (await target.status()).state === "ready" ? await target.get(background) : undefined;
      const warmModel = runtime.bundled && !runtime.script ? async (useGpu: boolean) => {
        if (runtime.model) return runtime.model;
        if (runtime.adapterOwnsModel) return undefined;
        try {
          if (quick && !useGpu && dictationSpeedOf(ctx).largeTooSlow) return (await readyModel(ctx.dictationModel)) ?? (await readyModel(ctx.whisperModel));
          return await readyModel(ctx.whisperModel);
        } catch {
          return undefined;
        }
      } : undefined;
      provider = new WhisperCppProvider({
        binary: runtime.binary, model, crisperScript: runtime.script,
        portableBinary: runtime.bundled ? portableWhisperCli(runtime.binary) : undefined,
        skipSilentRecordings: localModel === "whispercpp" || localModel === "crisperwhisper",
        dictationModel: quick ? signal => dictationModelOnDisk(ctx, signal ?? background, background) : undefined,
        onLargeDictation: quick ? ms => dictationSpeedOf(ctx).noteLarge(ms) : undefined,
        warmModel,
        beforeRun: runtime.script ? () => {
          // The audio lane or decoding may have taken minutes since this run captured its model identity.
          if (!hasCrisperWhisper(ctx.paths.root)) throw new Error("The CrisperWhisper installation changed while this recording waited. Retry transcription after setup finishes.");
        } : undefined,
        gpuBinary: runtime.gpuBinary, serve: runtime.bundled, language: s.language, log: message => ctx.log(message),
      });
      break;
    }
    default:
      return null;
  }
  // Capture the setting at selection time, including while a voice file is being staged.
  return {
    name: provider.name,
    workspaceRevision: elevenLabs?.workspaceRevision,
    localModel,
    modelLabel,
    separateWhisperLane,
    ...(provider.warm && {
      async warm(callerSignal?: AbortSignal) {
        const signals = [policy, ctx.shutdown];
        if (callerSignal && callerSignal !== ctx.shutdown) signals.push(callerSignal);
        const signal = AbortSignal.any(signals);
        if (signal.aborted) return;
        await provider.warm!(signal);
      },
    }),
    async transcribe(input) {
      const signals = [policy, ctx.shutdown];
      if (input.signal && input.signal !== ctx.shutdown) signals.push(input.signal);
      const callerPolicy = AbortSignal.any(signals);
      const signal = elevenLabs ? AbortSignal.any([callerPolicy, elevenLabs.signal]) : callerPolicy;
      const assertAuthorized = () => {
        callerPolicy.throwIfAborted();
        elevenLabs?.assertCurrent();
      };
      assertAuthorized();
      const { checkpoint } = input;
      try {
        const result = await provider.transcribe({
          ...input, signal,
          beforeUpload() {
            ctx.settings();
            assertAuthorized();
            input.beforeUpload?.();
            assertAuthorized();
          },
          ...(elevenLabs && checkpoint && { checkpoint: { ...checkpoint, save(...args) {
            ctx.settings();
            assertAuthorized();
            checkpoint.save(...args);
          } } }),
        });
        ctx.settings(); // A peer can revoke consent while the final response is arriving.
        assertAuthorized();
        return result;
      } catch (error) {
        assertAuthorized();
        // ffmpeg's or whisper-cli's own output, when one of them fails on the recording, means nothing to the editor,
        // who reads this error under the message box or on the recording. It goes to the log.
        if (error instanceof FfmpegError) {
          ctx.log(`[transcribe] ${provider.name} failed: ${error.message}`);
          throw new Error("Scarlet couldn’t transcribe this recording.", { cause: error });
        }
        throw error;
      }
    },
  };
}

/**
 * Provider for short editor voice dictation (`/speech`, `/speech/warm`, voice notes).
 * When CrisperWhisper is selected for footage and the bundled whisper-cli runtime is available,
 * prefer bundled whisper-cli for dictation: CrisperWhisper is slow to load, preserves filler words
 * on purpose, and serializes behind long footage transcription chunks.
 */
export function getDictationProvider(ctx: Ctx, snapshot = ctx.repos.settings.transcriptionPolicy()): TranscriptionProvider | null {
  const primary = getTranscriptionProvider(ctx, undefined, snapshot);
  if (!primary) return null;
  if (primary.name === "whispercpp" && primary.localModel === "crisperwhisper" && ctx.whisperCli) {
    const fastRuntime = resolveLocalRuntime(ctx, { ...snapshot.settings, localModel: "whispercpp" });
    if (fastRuntime.binary && !fastRuntime.script) {
      return getTranscriptionProvider(ctx, undefined, snapshot, fastRuntime, true) ?? primary;
    }
  }
  return primary;
}

/** Settings and automatic imports agree on which configured runtime can take work now. */
export async function availableTranscriptionProvider(ctx: Ctx, policy = ctx.repos.settings.transcriptionPolicy()) {
  const local = policy.settings.provider === "whispercpp" ? resolveLocalRuntime(ctx, policy.settings) : undefined;
  if (local && await localRuntimeIssue(local)) return null;
  return getTranscriptionProvider(ctx, undefined, policy, local);
}

/**
 * Local Whisper provider for reading the finished edit back at its joins (`editReadBack.ts`). Cloud services are never
 * called (every check would bill). When CrisperWhisper is active and the bundled whisper-cli weights are already on
 * disk, prefer the bundled runtime: it runs much faster in its own GPU lane and gives an independent second model
 * instead of repeating CrisperWhisper against its own scan words.
 */
export async function getReadBackProvider(ctx: Ctx): Promise<{ provider: TranscriptionProvider | null; reason?: string }> {
  const policy = ctx.repos.settings.transcriptionPolicy();
  const primary = getTranscriptionProvider(ctx, undefined, policy);
  if (!primary) return { provider: null, reason: "No transcription is set up to read the edit back." };
  if (primary.name !== "whispercpp")
    return { provider: null, reason: "The edit is read back only with local transcription; this project's is a cloud service." };
  if (primary.localModel === "crisperwhisper" && ctx.whisperCli) {
    try {
      if ((await ctx.whisperModel.status()).state === "ready") {
        const fastRuntime = resolveLocalRuntime(ctx, { ...policy.settings, localModel: "whispercpp" });
        if (fastRuntime.binary && !fastRuntime.script) {
          const fast = getTranscriptionProvider(ctx, undefined, policy, fastRuntime, true);
          if (fast) return { provider: fast };
        }
      }
    } catch { /* fall back to the active local provider */ }
  }
  return { provider: primary };
}

/** Downloads can sit in a queue or on another computer for days before the file arrives. */
function cloudConsent(revision: number, selected: TranscriptionProvider | null) {
  return selected && selected.name !== "whispercpp" ? JSON.stringify([revision, selected.name, selected.workspaceRevision]) : null;
}

export function queuedImportConsent(ctx: Ctx) {
  const policy = ctx.repos.settings.transcriptionPolicy();
  if (policy.settings.provider === "whispercpp" || policy.settings.provider === "none") return null;
  return cloudConsent(policy.revision, getTranscriptionProvider(ctx, undefined, policy));
}

/**
 * Snapshot before reading the import request, which may stream footage for several minutes.
 * Every configured provider, bundled Whisper included, transcribes at import: a dialogue pass reads
 * the transcript first, and starting it then left a long recording's pass waiting for many minutes.
 * Import transcripts rank behind the recording a pass is reading, so a pass waits at most for the step
 * already running.
 */
export async function importTranscriptionPolicy(ctx: Ctx, queuedConsent?: string | null) {
  const policy = ctx.repos.settings.transcriptionPolicy();
  const { revision, signal } = policy;
  const selected = await availableTranscriptionProvider(ctx, policy);
  const consent = cloudConsent(revision, selected);
  // undefined is a new import. A queued job with no captured consent (including a legacy job) cannot authorize an upload.
  if (consent && queuedConsent !== undefined && consent !== queuedConsent) return { provider: undefined, revision, signal };
  return { provider: selected?.name, revision, signal, ...(consent && { cloudConsent: consent }),
    ...(selected?.workspaceRevision && { workspaceRevision: selected.workspaceRevision }) };
}

// Whisper labels silence and sounds instead of words: "[BLANK_AUDIO]", "[ Silence ]", "(music)", "*coughs*".
const SOUND_LABEL = /\[[^\]]*\]|\(\s*(?:blank[ _]audio|silence|silent|no speech|inaudible|music|noise|static|background noise|breathing|coughs?|laughs?|sighs?|applause)\s*\)|\*[^*]*\*/gi;

/** What someone actually said in a short recording. Empty when the recording held no words. */
export function spokenText(segments: Pick<TranscriptSegment, "text">[]): string {
  return segments.map(s => s.text).join(" ").replace(SOUND_LABEL, " ").replace(/\s+/g, " ").trim();
}
