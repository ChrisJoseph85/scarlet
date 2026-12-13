import { PageCovered } from "../../lib/pageVisibility";
import { useContext, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { DeviceIdentity } from "@scarlet/shared";
import { clientForDevice, errorMessage, localApi } from "../../lib/client";
import { rememberedDevice } from "../../lib/deviceScope";
import { isEditableTarget } from "../../lib/hotkeys";
import { plural } from "../../lib/format";
import { Icon, Spinner } from "../ui/primitives";
import { trashChanged } from "./TrashView";
import { projectRestored } from "../../stores/libraryTrash";

/** A project just moved to the Trash, and the computer it lives on (none: this one). */
export interface TrashedNow { id: string; name: string; device?: DeviceIdentity }

interface TrashMove {
  projects: TrashedNow[];
  at: number;
  busy?: boolean;
  error?: string;
}

const SHOW_MS = 8000;
const REMOTE_MOVE = "scarlet.trashUndo";

/** Returning from a linked computer reloads the window. Carry its move across that one reload only. */
function pendingRemoteMove(): TrashMove | null {
  try {
    const saved = sessionStorage.getItem(REMOTE_MOVE);
    if (!saved) return null;
    sessionStorage.removeItem(REMOTE_MOVE);
    const { id, name, device, at } = JSON.parse(saved);
    if (typeof id !== "string" || !id || typeof name !== "string" ||
        typeof device !== "string" || !/^[a-f0-9-]{36}$/.test(device) ||
        !Number.isFinite(at) || at > Date.now() || Date.now() - at >= SHOW_MS) return null;
    return { projects: [{ id, name, device: rememberedDevice(device) }], at };
  } catch { return null; }
}

export const useTrashUndo = create<{ last: TrashMove | null }>(() => ({ last: pendingRemoteMove() }));

export function announceTrashed(projects: TrashedNow[]) {
  if (projects.length) useTrashUndo.setState({ last: { projects, at: Date.now() } });
}

export function announceProjectTrashed(id: string, name: string, device: string) {
  if (!device) return announceTrashed([{ id, name }]);
  try {
    sessionStorage.setItem(REMOTE_MOVE, JSON.stringify({ id, name, device, at: Date.now() }));
  } catch { /* The project can still be restored from Trash if session storage is unavailable. */ }
}

// An earlier request or timer may finish after another move or a dismissal.
function replaceMove(previous: TrashMove, last: TrashMove | null) {
  useTrashUndo.setState(state => state.last === previous ? { last } : state);
}

/**
 * The note that rises at the foot of the library after a move to the Trash: what went, and Undo. It goes by itself
 * after a few seconds, waiting while the pointer or keyboard is on it; ⌘Z (Ctrl+Z) takes the move back too.
 */
export function TrashUndoNote({ onRestored }: { onRestored: () => void }) {
  const last = useTrashUndo(s => s.last);
  return last && <MoveNote last={last} onRestored={onRestored} />;
}

function MoveNote({ last, onRestored }: { last: TrashMove; onRestored: () => void }) {
  const { busy, error, projects } = last;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;

  useEffect(() => {
    if (held || busy || error) return;
    const timer = window.setTimeout(() => replaceMove(last, null), Math.max(0, SHOW_MS - (Date.now() - last.at)));
    return () => window.clearTimeout(timer);
  }, [last, held, busy, error]);

  async function undo() {
    if (busy || useTrashUndo.getState().last !== last) return;
    const restoring = { projects, at: last.at, busy: true };
    replaceMove(last, restoring);
    const failed: TrashedNow[] = [];
    const errors: string[] = [];
    for (const p of projects) {
      try {
        await (p.device ? clientForDevice(p.device.id) : localApi()).restoreProject(p.id);
        projectRestored(p);
      } catch (e) {
        failed.push(p);
        errors.push(projects.length > 1 ? `${p.name}: ${errorMessage(e)}` : errorMessage(e));
      }
    }
    replaceMove(restoring, failed.length ? { projects: failed, at: Date.now(), error: errors.join(" · ") } : null);
    onRestored();
    trashChanged();
  }
  const undoRef = useRef(undo);
  undoRef.current = undo;

  const covered = useContext(PageCovered);
  useEffect(() => {
    if (covered) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.shiftKey || e.altKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      if (isEditableTarget(e.target) || document.querySelector('dialog[open], [role="dialog"]')) return;
      e.preventDefault();
      void undoRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [last, covered]);

  if (!held && !busy && !error && Date.now() - last.at >= SHOW_MS) return null;
  const what = projects.length === 1 && projects[0] ? `“${projects[0].name}”` : plural(projects.length, "project");
  return (
    <div className="trash-undo-note" role="status" aria-live="polite"
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <span className="trash-undo-text">
        {error ? <>Couldn’t restore {what}: {error}</> : <><span className="trash-undo-name">{what}</span> moved to Trash</>}
      </span>
      <button type="button" className="trash-undo-action" disabled={busy} onClick={() => void undo()} title="Undo (⌘Z)">
        {busy ? <Spinner className="size-3" /> : error ? "Try again" : "Undo"}
      </button>
      <button type="button" className="trash-undo-close" aria-label="Dismiss" title="Dismiss" onClick={() => replaceMove(last, null)}>
        <Icon name="x" size={13} />
      </button>
    </div>
  );
}
