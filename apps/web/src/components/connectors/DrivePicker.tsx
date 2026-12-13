import { useEffect, useMemo, useState } from "react";
import { errorMessage } from "../../lib/client";
import { connectors, type ConnectorFile, type ConnectorStatus } from "../../lib/connectors";
import { fmtBytes, plural } from "../../lib/format";
import { Icon, InlineError, Modal, Spinner } from "../ui/primitives";
import { DriveConnection } from "./DriveConnection";

function canBrowseDrive(status: ConnectorStatus, device?: string) {
  return status.connected && (!device || status.allowLinked);
}

/** A local project can connect in the picker. A linked computer must grant access itself. */
export function useDriveImportAvailable(device: string | null) {
  const [availableOn, setAvailableOn] = useState<string>();
  useEffect(() => {
    setAvailableOn(undefined);
    if (device === null) return;
    let live = true;
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const status = await connectors(device).status();
        const available = canBrowseDrive(status, device) || (!device && status.configured);
        if (live) setAvailableOn(available ? device : undefined);
      } catch {
        // An unavailable or older computer must not block ordinary file selection.
        if (live) setAvailableOn(undefined);
      } finally {
        checking = false;
      }
    };
    void check();
    window.addEventListener("focus", check);
    // Sharing can change on the other computer while this window stays open.
    const timer = device ? window.setInterval(() => { if (!document.hidden) void check(); }, 15_000) : undefined;
    return () => {
      live = false;
      window.removeEventListener("focus", check);
      window.clearInterval(timer);
    };
  }, [device]);
  return availableOn === device;
}

