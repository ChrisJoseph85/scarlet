import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceIdentity, DeviceProjects, FileSend, LinkedDevicesView, ProjectMove } from "@scarlet/shared";
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { errorMessage, IS_DESKTOP, IS_MOCK, localApi, loggedFetch } from "./client";
import { clearRememberedLocalDevice, rememberDevice, rememberedDevice, rememberedLocalDevice, rememberLocalDevice } from "./deviceScope";

const CACHE_KEY = "scarlet.devices.cache.v1";
const CACHE_TTL_MS = 5 * 60_000;

interface CachedDevices {
  view: LinkedDevicesView | null;
  peers: DeviceProjects[];
  at: number;
}

let memoryCache: CachedDevices | null = null;
let localDevice: DeviceIdentity | null = null;
let localDeviceLoaded = false;
let localDeviceRequest: Promise<void> | null = null;
const cacheListeners = new Set<() => void>();

function notifyCacheListeners() {
  for (const listener of cacheListeners) listener();
}

function readCache(): CachedDevices {
  const now = Date.now();
  if (memoryCache && now - memoryCache.at < CACHE_TTL_MS) return memoryCache;
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CachedDevices>;
      if (typeof parsed.at === "number" && now - parsed.at < CACHE_TTL_MS) {
        memoryCache = {
          view: parsed.view ?? null,
          peers: Array.isArray(parsed.peers) ? parsed.peers : [],
          at: parsed.at,
        };
        return memoryCache;
      }
    }
  } catch { /* sessionStorage is optional. */ }
  return { view: null, peers: [], at: 0 };
}

/** Device labels for menus in an open project use the list already fetched by the workspace. */
export function cachedComputer(id?: string): Pick<DeviceIdentity, "name" | "kind"> {
  const view = readCache().view;
  if (id) return view?.peers.find(peer => peer.id === id) ?? rememberedDevice(id);
  return view?.device ?? localDevice ?? rememberedLocalDevice() ?? { name: "This device" };
}

// A poll normally returns identical JSON. Keep that part of the previous snapshot
// so a device heartbeat doesn't redraw every project, skill or style on screen.
function unchanged<T>(before: T, incoming: T | undefined): T {
  return incoming === undefined || before === incoming || JSON.stringify(before) === JSON.stringify(incoming) ? before : incoming;
}

function storeLocalDevice(device: DeviceIdentity | undefined, notify: boolean): boolean {
  if (!device?.name) return false;
  localDeviceLoaded = true;
  rememberLocalDevice(device);
  const next = unchanged(localDevice, device);
  if (next === localDevice) return false;
  localDevice = next;
  if (notify) notifyCacheListeners();
  return true;
}

/** Record this computer's identity from lightweight endpoints so its icon and name never wait on Tailscale. */
export function rememberLocalComputer(device: DeviceIdentity | undefined) {
  storeLocalDevice(device, true);
}

function writeCache({ view, peers }: { view?: LinkedDevicesView; peers?: DeviceProjects[] }) {
  const prev = readCache();
  const nextView = view ?? prev.view;
  const localChanged = view ? storeLocalDevice(view.device, false) : false;
  // A revoked computer must leave Projects immediately, even if the catalog is stale or unavailable.
  const catalog = peers ?? prev.peers;
  const visible = nextView
    ? (() => {
        const linked = new Set(nextView.peers.map(peer => peer.id));
        return catalog.filter(group => linked.has(group.id));
      })()
    : catalog;
  const next: CachedDevices = {
    view: unchanged(prev.view, nextView ?? undefined),
    peers: unchanged(prev.peers, visible.length === catalog.length ? catalog : visible),
    at: Date.now(),
  };
  memoryCache = next;
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(next)); } catch { /* sessionStorage is optional. */ }
  if (localChanged || next.view !== prev.view || next.peers !== prev.peers) {
    notifyCacheListeners();
  }
}

// A confirmed Trash supersedes any catalog read started before the other computer replied.
// Remove the project from the saved snapshot too, so reopening Projects can't bring it back.
let catalogRevision = 0;
export function removeCachedProject(device: string, project: string) {
  catalogRevision++;
  const { peers } = readCache();
  if (!peers.some(peer => peer.id === device && peer.projects.some(p => p.id === project))) return;
  writeCache({ peers: peers.map(peer => peer.id === device
    ? { ...peer, projects: peer.projects.filter(p => p.id !== project) }
    : peer) });
}

export function clearDeviceCache() {
  memoryCache = null;
  localDevice = null;
  localDeviceLoaded = false;
  localDeviceRequest = null;
  clearRememberedLocalDevice();
  try { sessionStorage.removeItem(CACHE_KEY); } catch { /* sessionStorage is optional. */ }
}

