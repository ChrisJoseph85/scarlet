import { MODEL_RATE_LIMIT, modelAccessFailure, type FailureReason, type Render, type Task } from "@scarlet/shared";

/**
 * Why a request or an export failed, read here off the words the host, the agent's CLI or the engine left on it. Only
 * the category is reported: the words themselves never leave the installation (docs/telemetry.md).
 *
 * The words come from many places (the desktop host, three agent CLIs, the transcription providers, ffmpeg), so each
 * category is a pattern and the order matters: a CLI that exits with code 1 often says why in the stderr that follows,
 * so sign-in, limit and model patterns come before the bare exit.
 */
type Rule = readonly [FailureReason, RegExp];

// A normal return without a saved result is distinct from the worker exiting unexpectedly.
export const MISSING_AREA_RESULT = "The screen check ended without saving an area for the requested frame.";

const HOST_STOPPED: Rule = ["timeout", /^(?:timed out|stalled)\b/i];
const OUT_OF_DISK: Rule = ["out_of_disk",
  /ENOSPC|no space left|disk (?:is )?full|not enough (?:free )?(?:disk )?space|enough free disk space|insufficient (?:disk |storage )?space/i];

const FILE_ACCESS: Rule = ["file_access", /\b(?:EBUSY|EPERM|EACCES):[^\n]*?\b(?:rename|unlink|mkdir|open|link)\b/i];

