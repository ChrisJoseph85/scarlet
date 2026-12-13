import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { ELEVENLABS_SIGN_IN_REQUIRED, type ElevenLabsTranscriptionSetup } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { api, errorMessage } from "../../lib/client";
import { PageCovered } from "../../lib/pageVisibility";
import { readSettings, saveSettings } from "../../lib/settingsSaves";
import { failureReason } from "../../lib/threads";
import { isRunningTranscriptionTask, transcriptionHold, transcriptionPaused, transcriptionProgressLabel, transcriptionTasks } from "../../lib/transcriptionProgress";
import { isPreparingMedia } from "../../lib/upload";
import { absTime } from "../../lib/format";
import { useFloatingPosition } from "../../lib/uiHooks";
import { useProjectStore } from "../../stores/project";
import { ConfirmDialog, Icon } from "../ui/primitives";
import { MediaStatusLine } from "./MediaStatusLine";

const unknownNotice = "Audio may be sent to a cloud service, depending on your transcription settings.";
type CloudService = "OpenAI" | "ElevenLabs";

/** What fixes transcription that can't run: a setting Scarlet can change at once, or the Settings page that holds the choice. */
type TranscriptionFix = { label: string; to: string } | { label: string; turnOnLocal: true };
type ElevenLabsRecovery = {
  setup: ElevenLabsTranscriptionSetup;
  signingIn: boolean;
  error: string;
  signInAgain: () => Promise<void>;
};

export function useImportTranscription() {
  // `local`: the notice only says transcription runs on this computer, which Media leaves out.
  // No notice until the settings answer: the cloud notice would flash each time Media opens, also where audio stays here.
  const [policy, setPolicy] = useState<{ available?: boolean | null; notice: string; local?: boolean; cloud?: CloudService; fix?: TranscriptionFix;
    elevenLabs?: ElevenLabsTranscriptionSetup }>({ notice: "" });
  const covered = useContext(PageCovered);
  const [revision, setRevision] = useState(0);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState("");
  useEffect(() => {
    if (covered) return;
    let live = true;
    void readSettings(api).then(({ settings, transcriptionAvailable, transcriptionIssue, elevenLabsTranscription }) => {
      if (!live) return;
      const tr = settings.transcription;
      const provider = tr.provider;
      const cloud = provider === "openai" ? "OpenAI" : provider === "elevenlabs" ? "ElevenLabs" : undefined;
      const unavailable = provider === "none" || transcriptionAvailable === false;
      const notice = unavailable ? `${transcriptionIssue ?? "Transcription is unavailable."} Audio will be imported without a transcript.`
        : cloud ? `Audio from imported files is sent to ${cloud} for transcription.`
        : "Scarlet transcribes imported audio on this computer.";
      // When a cloud service needs setup, local transcription is one click away.
      const fix: TranscriptionFix | undefined = !unavailable ? undefined
        : cloud ? { label: "Use local transcription", turnOnLocal: true }
        : { label: "Set up transcription", to: tr.localModel === "custom" ? "/settings#advanced" : "/settings#media" };
      setPolicy({ notice, fix, cloud, elevenLabs: provider === "elevenlabs" ? elevenLabsTranscription : undefined,
        local: provider === "whispercpp" && transcriptionAvailable !== false,
        available: transcriptionAvailable ?? (provider === "none" ? false : null) });
    }).catch(() => { if (live) setPolicy({ available: null, notice: unknownNotice }); });
    return () => { live = false; };
  }, [covered, revision]);
  const turnOnLocal = async () => {
    setFixing(true);
    setFixError("");
    try {
      await saveSettings(settings => ({ transcription: { ...settings.transcription, provider: "whispercpp" } }), api);
      setRevision(r => r + 1);
    } catch (e) {
      setFixError(errorMessage(e));
    } finally {
      setFixing(false);
    }
  };
  const signInAgain = async () => {
    setSigningIn(true);
    setSignInError("");
    try {
      const setup = await api.connectElevenLabs();
      setPolicy(current => ({ ...current, elevenLabs: setup }));
    } catch (error) {
      setSignInError(errorMessage(error));
    } finally {
      setSigningIn(false);
    }
  };
  const elevenLabsRecovery = policy.elevenLabs && { setup: policy.elevenLabs, signingIn, error: signInError, signInAgain };
  return { ...policy, fixing, fixError, turnOnLocal, elevenLabsRecovery };
}

