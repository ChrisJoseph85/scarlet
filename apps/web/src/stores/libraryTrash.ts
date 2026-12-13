import { create } from "zustand";
import { tabKey } from "./projectTabs";

// The menu and selection bar can both act on a project, even across library view changes.
// Keep a successful remote move hidden until the linked computer's catalog catches up.
type Move = "moving" | "moved" | { error: string };
export const useLibraryTrash = create<{ moves: ReadonlyMap<string, Move> }>(() => ({ moves: new Map() }));

export function setTrashMove(key: string, state?: Move) {
  const moves = new Map(useLibraryTrash.getState().moves);
  if (state) moves.set(key, state);
  else moves.delete(key);
  useLibraryTrash.setState({ moves });
}

export function projectRestored(project: { id: string; device?: { id: string } }) {
  const key = tabKey(project.id, project.device?.id);
  if (useLibraryTrash.getState().moves.get(key) === "moved") setTrashMove(key);
}