const TRANSCRIPTION: readonly Rule[] = [
  // The downloader wraps network and installation failures in the same model message.
  ["network", /could not download the local model [^\n]+: (?:fetch failed|download stalled|model download ended early)\b/i],
  FILE_ACCESS,
  ["transcription_model_missing", new RegExp([
    /transcription provider .* is not configured/,
    /^no [\w.-]+$/, // A provider the engine has no runtime for.
    /could not download the local model/,
    /missing its uhm runtime/,
    /model checksum mismatch|model exceeds expected size/,
    /crisperwhisper installation changed/,
    /failed to (?:open|load) model|failed to open.*ggml/,
    /(?:^|failed to start: )spawn .*ENOENT/,
  ].map(re => re.source).join("|"), "i")],
  ["media_unreadable", new RegExp([
    /failed to read audio|no complete pcm audio|recording unavailable|recording's alignment store/,
    /^not (?:a file|read)$/,
    /invalid data found|moov atom not found|error opening input|could(?:n['’]t| not) (?:open|read|decode)/,
    /unsupported (?:codec|format)|no audio|ENOENT|no such file|EACCES|permission denied/,
  ].map(re => re.source).join("|"), "i")],
  ["rate_limited", MODEL_RATE_LIMIT],
];

const AGENT: readonly Rule[] = [
  ["model_unavailable", new RegExp([
    /model.{0,100}?(?:not (?:found|supported|available)|does ?n[o’']t exist|may not exist|isn['’]t (?:supported|available)|unavailable|not have access)/,
    /(?:unknown|invalid|unsupported) model|no such model|model_not_found/,
  ].map(re => re.source).join("|"), "i")],
  ["agent_not_installed", /cli not found on path|not found on path|runs no copy of|command not found|not installed|^spawn (?!E(?:AGAIN|MFILE|NOMEM)\b)/i],
  // The CLI started and refused the options or settings Scarlet starts it with, as an older (or much newer) release
  // does (or a Windows host whose OS build lacks Codex's native MXC sandbox). Without this it reads as a crash.
  ["agent_incompatible", new RegExp([
    /unknown (?:option|argument|flag|command|subcommand)\b|unrecognized (?:option|argument|subcommand)|unexpected argument|too many arguments/,
    /unknown (?:configuration )?(?:field|key|variant)\b|error loading config|invalid configuration|failed to (?:parse|load) (?:config|configuration)/,
    /native mxc is unavailable|failed to prepare (?:fs |mxc )?sandbox/,
  ].map(re => re.source).join("|"), "i")],
  ["tools_unavailable", /mcp server|no editing tools/i],
];

const LAST: readonly Rule[] = [
  // The provider answered with a 4xx and refused the request as sent: a prompt too long, a picture too big, a conversation
  // it can't carry on. Asked the same way it refuses again, so this comes before the bare "API Error" of a provider error
  // and the connection words a refusal can quote. 408 and 429 aren't refusals: the first is a timeout, the second a limit.
  ["request_rejected", new RegExp([
    /\b(?:api error|unexpected status|status code):?\s*4(?!08|29)\d\d\b|\[4(?!08|29)\d\d\]/,
    /invalid_request_error|request_too_large|invalid_argument|(?:request|payload|entity) (?:is )?too large|prompt is too long/,
    /exceeds? (?:the )?(?:\d+ ?mb )?maximum|context (?:length|window)/,
  ].map(re => re.source).join("|"), "i")],
  ["network", new RegExp([
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed/,
    /network|connection (?:refused|reset|closed|error|lost|timed out)|could(?:n['’]t| not) (?:connect|reach)|failed to connect/,
    /stream disconnected|error sending request|\bdns\b|tls handshake|certificate|\boffline\b|internet connection/,
  ].map(re => re.source).join("|"), "i")],
  ["provider_error", /overloaded|high traffic|internal server error|service unavailable|bad gateway|(?:gateway|request) time-?out|\bapi error\b|\b(?:408|500|502|503|504|529)\b/i],
  ["crashed", new RegExp([
    /exited with (?:code|signal)|exit code|exited unexpectedly|ended without|ended with stopreason|returned no result/,
    /\bkilled\b|\bsignal\b|SIG(?:KILL|SEGV|ABRT|TERM|BUS|ILL)\b|panick?ed|crash|stopped (?:taking input|before it answered)|device lost/,
    /failed to start|whisper_full failed|failed to initialize whisper|failed to allocate|out of memory|bad_alloc|access violation|whisper[- ]cli(?:\.exe)? failed/,
    /^agent failed$|app server/,
  ].map(re => re.source).join("|"), "i")],
];

function match(rules: readonly Rule[], text: string): FailureReason | undefined {
  return rules.find(([, pattern]) => pattern.test(text))?.[0];
}

/** For a task that ended `failed`. Reads underlying helper details too, where the editor-facing sentence says less. */
export function taskFailureReason(task: Pick<Task, "kind" | "error" | "interrupted" | "lostWorker" | "connectionLost">, errorDetail?: string): FailureReason {
  const error = [task.error?.trim(), errorDetail?.trim()].filter(Boolean).join("\n");
  const early = match([HOST_STOPPED, OUT_OF_DISK], error);
  if (early) return early;
  // The host or the engine stopped the run: a quit, a pause, or a worker that went missing while Scarlet stayed open.
  if (task.interrupted && !task.connectionLost) return task.lostWorker ? "crashed" : "interrupted";
  if (task.kind === "area_check" && task.error === MISSING_AREA_RESULT) return "check_incomplete";
  if (task.kind === "transcribe") return match([...TRANSCRIPTION, ...LAST], error) ?? (/interrupted/i.test(error) ? "interrupted" : "other");
  return modelAccessFailure(error) ?? match([...AGENT, ...LAST], error) ?? (/interrupted/i.test(error) ? "interrupted" : "other");
}

const RENDER: readonly Rule[] = [
  OUT_OF_DISK,
  ["interrupted", /interrupted/i],
  FILE_ACCESS,
  ["media_unreadable", /can['’]t (?:find|read) .* in this project|invalid data found|moov atom not found|error opening input|no such file|ENOENT|permission denied/i],
  ["crashed", /exited with code null|\bkilled\b|\bsignal\b|SIG(?:KILL|SEGV|ABRT|TERM|BUS|ILL)\b|crash|empty file/i],
];

/** For a render that ended `failed`. Reads ffmpeg's words too, where the editor's sentence says less. */
export function renderFailureReason(render: Pick<Render, "error" | "errorDetail">): FailureReason {
  const detail = `${render.error ?? ""}\n${render.errorDetail ?? ""}`;
  const reason = match(RENDER, detail);
  if (reason) return reason;
  // The generic “couldn’t render” message can wrap any error. Even a negative FFmpeg
  // exit code can be an ordinary failure on Windows, distinct from a system exception.
  const exit = /\bffmpeg(?:\.exe)? exited with code (-?\d+)\b/i.exec(detail);
  if (exit) return (Number(exit[1]) >>> 16) === 0xc000 ? "crashed" : "ffmpeg_error";
  return "other";
}
