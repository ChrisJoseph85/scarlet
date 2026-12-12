import { trackSave } from "../../lib/pendingSaves";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { MediaPreferencePrompt } from "@scarlet/shared";
import { attachmentIcon, attachmentKind } from "../../lib/attachmentKinds";
import { errorMessage, IS_DESKTOP, IS_MOCK, localRequest } from "../../lib/client";
import { visibleName } from "../../lib/fileName";
import { DialogSurface, Icon, InlineError } from "../ui/primitives";

interface FolderGrant { id: string; projectId: string; projectName: string; folder: string; destination?: string }
interface ImportRequest extends FolderGrant { files: string[]; relink?: string; search?: string[]; expiresAt: number }
type PermissionRequest = ImportRequest | {
  id: string; projectId: string; projectName: string; expiresAt: number; preferences: MediaPreferencePrompt;
};
interface Access { pending: PermissionRequest[]; grants: FolderGrant[] }
type Decision = "deny" | "once" | "folder";
const route = "/media-import-access";

const Folders = createContext<{
  grants: FolderGrant[];
  error: string;
  refresh(): void;
  revoke(id: string): Promise<void>;
} | null>(null);

/** The socket only signals a change. The local desktop session reads the current requests and decides by id. */
export function MediaImportAccess({ children }: { children: ReactNode }) {
  const [access, setAccess] = useState<Access>({ pending: [], grants: [] });
  const [error, setError] = useState("");
  const read = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    void localRequest<Access>("GET", route, undefined, { signal: controller.signal, cache: "no-store" }).then(next => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(next?.pending) || !Array.isArray(next?.grants)) throw new Error("Couldn’t read import access.");
      setAccess(next);
      setError("");
    }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
  }, []);
  useEffect(() => {
    if (!IS_DESKTOP || IS_MOCK) return;
    window.addEventListener("scarlet:media-import-access", refresh);
    refresh();
    return () => {
      read.current?.abort();
      window.removeEventListener("scarlet:media-import-access", refresh);
    };
  }, [refresh]);

  // Sleep, disconnection and a canceled tool call can all outlive the prompt. A late click never decides another one.
  const request = access.pending.find(item => item.expiresAt > Date.now());
  useEffect(() => {
    if (!request) return;
    const timer = window.setTimeout(() => {
      setAccess(current => ({ ...current, pending: current.pending.filter(p => p.id !== request.id) }));
      refresh();
    }, Math.max(0, request.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [request, refresh]);

  const decide = async (item: PermissionRequest, decision: Decision) => {
    try {
      if (item.expiresAt > Date.now()) {
        await trackSave(localRequest("POST", route + "/requests/" + encodeURIComponent(item.id), { decision }));
      }
      setAccess(current => ({ ...current, pending: current.pending.filter(p => p.id !== item.id) }));
    } finally { refresh(); }
  };
  const revoke = async (id: string) => {
    await trackSave(localRequest("DELETE", route + "/grants/" + encodeURIComponent(id)));
    setAccess(current => ({ ...current, grants: current.grants.filter(grant => grant.id !== id) }));
    refresh();
  };

  return <Folders.Provider value={{ grants: access.grants, error, refresh, revoke }}>
    {children}
    {request && <ImportPermission key={request.id} request={request} decide={decide} />}
  </Folders.Provider>;
}

function ImportPermission({ request, decide }: {
  request: PermissionRequest;
  decide(request: PermissionRequest, decision: Decision): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const search = "preferences" in request ? undefined : request.search;
  const answer = async (decision: Decision) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await decide(request, decision); }
    catch (e) { setError(errorMessage(e)); setBusy(false); }
  };
  return <DialogSurface onDismiss={() => void answer("deny")} focusSelf aria-labelledby="import-permission-heading"
    aria-describedby="import-permission-detail" className="studio-dialog fixed inset-0 m-auto card text-fg shadow-2xl w-[calc(100%-2rem)] max-w-[464px] max-h-[90dvh] flex flex-col backdrop:bg-black/60">
    <div className="overflow-y-auto p-5 space-y-4 [overflow-wrap:anywhere]">
      <h2 id="import-permission-heading" className="flex items-center gap-2.5 text-[18px] font-semibold">
        <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" className="text-warn" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
          <path d="M10 1.5 17 4v5.5c0 4.5-3.2 7.2-7 9-3.8-1.8-7-4.5-7-9V4z" />
          <rect x="7.5" y="9" width="5" height="4" rx=".75" /><path d="M8.5 9V7.5a1.5 1.5 0 0 1 3 0V9" />
        </svg>{"preferences" in request ? "Change media preferences?" : request.destination ? "Allow this transfer?" : search ? "Allow this media search?" : request.relink ? "Allow this relink?" : "Allow this import?"}
      </h2>
      <div id="import-permission-detail" className="space-y-3 text-[13px] text-muted">
        {"preferences" in request ? <>
          <p>An external tool working on <bdi className="font-medium text-fg">{visibleName(request.projectName)}</bdi> wants to change your settings for <strong className="text-fg">all projects on this computer</strong>.</p>
          <dl className="divide-y divide-line rounded-lg border border-line px-3">
            {request.preferences.changes.map(change => <div key={change.label} className="py-2.5">
              <dt className="text-fg font-medium">{change.label}</dt>
              <dd className="mt-0.5"><bdi>{visibleName(change.before)}</bdi> → <bdi className="text-fg">{visibleName(change.after)}</bdi></dd>
            </div>)}
          </dl>
          {request.preferences.cloudTranscription && <p className="text-warn">Audio will be sent to OpenAI for transcription.</p>}
          <p>These settings stay in effect until you change them. Future requests will ask again.</p>
        </> : <>
        {request.destination ? <p>An external tool wants to send {request.files.length === 1 ? "this file" : "these files"} to <bdi className="font-medium text-fg">{visibleName(request.projectName)}</bdi> on <bdi className="font-medium text-fg">{visibleName(request.destination)}</bdi>.</p> :
          search ? <p>For this request, Scarlet can search this folder and import media matching any term below into <bdi className="font-medium text-fg">{visibleName(request.projectName)}</bdi>.</p> :
          request.relink ? <p>An external agent wants to relink <bdi className="font-medium text-fg">{visibleName(request.relink)}</bdi> in <bdi className="font-medium text-fg">{visibleName(request.projectName)}</bdi> to this file.</p> :
          <p>An external agent wants to add {request.files.length === 1 ? "a file" : "files"} to <bdi className="font-medium text-fg">{visibleName(request.projectName)}</bdi>.</p>}
        <div className="rounded-[10px] border border-line bg-white/[.03] p-3 flex gap-3 items-center">
          <span className="text-accent-soft shrink-0"><Icon name={search ? "search" : attachmentIcon(attachmentKind(request.files[0] ?? ""))} size={22} /></span>
          <div className="select-text min-w-0">
            {(search ?? request.files).map((name, index) => <bdi className="block text-fg font-medium whitespace-pre-wrap" key={index}>{visibleName(name)}</bdi>)}
            <code dir="ltr" className="block mt-1 text-xs whitespace-pre-wrap">{visibleName(request.folder)}</code>
          </div>
        </div>
        {search ? <>
          <p>Your model will see the names, sizes and dates of matching files. Subfolders stay private.</p>
          <p className="text-xs text-dim">The search ignores capitalization and separators in filenames.</p>
        </> : <>
          <p>{request.destination ? "Folder access lets external tools send any file in this folder to this project on that computer." :
            "Folder access lets external agents on this computer import and relink media from this folder into this project."} Subfolders stay private.</p>
          <p className="text-xs text-dim">Revoke folder access in <span className="font-medium text-muted">Settings › Media</span>.</p>
        </>}
        </>}
      </div>
      <InlineError>{error}</InlineError>
    </div>
    <div className="flex flex-wrap shrink-0 items-center gap-2 px-5 py-3.5 border-t border-line">
      <button type="button" className="btn-quiet mr-auto" disabled={busy} onClick={() => void answer("deny")}>Deny</button>
      {!("preferences" in request) && !search && <button type="button" className="btn-ghost" disabled={busy} onClick={() => void answer("folder")}>Allow folder for this project</button>}
      <button type="button" className="btn-primary" disabled={busy} onClick={() => void answer("once")}>{"preferences" in request ? "Apply changes" : "Allow once"}</button>
    </div>
  </DialogSurface>;
}

function useImportFolders() {
  const access = useContext(Folders);
  return access && (access.grants.length || access.error) ? access : null;
}

export function useHasImportFolders() {
  return !!useImportFolders();
}

/** These permissions are local to this computer, independent of shared video folders and the open project. */
export function MediaImportFolders() {
  const access = useImportFolders();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!access) return null;
  const revoke = async (id: string) => {
    setBusy(true);
    setError("");
    try { await access.revoke(id); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  return <section className="card transcription-preferences" aria-labelledby="import-folder-heading">
    <div className="transcription-header">
      <div className="transcription-heading">
        <span className="transcription-glyph"><Icon name="folder" size={20} /></span>
        <div>
          <h2 id="import-folder-heading">Import access</h2>
          <p>External tools can use these folders for the projects and computers shown. Revoking access keeps existing media.</p>
        </div>
      </div>
    </div>
    <div className="video-folders-list">
      {access.grants.map(grant => <div key={grant.id} className="video-folder-row">
        <div id={"import-folder-" + grant.id} className="video-folder-info [overflow-wrap:anywhere]">
          <bdi className="font-medium">{visibleName(grant.projectName)}</bdi>
          {grant.destination && <> on <bdi className="font-medium">{visibleName(grant.destination)}</bdi></>}
          <small><code dir="ltr" className="whitespace-pre-wrap">{visibleName(grant.folder)}</code></small>
        </div>
        <button type="button" className="btn-ghost video-folder-action" aria-describedby={"import-folder-" + grant.id} disabled={busy} onClick={() => void revoke(grant.id)}>Revoke access</button>
      </div>)}
      <InlineError>{error || access.error}</InlineError>
      {access.error && <button type="button" className="btn-quiet" onClick={access.refresh}>Retry</button>}
    </div>
  </section>;
}