export async function deviceCall<T>(path:string, method="GET", body?:unknown):Promise<T> {
  const cx=localApi();
  const r=await loggedFetch(cx.url("/devices"+path), {method, headers:{
    authorization:"Bearer "+cx.token,...(body!==undefined&&{"content-type":"application/json"})},body:body===undefined?undefined:JSON.stringify(body)});
  const reply=r.status === 204 ? undefined : await r.json();
  if (!r.ok) throw new ScarletApiError(r.status, reply?.error?.code ?? "device_error", reply?.error?.message || "Couldn’t reach the device.");
  return reply as T;
}
export const devicesAvailable = IS_DESKTOP && !IS_MOCK;

/**
 * Reconnect to one of the editor's other computers (every one, with no id): the engine tries it now, brings this
 * computer's own link back up if it dropped, and says where to sign in again if this computer's key expired. Every
 * list of computers and their projects looks again straight after.
 */
export async function reconnectDevice(id?: string) {
  try {
    const view = await deviceCall<LinkedDevicesView>("/reconnect", "POST", id ? { id } : {});
    writeCache({ view });
    return view;
  }
  finally { window.dispatchEvent(new Event("scarlet:device-change")); }
}

/** Decisions belong to this computer, even when Settings is open over a remote project. */
export async function setTailnetPeerApproval(id: string, approved: boolean) {
  try {
    const view = await deviceCall<LinkedDevicesView>("/tailnet-peers", "PUT", { id, approved });
    writeCache({ view });
  } finally {
    window.dispatchEvent(new Event("scarlet:device-change"));
  }
}

function isReconnecting(view: LinkedDevicesView | null, peers: DeviceProjects[]): boolean {
  if (view?.state === "starting" || view?.state === "signingIn") return true;
  if (view?.librarySync?.syncing) return true;
  if (view?.peers.some(p => p.status === "reconnecting")) return true;
  if (peers.some(p => p.status === "reconnecting")) return true;
  return false;
}

// Keep the first retry prompt, then back off until the next successful read.
function pollDelay(interval: number, failures: number) {
  return Math.min(60_000, interval * 2 ** Math.max(0, failures - 1));
}

// The shell also sends device-change during a reconnect. Refresh just once for both notifications.
function onDeviceRefresh(refresh: (automatic: boolean) => void) {
  let pending: "automatic" | "manual" | undefined;
  const wake = (event: Event) => {
    // Heartbeats can continue even when requests keep failing. A manual refresh always takes priority.
    const automatic = event instanceof CustomEvent && event.detail === "devices.updated";
    if (pending) {
      if (!automatic) pending = "manual";
      return;
    }
    pending = automatic ? "automatic" : "manual";
    queueMicrotask(() => {
      const reason = pending;
      pending = undefined;
      if (reason) refresh(reason === "automatic");
    });
  };
  window.addEventListener("scarlet:device-change", wake);
  window.addEventListener("scarlet:reconnected", wake);
  return () => {
    pending = undefined;
    window.removeEventListener("scarlet:device-change", wake);
    window.removeEventListener("scarlet:reconnected", wake);
  };
}

// A page and its open panels follow the same computers. Share the timer and request
// until the last reader leaves. Only catalog readers also ask for projects.
type ReportError = (message: string) => void;
const polls = new Map<boolean, ReturnType<typeof pollDevices>>();

