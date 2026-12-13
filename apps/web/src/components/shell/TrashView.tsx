import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceIdentity, TrashedProject } from "@scarlet/shared";
import { clientForDevice, errorMessage, localApi } from "../../lib/client";
import { fmtBytes, plural, trashedLine } from "../../lib/format";
import { useProjectStore } from "../../stores/project";
import { projectRestored } from "../../stores/libraryTrash";
import { desktop } from "../../lib/desktop";
import { invalidateStorageScan } from "../../lib/storage";
import { ComputerIcon } from "../ui/ComputerIcon";
import { DotList, EmptyState, InlineError, Spinner } from "../ui/primitives";
import { EmptyTrashDialog, formatTrashTotal, type EmptyTrashItem, type EmptyTrashSize } from "./EmptyTrashDialog";

/** A project in the Trash, and the computer whose Trash it is in (none: this one). */
export type TrashItem = TrashedProject & { device?: DeviceIdentity };
const trashKey = (p: TrashItem) => `${p.device?.id ?? ""}/${p.id}`;
const clientFor = (p: TrashItem) => (p.device ? clientForDevice(p.device.id) : localApi());

const TRASH_CHANGED = "scarlet:trash";
/**
 * A project went to the Trash or came out of it. The library's count can't say so at once for a project on another
 * computer, whose list here is a copy read again every few seconds, so the Trash is read again now.
 */
export const trashChanged = () => window.dispatchEvent(new Event(TRASH_CHANGED));

/**
 * Reads deleted projects across this computer and any online linked computers, and measures disk sizes only while
 * the Trash view is active.
 */
export function useTrash({ others = [], libraryCount = 0, active = false }: {
  others?: DeviceIdentity[]; libraryCount?: number; active?: boolean;
} = {}) {
  const projectCount = useProjectStore((s) => s.list.length);
  const [items, setItems] = useState<TrashItem[]>([]);
  const [localSizes, setLocalSizes] = useState<Record<string, EmptyTrashSize>>({});
  const [measuringLocal, setMeasuringLocal] = useState(false);
  const [measuringRemote, setMeasuringRemote] = useState(false);

  // Moving several projects to Trash reads it again after each one, and the answers can come back in any order. Only
  // the newest read may set the list: an older one, finished last, used to leave out the projects moved after it.
  // A computer whose Trash couldn't be read this time keeps what it last said, so its projects don't blink out.
  const latest = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const othersRef = useRef(others);
  othersRef.current = others;
  const othersKey = others.map((d) => d.id).join();

  const refresh = useCallback((withRemoteSizes = activeRef.current) => {
    const read = ++latest.current;
    const remoteDevices = othersRef.current;
    const computers: Array<DeviceIdentity | undefined> = [undefined, ...remoteDevices];
    if (withRemoteSizes && remoteDevices.length > 0) setMeasuringRemote(true);
    return Promise.all(
      computers.map((device) => {
        const client = device ? clientForDevice(device.id) : localApi();
        const request = device && withRemoteSizes ? client.trash({ sizes: true }) : client.trash();
        return request
          .then((r) => r.projects.map((p) => ({ ...p, ...(device && { device }) })))
          .catch(() => itemsRef.current.filter((p) => p.device?.id === device?.id));
      }),
    ).then((lists) => {
      if (read !== latest.current) return;
      setItems(lists.flat().sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)));
      setMeasuringRemote(false);
    });
  }, []);

  // A project trashed on another computer leaves that computer's list, not this one's: the library's count of every
  // computer's projects says when to read the Trash again.
  useEffect(() => {
    void refresh(activeRef.current);
  }, [projectCount, libraryCount, othersKey, refresh]);

  // Opening the Trash tab fetches remote sizes; leaving clears the remote measuring indicator.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) void refresh(true);
    else if (!active) setMeasuringRemote(false);
    wasActive.current = active;
  }, [active, refresh]);

  useEffect(() => {
    const changed = () => void refresh(activeRef.current);
    window.addEventListener(TRASH_CHANGED, changed);
    return () => window.removeEventListener(TRASH_CHANGED, changed);
  }, [refresh]);

  // Measure local trashed project folders while Trash is open (exact APFS private size via desktop bridge on macOS,
  // falling back to the local engine's `/trash?sizes=1` when outside the desktop shell).
  const localItems = items.filter((p) => !p.device);
  const localTrashedKey = localItems.map((p) => `${p.id} ${p.deletedAt}`).join();
  useEffect(() => {
    setLocalSizes({});
    if (!active || !localItems.length) {
      setMeasuringLocal(false);
      return;
    }
    let stale = false;
    setMeasuringLocal(true);
    desktop
      .measureProjectStorage(localItems.map(({ id, deletedAt }) => ({ id, deletedAt, segments: [] })))
      .then((sizes) => {
        if (stale) return;
        const next: Record<string, EmptyTrashSize> = {};
        for (const [id, size] of Object.entries(sizes)) {
          next[id] = { bytes: size.bytes, estimated: size.estimated };
        }
        setLocalSizes(next);
      })
      .catch(() =>
        localApi()
          .trash({ sizes: true })
          .then((r) => {
            if (stale) return;
            const next: Record<string, EmptyTrashSize> = {};
            for (const p of r.projects) {
              if (p.bytes !== undefined) next[p.id] = { bytes: p.bytes, estimated: p.estimated };
            }
            setLocalSizes(next);
          })
          .catch(() => undefined),
      )
      .finally(() => {
        if (!stale) setMeasuringLocal(false);
      });
    return () => {
      stale = true;
    };
  }, [active, localTrashedKey]);

  return {
    items,
    localSizes,
    measuring: measuringLocal || measuringRemote,
    refresh,
  };
}

