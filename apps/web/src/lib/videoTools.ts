import { create } from "zustand";
import { errorMessage, IS_MOCK } from "./client";
import { desktop, isDesktop, type FfmpegStatus } from "./desktop";
import { recordOnboarding } from "./onboarding";

interface WaitingForTools {
  onboarding: boolean;
  ready: Promise<boolean>;
  finish(ready: boolean): void;
}

// Projects, Settings and imports all follow the same check and installation. Only the calling
// operation holds the selected files. Cancelling releases it without interrupting another install.
export const useVideoTools = create<{
  status: FfmpegStatus | null;
  installing: boolean;
  checking: boolean;
  error: string;
  waiting?: WaitingForTools;
}>(() => ({ status: null, installing: false, checking: false, error: "" }));

export function finishVideoSetup(ready: boolean) {
  const { waiting } = useVideoTools.getState();
  if (!waiting) return;
  useVideoTools.setState({ waiting: undefined });
  waiting.finish(ready);
}

let check: Promise<void> | undefined;

export function checkVideoTools() {
  if (useVideoTools.getState().installing) return;
  if (check) return check;
  useVideoTools.setState({ checking: true });
  const current = desktop.ffmpegStatus().then(status => {
    if (check !== current) return;
    useVideoTools.setState({ status, error: "" });
    if (status.installed) finishVideoSetup(true);
  }).catch(e => {
    if (check === current) useVideoTools.setState({ status: null, error: errorMessage(e) });
  }).finally(() => {
    if (check === current) {
      check = undefined;
      useVideoTools.setState({ checking: false });
    }
  });
  check = current;
  return check;
}

/** Call only for work on this computer. A verified installation releases every waiting batch once. */
export async function requireVideoTools(onboarding = false): Promise<boolean> {
  if (!isDesktop() || IS_MOCK) return true;
  const previous = useVideoTools.getState();
  if (previous.waiting) return previous.waiting.ready;
  if (!previous.installing && (!previous.status || previous.checking)) await checkVideoTools();
  const { status, waiting } = useVideoTools.getState();
  if (status?.installed) return true;
  if (waiting) return waiting.ready;
  let finish!: WaitingForTools["finish"];
  const ready = new Promise<boolean>(resolve => { finish = resolve; });
  useVideoTools.setState({ waiting: { onboarding, ready, finish } });
  return ready;
}

export async function installVideoTools(onboarding: boolean) {
  if (useVideoTools.getState().installing) return;
  // A status check begun before installation must never undo the verified result.
  check = undefined;
  useVideoTools.setState({ installing: true, checking: false, error: "" });
  if (onboarding) recordOnboarding("video_tools_install_started");
  try {
    const status = await desktop.ffmpegInstall();
    useVideoTools.setState({ status, error: status.installed ? "" : "Scarlet couldn’t verify FFmpeg. Try again." });
    if (onboarding) recordOnboarding(status.installed ? "video_tools_installed" : "video_tools_install_failed");
    if (status.installed) finishVideoSetup(true);
  } catch (e) {
    if (onboarding) recordOnboarding("video_tools_install_failed");
    useVideoTools.setState({ error: errorMessage(e) });
  } finally {
    useVideoTools.setState({ installing: false });
  }
}