function pollDevices(catalog: boolean) {
  const readers = new Set<ReportError>();
  let timer: number | undefined;
  let viewBusy = false, viewQueued = false, viewQueuedForce = false;
  let catalogBusy = false, catalogQueued = false, catalogQueuedForce = false;
  let error = "";
  let failures = 0, catalogFailures = 0, retryCatalogAt = 0;
  let unsubscribe: (() => void) | undefined;

  function schedule() {
    if (!readers.size || viewBusy) return;
    window.clearTimeout(timer);
    const { view, peers } = readCache();
    const fast = isReconnecting(view, catalog ? peers : []);
    timer = window.setTimeout(() => void load(false), pollDelay(fast ? 1500 : catalog ? 10000 : 5000, failures));
  }

  async function loadView() {
    if (!readers.size) return;
    if (viewBusy) { viewQueued = true; return; }
    viewBusy = true;
    const previousError = error;
    window.clearTimeout(timer);
    try {
      const view = await deviceCall<LinkedDevicesView>("");
      view.peers.forEach(rememberDevice);
      // A reconnect or device-change supersedes this snapshot and asks for a fresh one.
      if (!readers.size || viewQueued) {
        storeLocalDevice(view.device, true);
        return;
      }
      writeCache({ view });
      failures = 0;
      error = "";
    } catch (e) {
      if (!viewQueued) {
        failures++;
        error = errorMessage(e);
      }
    } finally {
      viewBusy = false;
      if (error !== previousError) for (const report of readers) report(error);
      if (readers.size) {
        if (viewQueued) {
          const force = viewQueuedForce;
          viewQueued = false;
          viewQueuedForce = false;
          catalogQueued = false;
          catalogQueuedForce = false;
          void load(force);
        } else {
          schedule();
        }
      }
    }
  }

  async function loadCatalog(force: boolean) {
    if (!catalog || !readers.size) return;
    // A failed catalog alone should not slow down healthy device status checks.
    if (!force && Date.now() < retryCatalogAt) return;
    if (catalogBusy) {
      catalogQueued = true;
      if (force) catalogQueuedForce = true;
      return;
    }
    catalogBusy = true;
    const revision = catalogRevision;
    try {
      const projects = await deviceCall<{ devices: DeviceProjects[] }>("/projects?cached=1").catch(() => null);
      if (!readers.size || catalogQueued || revision !== catalogRevision) return;
      const peers = Array.isArray(projects?.devices) ? projects.devices : undefined;
      if (peers) writeCache({ peers });
      catalogFailures = peers ? 0 : catalogFailures + 1;
      retryCatalogAt = catalogFailures ? Date.now() + pollDelay(10_000, catalogFailures) : 0;
    } finally {
      catalogBusy = false;
      if (readers.size && catalogQueued) {
        const queuedForce = catalogQueuedForce;
        catalogQueued = false;
        catalogQueuedForce = false;
        void loadCatalog(queuedForce);
      } else if (readers.size) {
        schedule();
      }
    }
  }

  function load(force = true) {
    if (!readers.size) return;
    // Let a slow catalog fetch keep running without blocking fresh `/devices` updates on device-change.
    if (viewBusy) {
      viewQueued = true;
      if (force) viewQueuedForce = true;
      if (catalog) {
        catalogQueued = true;
        if (force) catalogQueuedForce = true;
      }
      return;
    }
    void loadView();
    if (catalog) void loadCatalog(force);
  }

  return {
    load,
    subscribe(report: ReportError) {
      readers.add(report);
      report(error);
      if (readers.size === 1) {
        unsubscribe = onDeviceRefresh(automatic => {
          if (!automatic || (!failures && !viewBusy)) void load(!automatic);
        });
        void load();
      }
      return () => {
        readers.delete(report);
        if (readers.size) return;
        window.clearTimeout(timer);
        unsubscribe?.();
        polls.delete(catalog);
      };
    },
  };
}

export function useDeviceList(catalog = false) {
  const initial = devicesAvailable ? readCache() : { view: null, peers: [], at: 0 };
  const [view, setView] = useState(initial.view);
  const [peers, setPeers] = useState<DeviceProjects[]>(catalog ? initial.peers : []);
  const [error, setError] = useState("");
  const refresh = useCallback(() => { void polls.get(catalog)?.load(); }, [catalog]);

  useEffect(() => {
    if (!devicesAvailable) return;
    const sync = () => {
      const cached = readCache();
      setView(cached.view);
      if (catalog) setPeers(cached.peers);
    };
    cacheListeners.add(sync);
    // Another reader may have published a snapshot between render and subscription.
    sync();
    let poll = polls.get(catalog);
    if (!poll) polls.set(catalog, poll = pollDevices(catalog));
    const unsubscribe = poll.subscribe(setError);
    return () => { cacheListeners.delete(sync); unsubscribe(); };
  }, [catalog]);
  return { view, peers, refresh, error };
}

/** Reactive identity of this computer (name and hardware kind), loading immediately via /devices/self when needed. */
export function useLocalComputer(): Pick<DeviceIdentity, "name" | "kind"> {
  const [device, setDevice] = useState<Pick<DeviceIdentity, "name" | "kind">>(() => cachedComputer());
  useEffect(() => {
    const sync = () => setDevice(prev => unchanged(prev, cachedComputer()));
    cacheListeners.add(sync);
    sync();
    if (devicesAvailable && !localDeviceLoaded && !readCache().view?.device) {
      localDeviceRequest ??= deviceCall<DeviceIdentity>("/self")
        .then(found => { storeLocalDevice(found, true); })
        .catch(() => {})
        .finally(() => { localDeviceRequest = null; });
    }
    return () => { cacheListeners.delete(sync); };
  }, []);
  return device;
}

// The workspace, header and drawer share one poll, including during a fast transfer.
type SendReader = (sends: FileSend[], ended: boolean) => void;
const sendReaders = new Set<SendReader>();
let sendPoll: ReturnType<typeof pollFileSends> | undefined;

