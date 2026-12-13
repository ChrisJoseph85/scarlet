import { requireVideoTools } from "../../lib/videoTools";
import type { DeviceIdentity } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { useMemo, useState } from "react";
import { clientForDevice, errorMessage } from "../../lib/client";
import { plural } from "../../lib/format";
import { deviceCall } from "../../lib/linkedDevices";
import { computerChoice } from "../ui/ComputerIcon";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { Icon, InlineError, Modal, Spinner } from "../ui/primitives";
import { RemoteLibraryVideos, type RemoteVideoItem, type SelectedRemoteVideo } from "./RemoteLibraryVideos";

export interface LinkedVideo extends SelectedRemoteVideo {
  device: DeviceIdentity;
  source: RemoteVideoItem["source"];
}

/** Only the computer holding a file can resolve its ID. Keep each confirmed batch out of subsequent retries. */
export async function receiveLinkedVideos(projectId: string, selected: LinkedVideo[], queued: (deviceId: string) => void) {
  for (const source of new Set(selected.map(video => video.device.id))) {
    const videos = selected.filter(video => video.device.id === source)
      .map(({ id, source, importId }) => ({ id, source, importId }));
    await deviceCall("/receive", "POST", { source, projectId, videos });
    queued(source);
    window.dispatchEvent(new Event("scarlet:file-sends"));
  }
}

export function unavailableVideoSource(devices: DeviceIdentity[], selected: LinkedVideo[]) {
  const missing = selected.find(video => !devices.some(device => device.id === video.device.id));
  return missing ? `${missing.device.name} is offline. Reconnect it or remove its videos to continue.` : null;
}

/** Switching libraries keeps the other selections visible and removable, including when a computer goes offline. */
export function LinkedVideos({ devices, selected, onChange, disabled, expanded = true, copyToThisDevice = true, existingHashes }: {
  devices: DeviceIdentity[];
  selected: LinkedVideo[];
  onChange(videos: LinkedVideo[]): void;
  disabled: boolean;
  expanded?: boolean;
  copyToThisDevice?: boolean;
  existingHashes?: ReadonlySet<string>;
}) {
  const [chosen, setChosen] = useState<string>();
  const device = expanded ? devices.find(d => d.id === chosen) ?? devices[0] : undefined;
  const client = useMemo(() => device && clientForDevice(device.id), [device?.id]);
  const here = selected.filter(video => video.device.id === device?.id);
  const elsewhere = selected.filter(video => video.device.id !== device?.id);
  const remove = (item: LinkedVideo) => onChange(selected.filter(video => video !== item));
  const toggle = (video: RemoteVideoItem) => {
    if (disabled || video.alreadyInProject || !device) return;
    const item = here.find(v => v.id === video.id && v.source === video.source);
    if (item) remove(item);
    else onChange([...selected, { device, id: video.id, source: video.source, name: video.name, importId: crypto.randomUUID() }]);
  };
  return <>
    {elsewhere.length > 0 && <ul aria-label="Selected videos from other computers" className="new-project-files">
      {elsewhere.map(video => <li key={video.importId}>
        <span>{video.name} <span className="text-dim">· {video.device.name}</span></span>
        <button type="button" className="new-project-file-remove" aria-label={`Remove ${video.name} from ${video.device.name}`}
          title="Remove" disabled={disabled} onClick={() => remove(video)}><Icon name="x" size={11} /></button>
      </li>)}
    </ul>}
    {device && client && <RemoteLibraryVideos
      key={device.id}
      device={device}
      client={client}
      selected={here}
      onToggle={toggle}
      onClear={() => onChange(elsewhere)}
      disabled={disabled}
      existingHashes={existingHashes}
      copyToThisDevice={copyToThisDevice}
      devicePicker={devices.length > 1 ? <PreferenceSelect compact label="Videos from" value={device.id}
        disabled={disabled} options={devices.map(d => computerChoice(d.id, d, { connected: true }))} onChange={setChosen} /> : undefined}
    />}
  </>;
}

export function LinkedVideosModal({ devices, projectId, existingMedia, onClose }: {
  devices: DeviceIdentity[];
  projectId: string;
  existingMedia: readonly MediaAsset[];
  onClose(): void;
}) {
  const [selected, setSelected] = useState<LinkedVideo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const existingHashes = useMemo(() => new Set(existingMedia.map(m => m.hash).filter((h): h is string => !!h)), [existingMedia]);
  const unavailable = unavailableVideoSource(devices, selected) ?? (!devices.length ? "No other computers are online." : null);
  const add = async () => {
    if (busy || !selected.length || unavailable) return;
    setBusy(true);
    setError(undefined);
    try {
      if (!await requireVideoTools()) return;
      await receiveLinkedVideos(projectId, selected, id => setSelected(prev => prev.filter(video => video.device.id !== id)));
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return <Modal open width={520} title="Videos from other computers" onClose={() => { if (!busy) onClose(); }} footer={<>
    <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
    <button type="button" className="btn-primary" disabled={busy || !selected.length || !!unavailable} onClick={() => void add()}>
      {busy && <Spinner className="size-3" />}{selected.length ? `Add ${plural(selected.length, "video")}` : "Add videos"}
    </button>
  </>}>
    <LinkedVideos devices={devices} selected={selected} onChange={setSelected} disabled={busy} existingHashes={existingHashes} />
    <InlineError>{unavailable || error}</InlineError>
  </Modal>;
}
