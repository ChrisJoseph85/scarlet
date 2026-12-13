import { useEffect, useRef } from "react";
import { recordOnboarding } from "../../lib/onboarding";
import { isDesktop } from "../../lib/desktop";
import { IS_MOCK } from "../../lib/client";
import { useBeforeUnloadGuard } from "../../lib/uiHooks";
import { checkVideoTools, finishVideoSetup, installVideoTools, useVideoTools } from "../../lib/videoTools";
import { InlineError, Modal, Spinner } from "../ui/primitives";

/** FFmpeg is missing on this desktop, as far as Scarlet has checked. False before the check and off the desktop. */
export function useFfmpegMissing(): boolean {
  const status = useVideoTools(s => s.status);
  return isDesktop() && !IS_MOCK && !!status && !status.installed;
}

function useFfmpegSetup(onboarding = false) {
  const active = isDesktop() && !IS_MOCK;
  const { status, installing, error } = useVideoTools();
  useEffect(() => { if (active) void checkVideoTools(); }, [active]);
  return { active, status, installing, error, install: () => installVideoTools(onboarding) };
}

/** Keep the original picker or project form in place until the requested import can proceed. */
export function VideoToolsForImport() {
  const { waiting, status, checking, installing, error } = useVideoTools();
  useBeforeUnloadGuard(!!waiting);
  if (!waiting) return null;
  const cancel = () => finishVideoSetup(false);
  const manual = status && !status.canInstall;
  const check = manual || !status;
  return <Modal open title="Set up video tools" onClose={cancel} footer={<>
    <button type="button" className="btn-ghost" onClick={cancel}>Cancel</button>
    <button type="button" className="btn-primary" disabled={installing || checking}
      onClick={() => void (check ? checkVideoTools() : installVideoTools(waiting.onboarding))}>
      {installing || checking ? <><Spinner className="size-3" />{installing ? "Installing FFmpeg…" : "Checking…"}</>
        : check ? "Check again" : "Install and continue"}
    </button>
  </>}>
    <p className="text-[13px] text-muted">Scarlet needs FFmpeg to open and export video. {manual
      ? "Install FFmpeg with your system’s package manager, then choose Check again."
      : !status ? "Scarlet couldn’t check whether it’s installed. Please try again."
      : "Scarlet will continue with your selection as soon as it’s installed."}</p>
    {installing && <p className="mt-2 text-[12px] text-muted">If you cancel, FFmpeg will finish installing in the background.</p>}
    <InlineError>{error}</InlineError>
  </Modal>;
}

/**
 * Shown on the Projects screen only when FFmpeg is missing on desktop.
 * Disappears automatically once FFmpeg is installed.
 */
export function FfmpegSetupBanner({ onboarding = false }: { onboarding?: boolean }) {
  const { active, status, installing, error, install } = useFfmpegSetup(onboarding);
  const reportedMissing = useRef(false);
  useEffect(() => {
    if (onboarding && active && status && !status.installed && !reportedMissing.current) {
      reportedMissing.current = true;
      recordOnboarding("video_tools_missing");
    }
  }, [onboarding, active, status]);
  if (!active || !status || status.installed) return null;

  return (
    <section className="card ffmpeg-banner p-4 mb-5 flex flex-wrap items-center justify-between gap-4" role="region" aria-label="Video tools setup">
      <div className="min-w-0 space-y-1">
        <h2 className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">Install FFmpeg to import and export video</h2>
        <p className="text-[12.5px] text-muted">
          {status.canInstall
            ? "Scarlet downloads a verified copy of FFmpeg automatically — no terminal needed."
            : "Install FFmpeg from your system’s package manager (for example, sudo apt install ffmpeg), then reopen Scarlet."}
        </p>
        {error && <InlineError>{error}</InlineError>}
      </div>
      {status.canInstall && (
        <button type="button" className="btn-primary shrink-0" disabled={installing} onClick={() => void install()}>
          {installing ? <><Spinner className="size-3" /> Installing FFmpeg…</> : "Install FFmpeg"}
        </button>
      )}
    </section>
  );
}

/**
 * Shown in Settings > Media on desktop so editors can check or install FFmpeg at any time.
 */
export function FfmpegSetupCard() {
  const { active, status, installing, error, install } = useFfmpegSetup();
  if (!active || !status) return null;

  return (
    <section className="card p-5 space-y-3" aria-labelledby="ffmpeg-setup-heading">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 id="ffmpeg-setup-heading" className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">Video tools (FFmpeg)</h2>
          <p className="text-[12.5px] text-muted">
            {status.installed
              ? "Ready for importing, playback, and exports."
              : status.canInstall
                ? "Needed to import, play, and export video. Installs automatically without a terminal."
                : "Needed to import, play, and export video. Install the ffmpeg package from your system’s package manager."}
          </p>
        </div>
        {status.installed ? (
          <span className="text-[12.5px] text-muted shrink-0">✓ Installed</span>
        ) : status.canInstall ? (
          <button type="button" className="btn-primary shrink-0" disabled={installing} onClick={() => void install()}>
            {installing ? <><Spinner className="size-3" /> Installing FFmpeg…</> : "Install FFmpeg"}
          </button>
        ) : null}
      </div>
      {error && <InlineError>{error}</InlineError>}
    </section>
  );
}