/** The computer hosting the project does both the search and the download. */
export function DrivePicker({ device, deviceName, initial = [], onChoose, onClose }: {
  device?: string;
  deviceName?: string;
  initial?: ConnectorFile[];
  /** A cancelled prerequisite leaves the same files selected for another try. */
  onChoose(files: ConnectorFile[]): void | Promise<void | false>;
  onClose(): void;
}) {
  const drive = useMemo(() => connectors(device), [device]);
  const [status, setStatus] = useState<ConnectorStatus>();
  const [statusError, setStatusError] = useState("");
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<string>();
  const [results, setResults] = useState<{ files: ConnectorFile[]; nextPageToken?: string }>({ files: [] });
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState(initial);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickedIds, setPickedIds] = useState<string[]>();
  const [submitError, setSubmitError] = useState("");
  const available = status && canBrowseDrive(status, device);

  useEffect(() => {
    let live = true;
    setStatusError("");
    setStatus(undefined);
    void drive.status().then(value => { if (live) setStatus(value); }, e => {
      if (live) setStatusError(errorMessage(e));
    });
    return () => { live = false; };
  }, [drive, reload]);

  const chosen = (next: ConnectorStatus) => {
    setPicking(false);
    setSubmitError("");
    setQuery("");
    setPage(undefined);
    setSelectedOnly(false);
    setStatus(next);
    setPickedIds(next.pickedIds);
    setRetry(n => n + 1);
  };

  useEffect(() => {
    if (!available || !pickedIds?.length || device) return;
    let live = true;
    void drive.picked(pickedIds).then(({ files }) => {
      if (!live) return;
      const combined = new Map(selected.map(file => [file.id, file]));
      for (const file of files) combined.set(file.id, file);
      if (combined.size > 100) setSubmitError("You can add up to 100 files at a time. Choose fewer files.");
      else {
        setSelected([...combined.values()]);
        setSelectedOnly(true);
      }
      setPickedIds(undefined);
    }, e => {
      if (!live) return;
      setSubmitError(errorMessage(e));
      setPickedIds(undefined);
    });
    return () => { live = false; };
  }, [available, device, drive, pickedIds, selected]);

  const search = query.trim();
  useEffect(() => {
    if (!available) return;
    let live = true;
    setLoading(true);
    setSearchError("");
    if (!page) setResults({ files: [] });
    const run = async () => {
      try {
        const response = await drive.search(search, page);
        if (!live) return;
        setResults(previous => {
          const files = new Map((page ? previous.files : []).map(file => [file.id, file]));
          for (const file of response.files) files.set(file.id, file);
          return { files: [...files.values()], nextPageToken: response.nextPageToken };
        });
      } catch (e) {
        if (live) setSearchError(errorMessage(e));
      } finally {
        if (live) setLoading(false);
      }
    };
    const timer = search && !page ? setTimeout(run, 250) : undefined;
    if (timer === undefined) void run();
    return () => { live = false; clearTimeout(timer); };
  }, [drive, available, search, page, retry]);

  const changeQuery = (value: string) => {
    setSelectedOnly(false);
    setPage(undefined);
    setQuery(value);
  };
  const toggle = (file: ConnectorFile, checked: boolean) => {
    setSubmitError("");
    if (checked && selected.length === 1) setSelectedOnly(false);
    setSelected(checked ? selected.filter(item => item.id !== file.id) : [...selected, file]);
  };
  const waiting = busy || picking || !!pickedIds?.length;
  const canSubmit = !!(selected.length || initial.length) && available && !waiting;
  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setSubmitError("");
    try {
      if (await onChoose(selected) === false) return setBusy(false);
      onClose();
    } catch (e) {
      setSubmitError(errorMessage(e));
      setBusy(false);
    }
  };
  const checkAgain = <button type="button" className="btn-quiet mt-2" onClick={() => setReload(n => n + 1)}>Check again</button>;
  const visible = selectedOnly ? selected : results.files;
  const ids = new Set(selected.map(file => file.id));
  const close = () => {
    if (busy) return;
    if (!device && picking) void drive.cancel().catch(() => {});
    onClose();
  };
  return <Modal open width={510} title="Google Drive" onClose={close} footer={available && <>
    {selected.length > 0 && <span className="mr-auto text-xs text-muted tnum">
      {fmtBytes(selected.reduce((total, file) => total + file.size, 0))}
    </span>}
    <button type="button" className="btn-ghost" disabled={busy} onClick={close}>Cancel</button>
    <button type="button" className="btn-primary" disabled={!canSubmit} onClick={() => void submit()}>
      {busy && <Spinner className="size-3" />}{selected.length ? `Add ${plural(selected.length, "file")}` : initial.length ? "Clear selection" : "Add files"}
    </button>
  </>}>
    {statusError ? <><InlineError>{statusError}</InlineError>{checkAgain}</> : !status ? (
      <div className="remote-library-state"><Spinner className="size-3.5" />Checking Google Drive…</div>
    ) : !available ? (
      device ? <>
        <p className="text-muted">On {deviceName}, open Settings › Connectors, connect Google Drive and turn on “Allow imports from linked computers”.</p>
        {checkAgain}
      </> : <DriveConnection onConnected={chosen} onPicking={setPicking} />
    ) : <>
      <p className="mb-3 break-words text-xs text-muted">
        Files download directly to {deviceName || "this computer"}.{status.account && <span className="block text-dim mt-1">{status.account}</span>}
      </p>
      {!device ? <DriveConnection chooseMore onConnected={chosen} onPicking={setPicking}
        disabled={busy || !!pickedIds?.length} link={/^https?:\/\//i.test(search) ? search : undefined} />
        : <p className="mb-3 text-xs text-muted">Choose new files in Google Drive on {deviceName || "the project computer"} first.</p>}
      {!!pickedIds?.length && <div role="status" className="flex items-center gap-2"><Spinner className="size-3" />Checking selected files…</div>}
      <div className="remote-library-picker is-modal">
        <div className="remote-library-search">
          <Icon name="search" size={13} />
          <input type="search" autoFocus value={query} disabled={busy} placeholder="Search shared files or paste a Google Drive link…"
            aria-label="Search files or paste a Google Drive link" onChange={event => changeQuery(event.target.value)} />
          {query && <button type="button" className="btn-icon" aria-label="Clear search" title="Clear search" disabled={busy} onClick={() => changeQuery("")}>
            <Icon name="x" size={11} />
          </button>}
        </div>
        <div className="remote-library-head">
          <span>{selectedOnly ? "Selected files" : search ? "Search results" : "Files shared with Scarlet"}</span>
          {selected.length > 0 && <button type="button" className="btn-quiet remote-library-clear" disabled={busy}
            onClick={() => setSelectedOnly(show => !show)}>{selectedOnly ? "Back to results" : `Show selected (${selected.length})`}</button>}
        </div>
        {!!visible.length && <ul className="remote-video-list" aria-label="Google Drive files">
          {visible.map(file => {
            const checked = ids.has(file.id);
            return <li key={file.id} className={`remote-video-row${checked ? " is-selected" : ""}`}>
              <label>
                <input type="checkbox" checked={checked} disabled={waiting || (!checked && selected.length >= 100)}
                  onChange={() => toggle(file, checked)} />
                <span className="remote-video-info"><span className="remote-video-name" title={file.name}>{file.name}</span></span>
                <span className="remote-video-meta">{fmtBytes(file.size)}</span>
              </label>
            </li>;
          })}
        </ul>}
        {!selectedOnly && (loading ? <div className="remote-library-state"><Spinner className="size-3.5" />Looking for files…</div>
          : searchError ? <div className="remote-library-state is-error"><InlineError>{searchError}</InlineError>
            <button type="button" className="btn-quiet remote-library-retry" onClick={() => setRetry(n => n + 1)}>Try again</button></div>
          : results.nextPageToken ? <button type="button" className="btn-quiet" disabled={busy} onClick={() => setPage(results.nextPageToken)}>Load more</button>
          : !visible.length && <p className="remote-library-state">{search ? "No matching media files shared with Scarlet." : "No media shared with Scarlet yet."}</p>)}
      </div>
      {selected.length >= 100 && <p className="text-xs text-muted mt-2">You can add up to 100 files at a time.</p>}
      <InlineError>{submitError}</InlineError>
    </>}
  </Modal>;
}
