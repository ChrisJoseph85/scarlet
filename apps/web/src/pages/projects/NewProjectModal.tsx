import { requireVideoTools } from "../../lib/videoTools";
import type { DeviceIdentity } from "@scarlet/shared";
import type { Project } from "@scarlet/timeline";
import { useBeforeUnloadGuard } from "../../lib/uiHooks";
import { projectAddress } from "../../lib/deviceScope";
import { addDeviceFiles } from "./deviceProjects";
import { PreferenceSelect } from "../../components/ui/PreferenceSelect";
import { computerChoice } from "../../components/ui/ComputerIcon";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { activeDevice, clientForDevice, errorMessage } from "../../lib/client";
import { cachedComputer } from "../../lib/linkedDevices";
import { desktop } from "../../lib/desktop";
import { connectors, type ConnectorFile } from "../../lib/connectors";
import { DrivePicker, useDriveImportAvailable } from "../../components/connectors/DrivePicker";
import { GoogleDriveMark } from "../../components/connectors/DriveConnection";
import { emptyFolderMessage, expandDroppedPaths } from "../../lib/expandMediaPaths";
import { bestVideoFormat, matchFirstClip } from "../../lib/firstClipFormat";
import { MEDIA_FORMAT_HINT } from "../../lib/upload";
import { linkedProjectDefaults, useProjectStore } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { Dropzone, enqueueImports, filename } from "../../components/media/UploadDropzone";
import { importRemoteVideos } from "../../components/media/RemoteLibraryVideos";
import { LinkedVideos, receiveLinkedVideos, unavailableVideoSource, type LinkedVideo } from "../../components/media/LinkedVideos";
import { Field, Icon, InlineError, Modal, Spinner } from "../../components/ui/primitives";

/** A project is named for its first video until the editor names it. */
const nameStem = (fileName: string) => fileName.replace(/\.[^.]+$/, "") || "Untitled project";
const nameFrom = (sources: string[], remote: readonly LinkedVideo[] = [], drive: readonly ConnectorFile[] = []) => {
  const first = sources.length ? filename(sources[0]!) : remote[0]?.name ?? drive[0]?.name;
  return first ? nameStem(first) : "";
};