/** The import notice, with the one action that lets imports be transcribed when they can't be. */
export function ImportTranscriptionNotice({ policy }: { policy: ReturnType<typeof useImportTranscription> }) {
  const { notice, fix, fixing, fixError, turnOnLocal } = policy;
  if (!notice) return null;
  return <p className="import-transcription-notice mb-3 text-muted text-[12px]">
    {notice}
    {fix && <>{" "}{"to" in fix
      ? <Link to={fix.to} className="simple-link">{fix.label}</Link>
      : <button type="button" className="simple-link" disabled={fixing} onClick={() => void turnOnLocal()}>{fix.label}</button>}</>}
    {fixError && <span role="alert" className="block text-bad">{fixError}</span>}
  </p>;
}

function useTranscriptionRun(asset: MediaAsset) {
  const current = useProjectStore((s) => s.current);
  const tasks = current ? transcriptionTasks(current.tasks, current.media, asset) : [];
  const running = tasks.findLast(isRunningTranscriptionTask);
  const latest = tasks.reduce<(typeof tasks)[number] | undefined>((a, b) => !a || (b.createdAt ?? "") > (a.createdAt ?? "") ? b : a, undefined);
  const mediaPaused = !!current?.project?.mediaPaused;
  return { running, latest, mediaPaused, paused: transcriptionPaused(latest, mediaPaused) };
}

function RetranscribeIcon({ asset, onClick, blockedReason }: { asset: MediaAsset; onClick?: () => void; blockedReason?: string }) {
  const tipId = useId();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const show = hovered || focused;
  const when = absTime(asset.lastTranscription?.completedAt);
  useFloatingPosition(show, anchorRef, tipRef, { clampTop: true });
  return <span className="media-retranscribe" onPointerEnter={e => { if (e.pointerType !== "touch") setHovered(true); }} onPointerLeave={() => setHovered(false)}>
    <button ref={anchorRef} type="button" className="edit-card-icon" aria-label="Re-transcribe" aria-describedby={show ? tipId : undefined}
      aria-disabled={blockedReason ? true : undefined} onClick={blockedReason ? undefined : onClick}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={e => {
        if (e.key === "Escape" && show) {
          e.stopPropagation();
          setHovered(false);
          setFocused(false);
        }
      }}><Icon name="refresh" size={13} /></button>
    {show && <span ref={tipRef} className="media-transcription-tip" role="tooltip" id={tipId}>
      <strong>Re-transcribe</strong>
      <span>{when ? <>Last transcribed <time dateTime={asset.lastTranscription?.completedAt}>{when}</time></> : "Transcription date not recorded"}</span>
      <span>{asset.lastTranscription?.model || "Model not recorded"}</span>
      {blockedReason && <span>{blockedReason}</span>}
    </span>}
  </span>;
}