/**
 * Inline Trash tab on the Projects page. Deleted projects stay here for 30 days and can be restored with everything
 * in them, or permanently emptied.
 */
export function TrashView({
  items,
  here,
  localSizes,
  measuring,
  filterDevice = "all",
  onShowAllDevices,
  onChange,
  onEmpty,
  refresh,
}: {
  items: TrashItem[];
  here?: DeviceIdentity;
  localSizes: Record<string, EmptyTrashSize>;
  measuring: boolean;
  filterDevice?: string;
  onShowAllDevices?: () => void;
  onChange?: () => void;
  onEmpty?: () => void;
  refresh: (withRemoteSizes?: boolean) => Promise<void>;
}) {
  const loadList = useProjectStore((s) => s.loadList);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [emptying, setEmptying] = useState(false);

  const visibleItems = filterDevice === "all"
    ? items
    : items.filter((p) => (p.device?.id ?? "local") === filterDevice);

  if (!visibleItems.length) {
    if (filterDevice !== "all" && items.length > 0 && onShowAllDevices) {
      return (
        <EmptyState
          title="No trashed projects on this device"
          action={<button type="button" className="btn-ghost" onClick={onShowAllDevices}>Show all devices</button>}
        />
      );
    }
    return (
      <EmptyState
        title="Trash is empty"
        action={onEmpty && <button type="button" className="btn-ghost" onClick={onEmpty}>View active projects</button>}
      />
    );
  }

  const anyRemote = items.some((p) => Boolean(p.device));
  const computerOf = (p: TrashItem): DeviceIdentity | undefined =>
    p.device ?? here ?? (anyRemote ? { id: "local", name: "This computer" } : undefined);
  const sizeOf = (p: TrashItem): EmptyTrashSize | undefined => {
    if (!p.device && localSizes[p.id]) return localSizes[p.id];
    return p.bytes !== undefined ? { bytes: p.bytes, estimated: p.estimated } : undefined;
  };
  const emptyItems: EmptyTrashItem[] = visibleItems.map((p) => ({
    key: trashKey(p),
    name: p.name,
    updatedAt: p.updatedAt,
    deletedAt: p.deletedAt,
    device: computerOf(p),
    size: sizeOf(p),
    busy: p.busy,
  }));
  const total = formatTrashTotal(emptyItems.map((p) => p.size), measuring);

  return (
    <section className="library-trash" aria-label="Trash">
      <div className="library-trash-bar">
        <span className="library-trash-note">
          Projects stay in Trash for 30 days before permanent deletion · {plural(visibleItems.length, "project")}
          {measuring && !total ? " · Calculating…" : total ? ` · ${total.label}` : ""}
        </span>
        <button
          type="button"
          className="btn-ghost shrink-0"
          disabled={busy !== null}
          onClick={() => { setError(""); setEmptying(true); }}
        >
          Empty Trash
        </button>
      </div>
      <ul className="library-trash-list">
        {visibleItems.map((p) => {
          const computer = computerOf(p);
          const size = sizeOf(p);
          return (
            <li key={trashKey(p)} className="library-trash-row">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate font-medium text-fg" title={p.name}>{p.name}</span>
                  {p.busy && <span className="empty-trash-busy">Active jobs</span>}
                </div>
                <div className="trash-row-meta">
                  <DotList items={[
                    computer && (
                      <span key="device" className="empty-trash-device" title={computer.name}>
                        <ComputerIcon device={computer} size={12} />
                        <span className="empty-trash-device-name">{computer.name}</span>
                      </span>
                    ),
                    ...trashedLine(p.deletedAt, p.purgeAt).split(" · "),
                  ]} />
                </div>
              </div>
              {size !== undefined && (
                <span className="trash-row-size">
                  {size.estimated ? "≈ " : ""}{fmtBytes(size.bytes)}
                </span>
              )}
              <button
                type="button"
                className="btn-ghost shrink-0"
                // One restore at a time: a second one's spinner would stop when the first finished.
                disabled={busy !== null}
                onClick={async () => {
                  setError("");
                  setBusy(trashKey(p));
                  try {
                    await clientFor(p).restoreProject(p.id);
                    projectRestored(p);
                    onChange?.();
                    const willBeEmpty = items.length <= 1;
                    await Promise.all([refresh(!willBeEmpty), loadList()]);
                    if (willBeEmpty) onEmpty?.();
                  } catch (e) {
                    setError(errorMessage(e));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === trashKey(p) && <Spinner className="size-3" />} Restore
              </button>
            </li>
          );
        })}
      </ul>
      <InlineError>{error}</InlineError>
      {/* The engine refuses the whole selection if a project was restored (or is busy without force), so nothing is half-deleted. */}
      <EmptyTrashDialog
        open={emptying}
        items={emptyItems}
        measuring={measuring}
        onClose={() => setEmptying(false)}
        onConfirm={async ({ force }) => {
          const emptyingAll = visibleItems.length >= items.length;
          try {
            // Each computer empties its own Trash. One that fails says so; the others are emptied all the same.
            const byComputer = new Map<string, TrashItem[]>();
            for (const p of visibleItems) byComputer.set(p.device?.id ?? "", [...(byComputer.get(p.device?.id ?? "") ?? []), p]);
            const results = await Promise.allSettled([...byComputer.values()].map((list) =>
              clientFor(list[0]!).cleanStorage({
                kind: "trash",
                projects: list.map(({ id, deletedAt }) => ({ id, deletedAt })),
                ...(force && { force: true }),
              })));
            const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
            if (failed) throw failed.reason;
            if (emptyingAll) onEmpty?.();
          } finally {
            invalidateStorageScan();
            await refresh(!emptyingAll);
          }
        }}
      />
    </section>
  );
}