export function NewProjectModal({ initialFiles, initialError, empty, notice, local, onClose, homes = [], here, connecting = false }: {
  homes?: DeviceIdentity[];
  here?: DeviceIdentity;
  connecting?: boolean;
  initialFiles: string[]; initialError?: string; empty: boolean; notice: string; local?: boolean; onClose(): void;
}) {
  const peers = homes.slice(1);
  const localDevice = homes[0] ?? here;
  const [remoteHome, setRemoteHome] = useState(() => {
    try {
      const saved = localStorage.getItem("scarlet.newProjectDevice");
      return peers.find(d => d.id === saved);
    } catch { return undefined; }
  });
  const settledSavedHome = useRef(peers.length > 0);
  const [browse, setBrowse] = useState(false);
  const [startedProject, setStartedProject] = useState<Project>();
  const queued = useRef(false);
  const remoteDevice = peers.find(d => d.id === remoteHome?.id);
  const remoteClient = useMemo(() => remoteDevice && clientForDevice(remoteDevice.id), [remoteDevice?.id]);
  const createProject = useProjectStore((s) => s.createProject);
  const navigate = useNavigate();
  const initialName = initialFiles.length ? nameFrom(initialFiles) : "";
  const [name, setName] = useState(initialName);
  const [files, setFiles] = useState<string[]>(initialFiles);
  const [remoteFiles, setRemoteFiles] = useState<LinkedVideo[]>([]);
  const [driveFiles, setDriveFiles] = useState<ConnectorFile[]>([]);
  const [driveOpen, setDriveOpen] = useState(false);
  const driveHost = remoteHome?.id || activeDevice;
  const showDrive = useDriveImportAvailable(remoteHome && !remoteDevice ? null : driveHost);
  const [busy, setBusy] = useState(false);
  // File grants belong to this selection. Do not silently carry them into a new project after a restart.
  useBeforeUnloadGuard(!busy && ((!startedProject && !!name.trim()) || files.length + remoteFiles.length + driveFiles.length > 0));
  const [err, setErr] = useState<string | null>(initialError ?? null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const remoteFilesRef = useRef(remoteFiles);
  remoteFilesRef.current = remoteFiles;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // The name the first video last gave, so another selection renames a project the editor hasn't named themselves.
  const given = useRef(initialName);

  const syncGivenName = (localSources: string[], remoteSources: readonly LinkedVideo[], driveSources = driveFiles) => {
    // Videos chosen in the dialog name the project as videos dropped on the library do. A name the editor typed stays.
    const was = given.current, next = nameFrom(localSources, remoteSources, driveSources);
    given.current = next;
    if (!startedProject) setName(typed => !typed.trim() || typed === was ? next : typed);
  };

  const selectFootage = (sources: string[]) => {
    filesRef.current = sources;
    setFiles(sources);
    syncGivenName(sources, remoteFilesRef.current);
  };

  const selectRemoteFootage = (next: LinkedVideo[]) => {
    remoteFilesRef.current = next;
    setRemoteFiles(next);
    syncGivenName(filesRef.current, next);
  };

  const selectDriveFiles = (next: ConnectorFile[]) => {
    setDriveFiles(next);
    syncGivenName(filesRef.current, remoteFilesRef.current, next);
  };

  // When linked computers finish connecting after the dialog is already open, restore the last-used computer once.
  useEffect(() => {
    if (settledSavedHome.current || !peers.length) return;
    settledSavedHome.current = true;
    if (busyRef.current || startedProject || browse || remoteFilesRef.current.length) return;
    try {
      const saved = localStorage.getItem("scarlet.newProjectDevice");
      const match = peers.find(d => d.id === saved);
      if (match) setRemoteHome(match);
    } catch { /* Storage is optional. */ }
  }, [peers, startedProject, browse]);

  const unavailable = remoteHome && !remoteDevice
    ? `${remoteHome.name} is offline. ${startedProject ? "Reconnect it to continue." : "Reconnect it or work from this device."}`
    : unavailableVideoSource(peers, remoteFiles);

  const chooseHome = (id: string) => {
    settledSavedHome.current = true;
    if (id === (remoteHome?.id ?? localDevice?.id)) return;
    setRemoteHome(peers.find(d => d.id === id));
    setBrowse(false);
    setErr(null);
    if (remoteFilesRef.current.length) selectRemoteFootage([]);
    if (driveFiles.length) selectDriveFiles([]);
    try { localStorage.setItem("scarlet.newProjectDevice", id); } catch {}
  };

  /** Videos chosen or dropped on the open dialog join the ones already there, once each. */
  const addFootage = (sources: string[]) => {
    if (busyRef.current || !sources.length) return;
    const current = filesRef.current;
    selectFootage([...new Set([...current, ...sources])]);
  };

  const addDroppedPaths = async (paths: string[]) => {
    if (busyRef.current || !paths.length) return;
    setErr(null);
    try {
      const { files: resolved, emptyFolders } = await expandDroppedPaths(paths);
      if (busyRef.current) return;
      if (resolved.length) addFootage(resolved);
      const emptyMsg = emptyFolderMessage(emptyFolders);
      if (emptyMsg) setErr(emptyMsg);
    } catch (e) {
      if (!busyRef.current) setErr(errorMessage(e));
    }
  };

  const removeFootage = (index: number) => {
    if (!busy) selectFootage(files.filter((_, at) => at !== index));
  };

  const pick = async () => {
    setErr(null);
    try {
      addFootage(await desktop.pickFiles());
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  const queueDriveFiles = async (project: Project) => {
    if (!driveFiles.length) return;
    await connectors(driveHost).importFiles(project.id, driveFiles);
    queued.current = true;
    // A later send may fail. Keep the accepted Drive batch out of retries.
    setDriveFiles([]);
  };
  const deferredRemoteFormat = useRef(false);
  const create = async () => {
    if (busyRef.current || unavailable) return;
    busyRef.current = true;
    settledSavedHome.current = true;
    setBusy(true);
    setErr(null);
    try {
      if (remoteDevice && remoteClient) {
        // Files that couldn't be read leave the dialog open. Trying again adds to the project already made.
        const project = startedProject ?? (await remoteClient.createProject({
          name: name.trim() || "Untitled project", ...await linkedProjectDefaults(remoteClient),
        })).project;
        setStartedProject(project);
        if (remoteFiles.length) {
          const deferFormat = remoteFiles.length > 1;
          if (deferFormat) deferredRemoteFormat.current = true;
          const imported = await importRemoteVideos(remoteClient, project.id, remoteFiles, remoteDevice.name, { deferFormat });
          if (deferredRemoteFormat.current) {
            const best = bestVideoFormat(imported);
            if (best) {
              await remoteClient.updateProject(project.id, {
                settings: best,
                expectedFormat: { settings: project.settings, head: project.head },
              });
            }
          }
        }
        await queueDriveFiles(project);
        // Local files are sent in the background. Media shows how far they are, as it does for a project here.
        if (files.length) await addDeviceFiles(remoteDevice.id, project.id, files);
        window.location.assign(projectAddress(project.id, remoteDevice.id, files.length > 0 || remoteFiles.length > 0 || queued.current));
        return;
      }
      // Hold the selection here until this computer can read it. A blank project needs no video tools.
      if (!activeDevice && (files.length || remoteFiles.length || driveFiles.length) && !await requireVideoTools(empty)) return;
      const project = startedProject ?? await createProject({ name: name.trim() || "Untitled project" });
      if (remoteFiles.length) {
        // A retry after one computer accepted its batch must not create another project or send that batch again.
        setStartedProject(project);
        await receiveLinkedVideos(project.id, remoteFiles, id => {
          queued.current = true;
          setRemoteFiles(prev => prev.filter(video => video.device.id !== id));
        });
      }
      if (driveFiles.length) {
        setStartedProject(project);
        await queueDriveFiles(project);
      }
      if (empty) useUiStore.getState().offerFirstEditHint(project.id);
      if (files.length) void enqueueImports(project.id, files, matchFirstClip(project));
      // Open Media only when files are actually being imported; a blank project goes straight to the workspace.
      navigate(projectAddress(project.id, activeDevice, files.length > 0 || queued.current));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      width={remoteHome || browse || peers.length ? 500 : 440}
      onClose={() => { if (!busy) onClose(); }}
      title={activeDevice ? `New project on ${cachedComputer(activeDevice).name}` : "New project"}
      footer={
        <>
          <button className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" form="new-project" className="btn-primary" disabled={busy || !!unavailable}>
            {busy && <Spinner className="size-3" />} {startedProject ? "Continue" : "Create project"}
          </button>
        </>
      }
    >
      <form id="new-project" onSubmit={e => { e.preventDefault(); void create(); }}>
        <Dropzone onPaths={paths => { void addDroppedPaths(paths); }} label="Drop to add files" notice={notice}>
          <Field label="Project name" htmlFor="np-name">
            <input id="np-name" className="field" value={name} disabled={busy || !!startedProject} onChange={e => setName(e.target.value)} placeholder="Untitled project" />
          </Field>
          {(peers.length > 0 || remoteHome || connecting) && <Field label="Work from" htmlFor="np-home"
            hint={connecting && !peers.length && !remoteHome ? "Connecting to your other computers…" : undefined}>
            <PreferenceSelect id="np-home" value={remoteHome?.id ?? localDevice?.id ?? ""} disabled={busy || !!startedProject || (!peers.length && !remoteHome)}
              valueLabel={remoteHome && !remoteDevice ? remoteHome.name : undefined}
              options={[computerChoice(localDevice?.id ?? "", localDevice ?? { name: "This device" }, { label: "This device" }),
                ...peers.map(d => computerChoice(d.id, d, { connected: true }))]} onChange={chooseHome} />
          </Field>}
          <fieldset>
            <legend className="label">Files</legend>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn-ghost" aria-describedby="np-file-types" disabled={busy} onClick={() => void pick()}>
                {remoteHome
                  ? (files.length ? "Add from this computer…" : "Choose from this computer…")
                  : (files.length ? "Add files…" : "Choose files…")}
              </button>
              {showDrive && <button type="button" className="btn-ghost" disabled={busy}
                onClick={() => { settledSavedHome.current = true; setDriveOpen(true); }}>
                <GoogleDriveMark size={14} /> Google Drive
              </button>}
              {!remoteHome && peers.length > 0 && (
                <button type="button" className="btn-ghost" disabled={busy} aria-expanded={browse}
                  onClick={() => setBrowse(open => !open)}>
                  From another computer <span className={browse ? "-rotate-90" : "rotate-90"}><Icon name="chevron" size={11} /></span>
                </button>
              )}
              {files.length > 1 && <button type="button" className="btn-quiet" disabled={busy} onClick={() => selectFootage([])}>Clear</button>}
            </div>
            <p id="np-file-types" className="sr-only">{MEDIA_FORMAT_HINT}</p>
          </fieldset>
          {files.length > 0 && (
            <ul aria-label="Selected files" className="new-project-files">
              {files.map((file, index) => <li key={file}>
                <span>{filename(file)}</span>
                <button type="button" className="new-project-file-remove" aria-label={`Remove ${filename(file)}`} title="Remove" disabled={busy}
                  onClick={() => removeFootage(index)}><Icon name="x" size={11} /></button>
              </li>)}
            </ul>
          )}
          {driveFiles.length > 0 && <ul aria-label="Selected Google Drive files" className="new-project-files">
            {driveFiles.map(file => <li key={file.id}>
              <span>{file.name} <span className="text-dim">· Google Drive</span></span>
              <button type="button" className="new-project-file-remove" aria-label={`Remove ${file.name} from selection`} title="Remove" disabled={busy}
                onClick={() => selectDriveFiles(driveFiles.filter(item => item.id !== file.id))}><Icon name="x" size={11} /></button>
            </li>)}
          </ul>}
          <LinkedVideos devices={remoteHome ? (remoteDevice ? [remoteDevice] : []) : peers}
            copyToThisDevice={!remoteHome} expanded={!!remoteHome || browse} selected={remoteFiles} onChange={selectRemoteFootage} disabled={busy} />
          {!remoteHome && remoteFiles.length > 0 && <p className="mt-2 text-[12px] text-muted">
            Selected videos will be copied to this device.
          </p>}
          {/* Said only when audio leaves this computer or can't be transcribed: local transcription is the quiet default. */}
          {(files.length > 0 || remoteFiles.length > 0 || driveFiles.length > 0) && notice && !local && <p className="mt-2 text-[12px] text-muted">{notice}</p>}
          <InlineError>{unavailable || (err && startedProject ? `Your project was created. ${err}` : err)}</InlineError>
        </Dropzone>
      </form>
      {driveOpen && <DrivePicker device={driveHost} deviceName={remoteHome?.name ?? (activeDevice ? cachedComputer(activeDevice).name : undefined)}
        initial={driveFiles} onChoose={selectDriveFiles} onClose={() => setDriveOpen(false)} />}
    </Modal>
  );
}