function ReplaceTranscript({ asset, retry, cloud, start }: { asset: MediaAsset; retry: boolean; cloud?: CloudService; start: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  return <>
    {retry ? <button type="button" className="simple-link" onClick={() => setConfirming(true)}>Retry</button>
      : <RetranscribeIcon asset={asset} onClick={() => setConfirming(true)} />}
    {confirming && <ConfirmDialog open onClose={() => setConfirming(false)} title={`Re-transcribe “${asset.name}”?`} confirmLabel="Re-transcribe"
      body={`Scarlet will use your transcription settings and replace this file’s saved words and timings when the new transcript is ready.${cloud ? ` Its audio will be sent to ${cloud}.` : ""}`}
      onConfirm={start} />}
  </>;
}

/**
 * A transcription being asked for, by file: the press that starts it may be on the card's poster or under its name,
 * and both show the same thing until the engine has the job (the line says Transcribing…, a failure says why).
 */
type StartState = { starting: boolean; error: string };
const IDLE: StartState = { starting: false, error: "" };
const starts = new Map<string, StartState>();
const startListeners = new Set<() => void>();
function setStart(id: string, state: StartState) {
  if (state === IDLE) starts.delete(id);
  else starts.set(id, state);
  startListeners.forEach(listener => listener());
}
function subscribeStarts(listener: () => void) {
  startListeners.add(listener);
  return () => { startListeners.delete(listener); };
}
function useStart(id: string) {
  return useSyncExternalStore(subscribeStarts, () => starts.get(id) ?? IDLE);
}
async function startTranscription(id: string) {
  if (starts.get(id)?.starting) return;
  setStart(id, { starting: true, error: "" });
  try {
    await useProjectStore.getState().transcribe(id);
    setStart(id, IDLE);
  } catch (error) {
    setStart(id, { starting: false, error: errorMessage(error) });
  }
}

/** Why a saved transcript can't be replaced now, or nothing when it can: the card's ↻ shows it on hover, disabled. */
function replaceBlocked(available: boolean | null | undefined, mediaPaused: boolean) {
  if (mediaPaused) return "Resume media processing to re-transcribe this file.";
  if (available === undefined) return "Checking transcription settings…";
  return undefined;
}

/**
 * A Media row's transcript while it's being made or still to make, shown the way the row shows its cache: its state
 * in a few words with the one thing to do beside them, and a bar under them while it runs. A finished one says
 * Transcribed in gray, so the line that showed its progress doesn't just go. With `quietDone`, a finished healthy one
 * is tucked away and its ↻ is the card's (`RetranscribeCorner`), beside the Transcribed mark on the poster.
 */
export function TranscriptLine({ asset, available, cloud, elevenLabsRecovery, quietDone = false }: {
  asset: MediaAsset; available?: boolean | null; cloud?: CloudService; elevenLabsRecovery?: ElevenLabsRecovery; quietDone?: boolean;
}) {
  const cancelTask = useProjectStore((s) => s.cancelTask);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const { starting, error } = useStart(asset.id);
  const { running, latest, paused, mediaPaused } = useTranscriptionRun(asset);
  const { name, transcriptId } = asset;
  // The words are saved and linked partway through, while word alignment goes on: the job shows until it's done.
  if (running || starting) {
    const waiting = running?.progress?.stage === "queued";
    const progress = transcriptionProgressLabel(running?.progress);
    const hold = transcriptionHold(running?.progress);
    const text = hold ?? (waiting ? "Waiting to transcribe" : progress ? "Transcribing" : "Transcribing…");
    const cancelling = Boolean(running && cancellingId === running.id);
    async function cancel() {
      if (!running || cancelling) return;
      setStart(asset.id, IDLE);
      setCancellingId(running.id);
      try {
        await cancelTask(running.id);
      } catch (err) {
        setStart(asset.id, { starting: false, error: errorMessage(err) });
      } finally {
        setCancellingId(id => (id === running.id ? null : id));
      }
    }
    return <MediaStatusLine name={name} status={{ text, tone: "busy" }}
      watchProgress={!hold && !mediaPaused && !cancelling && running?.state !== "queued"}
      bar={waiting ? undefined : { progressKey: [running?.id, running?.progress?.stage].join("/"),
        label: `Transcribing ${name}`, fraction: running?.progress?.fraction, percent: progress }}>
      {running && <button type="button" className="media-cancel-x" disabled={cancelling}
        aria-label={`Cancel transcription for ${name}`} title={cancelling ? "Cancelling…" : "Cancel transcription"}
        onClick={() => void cancel()}>
        <Icon name="x" size={11} />
      </button>}
    </MediaStatusLine>;
  }
  const savedStatus = transcriptId ? { text: "Transcribed", tone: "done" as const } : { text: "No transcript", tone: "idle" as const };
  if (isPreparingMedia(asset) || (transcriptId && asset.status === "failed")) return transcriptId ? <MediaStatusLine name={name} status={savedStatus} /> : null;
  if (available === false) {
    return <MediaStatusLine name={name} status={savedStatus}>
      <Link to="/settings#media" className="simple-link">Set up transcription</Link>
    </MediaStatusLine>;
  }
  // The pause stopped this run and resume starts it again. It reads like Caching paused, with nothing to retry.
  if (paused) return <MediaStatusLine name={name} status={{ text: "Transcription paused", tone: "idle" }} />;
  if (elevenLabsRecovery && latest?.state === "failed" && latest.errorCode === ELEVENLABS_SIGN_IN_REQUIRED &&
    elevenLabsRecovery.setup.connection === "browser" &&
    (!latest.createdAt || (elevenLabsRecovery.setup.browserConnectedAt ?? 0) <= Date.parse(latest.createdAt))) {
    const { setup, signingIn, error: signInError, signInAgain } = elevenLabsRecovery;
    const text = signingIn ? "Finish signing in in your browser."
      : signInError || (setup.canSignIn ? "ElevenLabs needs you to sign in again."
        : "Sign in to ElevenLabs again on the computer that holds this project.");
    return <MediaStatusLine name={name} status={{ text, tone: signingIn ? "busy" : "bad" }}>
      {setup.canSignIn && <button type="button" className="simple-link shrink-0" disabled={signingIn}
        onClick={() => void signInAgain()}>{signingIn ? "Waiting for sign-in…" : "Sign in again"}</button>}
    </MediaStatusLine>;
  }
  const start = () => startTranscription(asset.id);
  const failure = error || (latest?.state === "failed" ? failureReason(latest.error) ?? "Transcription failed." : "");
  const blocked = available === undefined || mediaPaused;
  const status = failure ? { text: failure, tone: "bad" as const } : savedStatus;
  if (quietDone && transcriptId && !failure && !mediaPaused) return <MediaStatusLine name={name} quiet status={status} />;
  return <MediaStatusLine name={name} status={mediaPaused && transcriptId && !failure ? { ...status, text: "Transcribed · paused" } : status}>
    {transcriptId && !blocked ? <ReplaceTranscript asset={asset} retry={!!failure} cloud={cloud} start={start} />
      : transcriptId && !failure ? <RetranscribeIcon asset={asset} blockedReason={replaceBlocked(available, mediaPaused)} />
      : <button type="button" className="simple-link" disabled={blocked}
          title={mediaPaused ? "Resume media processing to transcribe this file." : undefined} onClick={() => void start()}>{failure ? "Retry" : "Transcribe"}</button>}
  </MediaStatusLine>;
}

/**
 * A transcribed card's ↻ Re-transcribe, on its poster just before the Transcribed mark and the length, while the line
 * under the name is tucked away (`TranscriptLine` with `quietDone`): it fades in as the card is pointed at or reached
 * by the keyboard. A run, a pause, a failure or transcription that isn't set up take it off, and the line says so.
 */
export function RetranscribeCorner({ asset, available, cloud }: { asset: MediaAsset; available?: boolean | null; cloud?: CloudService }) {
  const { starting, error } = useStart(asset.id);
  const { running, latest, paused, mediaPaused } = useTranscriptionRun(asset);
  if (!asset.transcriptId || asset.hasAudio === false || running || starting || paused || mediaPaused || available === false) return null;
  if (isPreparingMedia(asset) || asset.status === "failed" || error || latest?.state === "failed") return null;
  const blockedReason = replaceBlocked(available, mediaPaused);
  return blockedReason ? <RetranscribeIcon asset={asset} blockedReason={blockedReason} />
    : <ReplaceTranscript asset={asset} retry={false} cloud={cloud} start={() => startTranscription(asset.id)} />;
}

/**
 * How a file's transcript stands in the Transcript column, in a few plain words: the column offers nothing to press
 * for it. Media is where a transcription is started or retried (`TranscriptLine`).
 */
export function TranscriptionStatus({ asset }: { asset: MediaAsset }) {
  const { running, latest, paused } = useTranscriptionRun(asset);
  const progress = transcriptionProgressLabel(running?.progress);
  const text = running ? transcriptionHold(running.progress) ?? (running.progress?.stage === "queued" ? "Waiting to transcribe" : progress ? `Transcribing ${progress}` : "Transcribing…")
    : isPreparingMedia(asset) ? "Adding"
    : paused ? "Transcription paused"
    : latest?.state === "failed" ? "Transcription stopped"
    : "No transcript";
  return <span className="whitespace-nowrap">{text}</span>;
}