function pollFileSends() {
  let live = true, timer = 0, seq = 0, failures = 0, current: FileSend[] = [];
  const apply = (next: FileSend[]) => {
    failures = 0;
    const ended = current.some(prev => !next.some(s => s.id === prev.id && s.source === prev.source));
    current = unchanged(current, next);
    for (const reader of sendReaders) reader(current, ended);
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void read(), pollDelay(current.length ? 600 : 5000, failures));
  };
  const read = async () => {
    clearTimeout(timer);
    const req = ++seq;
    const next = await deviceCall<{ sends: FileSend[] }>("/sends").then(r => r?.sends, () => undefined);
    if (!live || req !== seq) return;
    if (Array.isArray(next)) apply(next);
    else failures++;
    schedule();
  };
  const onChange = (event: Event) => {
    const detail = event instanceof CustomEvent && Array.isArray(event.detail) ? (event.detail as FileSend[]) : undefined;
    if (detail) {
      // Supersede any older poll in flight so it cannot overwrite the fresher list returned by POST/PUT/DELETE.
      ++seq;
      // Send mutations can return just outbound jobs. Keep the incoming jobs from the latest poll.
      apply(detail.some(send => send.source) ? detail : [...detail, ...current.filter(send => send.source)]);
      schedule();
    } else {
      void read();
    }
  };
  void read();
  const unsubscribe = onDeviceRefresh(automatic => {
    if (!automatic || !failures) void read();
  });
  window.addEventListener("scarlet:file-sends", onChange);
  return {
    snapshot: () => current,
    stop() {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("scarlet:file-sends", onChange);
      unsubscribe();
    },
  };
}

/** Files in transit to or from this computer. `arrived` is called when a transfer ends or is cancelled. */
export function useFileSends(on = true, arrived?: () => void) {
  const [sends, setSends] = useState<FileSend[]>([]);
  const told = useRef(arrived);
  told.current = arrived;
  useEffect(() => {
    if (!devicesAvailable || !on) {
      setSends(prev => prev.length ? [] : prev);
      return;
    }
    const reader: SendReader = (next, ended) => {
      setSends(next);
      if (ended) told.current?.();
    };
    sendReaders.add(reader);
    sendPoll ??= pollFileSends();
    setSends(sendPoll.snapshot());
    return () => {
      sendReaders.delete(reader);
      if (sendReaders.size) return;
      sendPoll?.stop();
      sendPoll = undefined;
    };
  }, [on]);
  return sends;
}
/** Start, pause, carry on with or cancel a send. Every place that shows them looks again at once. */
export async function changeFileSend(method: "POST" | "PUT" | "DELETE", id = "", body?: unknown, source?: string) {
  let sends: FileSend[] | undefined;
  try {
    const path = source ? `/receive/${encodeURIComponent(source)}/${encodeURIComponent(id)}` : "/sends" + (id && "/" + encodeURIComponent(id));
    const reply = await deviceCall<{ sends?: FileSend[] }>(path, method, body);
    if (Array.isArray(reply?.sends)) sends = reply.sends;
  } finally {
    window.dispatchEvent(new CustomEvent("scarlet:file-sends", { detail: sends }));
  }
}
export function useProjectMoves(sources: string[], completed:()=>void) {
  const [moves,setMoves]=useState<(ProjectMove & {source:string})[]>([]);
  const [refresh,setRefresh]=useState(0);
  const sourcesKey=sources.join(",");
  useEffect(()=>{
    if(!devicesAvailable || !sourcesKey) return;
    let live = true;
    const list = sourcesKey.split(",");
    const bySource = new Map<string, (ProjectMove & {source:string})[]>();
    // One unreachable computer must not slow progress on another, or retry on its faster timer.
    const checks = list.map(source => {
      let timer = 0, seq = 0, failures = 0;
      const read = async (automatic = false) => {
        if (automatic && failures) return;
        clearTimeout(timer);
        const req = ++seq;
        const next = await deviceCall<{ moves: ProjectMove[] }>("/moves/" + source).then(r => r?.moves, () => undefined);
        if (!live || req !== seq) return;
        if (Array.isArray(next)) {
          failures = 0;
          bySource.set(source, next.map(m => ({ ...m, source })));
          setMoves(list.flatMap(id => bySource.get(id) ?? []));
        } else {
          // Preserve the last known moves across transient disconnects.
          failures++;
        }
        const active = bySource.get(source)?.some(m => m.state === "copying" || m.state === "finishing");
        timer = window.setTimeout(read, pollDelay(active ? 600 : 5000, failures));
      };
      void read();
      return { read, stop: () => clearTimeout(timer) };
    });
    const unsubscribe = onDeviceRefresh(automatic => checks.forEach(check => void check.read(automatic)));
    return () => {
      live = false;
      checks.forEach(check => check.stop());
      unsubscribe();
    };
  },[sourcesKey,refresh]);
  // A failed handoff can put the original back into the local project list.
  const settled = moves.filter(m => m.state === "done" || m.state === "failed").map(m => m.id).join(",");
  useEffect(() => { if (settled) completed(); }, [settled, completed]);
  const reload = useCallback(() => setRefresh(n => n + 1), []);
  return { moves, reload };
}

