import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import { computerKindFromName, computerKinds, ProjectSummary, type ComputerKind, type DeviceIdentity, type FileSendRoute, type HandoffResponse, type DeviceProjects, type LibrarySyncView, type LinkedComputer, type LinkedDevicesView, type PeerConnectionStatus } from "@scarlet/shared";
import { z } from "zod/v3";
import { accessToken, resolveToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { ensureColumn } from "../db.js";
import { conflict, forbidden, HttpError, notFound } from "../errors.js";
import { detectComputerKind } from "./computerKind.js";
import { DeviceId, Hello, PeerAgent, forwardHeaders, isClientAbort, readBoundedJson, readReply, send, sendOverAgent } from "./transport.js";
import { linkedConnectorRoute, markConnectorPeer } from "./connectorAccess.js";
import { PEER_HEADER, peerJson } from "./origin.js";
import { computerName, netBinary, netHostname, TailnetNet, type LinkNet, type NetFactory, type NetPeer, type NetStatus } from "./net.js";
import { ProjectMoves } from "./moves.js";
import { FileArrivals } from "./arrivals.js";
import { IncomingSends } from "./incomingSends.js";
import { FileSends } from "./sends.js";
import { VideoRequest, VideoRequests } from "./videoRequests.js";
import { receiveMediaReuse } from "./mediaReuse.js";
import { DeviceHandoffs } from "./handoff.js";
import { downloadHostExport, saveOnDevice } from "./export.js";
import { SharedLibrary } from "./library.js";
import { AppUpdates, RestartAsk } from "./appUpdates.js";

// Keep the old Scarlet ID reserved after revocation. A fresh greeting from the same approved
// node can restore this link, unlike a computer permanently removed from the account.
const REVOKED = 2;
const STARTUP_GRACE_MS = 15_000;
const KEEPALIVE_IDLE_MS = 15_000;
const DIRECT_ONLINE_TTL_MS = 35_000;
const CATALOG_REFRESH_MS = 30_000;
const CATALOG_STALE_MS = 3_000;
const CATALOG_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 4_000;
const DIAL_TIMEOUT_MS = 10_000;
const OFFLINE_BACKOFF_MS = [3_000, 6_000, 12_000, 20_000] as const;

interface PeerHealth {
  lastConfirmedAt: number;
  ips: string[];
  failures: number;
  nextProbeAt: number;
  reconnecting: boolean;
  supportsPing: boolean;
  receivedIdentity: boolean;
  catalogFetchedAt: number;
  lastSeenSavedAt: number;
}

const instances = new WeakMap<Ctx, DeviceLinks>();
export function devices(ctx: Ctx) {
  const instance = instances.get(ctx);
  if (!instance) throw new HttpError(503, "devices_unavailable", "Linked computers are unavailable in this engine.");
  return instance;
}
/** Return the attached DeviceLinks instance if this engine has one, without throwing in tests or headless runs. */
export function linkedDevices(ctx: Ctx) {
  return instances.get(ctx);
}

type PeerRow = { id: string; node: string; name: string; kind: ComputerKind | null; removed: number; requires_approval: number; projects: string | null; seen: number };
function peerIdentity({ id, name, kind }: PeerRow): DeviceIdentity {
  return { id, name, ...(kind && { kind }) };
}
const errorResponse = (err: unknown) => Response.json({ error: {
  code: err instanceof HttpError ? err.code : "linked_device",
  message: err instanceof Error ? err.message : "The computer couldn’t complete the request.",
  ...(err instanceof HttpError && err.details !== undefined && { details: err.details }),
} }, { status: err instanceof HttpError ? err.status : 400 });

const smallJson = (req: Request) => readBoundedJson(req, 8192);

export function jsonRequest(value: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

function plainPath(path: string) {
  return path.startsWith("/") && !path.startsWith("//") && !/[\\%\x00-\x20]/.test(path.split("?")[0]!) &&
    !path.split("?")[0]!.split("/").some(s => s === "." || s === "..");
}

// Only workspace operations cross a link. Signing in, credentials, host registration, filesystem paths, YouTube
// publishing, global skill/style mutations, and the other computer's own links are owned by its local desktop session.
function workspaceRoute(path: string, method: string) {
  if (!plainPath(path)) return false;
  if (/\/(?:expand-paths|relink|import-file|import-frame|eval-export|youtube)(?:\/|$)/.test(path)) return false;
  // A prompt is for the local agent host. It embeds file locations in plain text.
  if (/\/tasks\/[^/]+\/prompt(?:\/|$)/.test(path)) return false;
  if (path === "/api/settings/video-folders") return false;
  // A run on this computer saves skills and styles through these, never the editor. Approving a learning is the
  // editor's own call, from whichever of their computers they are on; the skill it changes reaches the others by sync.
  if (/^\/api\/projects\/[^/]+\/tasks\/[^/]+\/(?:skill|skill-edit|style-guide-edit|style-guide-preview-backdrop)(?:\/|$)/.test(path)) return false;
  if (/^\/api\/(?:projects|media|tasks|changes|notes|renders|threads|speech|transcripts)(?:\/|$)/.test(path)) return true;
  // A project moved to Trash from another computer is in this one's Trash: the Trash lists, restores and empties it
  // from wherever the editor is, as the library lists and trashes it.
  if (path === "/api/trash" && method === "GET" || path === "/api/storage/cleanup" && method === "POST") return true;
  return method === "GET" && /^\/api\/(?:auth\/me|hosts|settings|storage|skills|style-guides|transitions|luts|exports|activity|usage)(?:\/|$)/.test(path);
}

function bridge(downstream: Duplex, head: Buffer, upstream: ReturnType<typeof httpRequest>) {
  downstream.on("error", () => upstream.destroy());
  downstream.once("close", () => upstream.destroy());
  upstream.on("error", () => downstream.destroy());
  upstream.on("response", res => { res.resume(); downstream.destroy(); });
  upstream.on("upgrade", (response, socket, first) => {
    if (downstream.destroyed) { socket.destroy(); return; }
    const accept = response.headers["sec-websocket-accept"];
    if (!accept) { socket.destroy(); downstream.destroy(); return; }
    downstream.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    if (first.length) downstream.write(first);
    if (head.length) socket.write(head);
    socket.on("error", () => downstream.destroy());
    socket.once("close", () => downstream.destroy());
    downstream.once("close", () => socket.destroy());
    downstream.pipe(socket).pipe(downstream);
  });
  upstream.end();
}

function upgradeHeaders(req: IncomingMessage) {
  return { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
    "sec-websocket-key": String(req.headers["sec-websocket-key"] ?? "") };
}

const sameSecret = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export interface LinkOptions {
  /** This computer's name as the editor's other computers show it. */
  name?: string;
  kind?: ComputerKind;
  /** Hardware enclosure probe override for tests. Defaults to `detectComputerKind`. */
  detectKind?: () => Promise<ComputerKind | undefined>;
  /** The network between the editor's computers; null when this build has none. Defaults to the bundled scarlet-net. */
  net?: NetFactory | null;
}

/**
 * Scarlet on the editor's other computers. Signing in to the same Tailscale account on each computer is all it takes:
 * the computers find each other there (scarlet-net, net.ts), say hello once, and from then on list each other's
 * projects, open them live, move them and share the library. Nothing is reachable while this computer is signed out.
 */
export class DeviceLinks {
  private deviceId: string;
  get id(): string { return this.deviceId; }
  readonly name: string;
  private detectedKind?: ComputerKind;
  private kindProbed = false;
  private readonly detectKind: () => Promise<ComputerKind | undefined>;
  readonly moves: ProjectMoves;
  readonly sends: FileSends;
  readonly videoRequests: VideoRequests;
  readonly incomingSends: IncomingSends;
  readonly arrivals: FileArrivals;
  readonly library: SharedLibrary;
  readonly handoffs: DeviceHandoffs;
  /** Scarlet's own update here, and restarting the editor's other computers into theirs. */
  readonly updates: AppUpdates;
  private readonly factory?: NetFactory;
  private readonly token = randomBytes(32).toString("hex");
  private net?: LinkNet;
  private server?: Server;
  private opening?: Promise<void>;
  private refreshing?: Promise<NetStatus>;
  private changingApproval = false;
  private timer?: NodeJS.Timeout;
  private fastStartupTimer?: NodeJS.Timeout;
  private startedAt = 0;
  private netStatusFailures = 0;
  private last: NetStatus = { state: "NoState", peers: [] };
  private lastError = "";
  private lastPublishedState = "";
  private sockets = new Map<Duplex, string>();
  private agents = new Map<string, PeerAgent>();
  private health = new Map<string, PeerHealth>();
  private probing = new Map<string, Promise<boolean>>();
  private polling = new Map<string, Promise<DeviceProjects>>();
  private catalogRevision = 0;
  private greeting = new Map<string, Promise<void>>();
  private listed = 0;
  /** Computers that failed live verification: retried with adaptive backoff, or immediately on Reconnect. */
  private unreachable = new Map<string, number>();

  constructor(readonly ctx: Ctx, readonly localPort: number, options: LinkOptions = {}) {
    const db = ctx.db;
    db.exec(`CREATE TABLE IF NOT EXISTS device_link (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, signed_in INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS device_peers (id TEXT PRIMARY KEY, node TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        removed INTEGER NOT NULL DEFAULT 0, projects TEXT, seen INTEGER NOT NULL DEFAULT 0)`);
    // Stay awake: on by default, so a computer that locks or sits idle stays reachable from the editor's others.
    const linkColumns = db.prepare("PRAGMA table_info(device_link)").all() as Array<{ name: string }>;
    if (!linkColumns.some(c => c.name === "stay_awake")) db.exec("ALTER TABLE device_link ADD COLUMN stay_awake INTEGER NOT NULL DEFAULT 1");
    ensureColumn(db, "device_link", "kind", "ALTER TABLE device_link ADD COLUMN kind TEXT");
    ensureColumn(db, "device_peers", "requires_approval", "ALTER TABLE device_peers ADD COLUMN requires_approval INTEGER NOT NULL DEFAULT 0");
    // A new pairing, including reapproving the same computer, needs fresh file permissions.
    ensureColumn(db, "device_peers", "transfer_key", "ALTER TABLE device_peers ADD COLUMN transfer_key TEXT");
    db.exec(`CREATE TRIGGER IF NOT EXISTS forget_transfer_access AFTER UPDATE OF removed ON device_peers
      WHEN NEW.removed <> 0 AND OLD.transfer_key IS NOT NULL BEGIN
        DELETE FROM transfer_grants WHERE pairing = OLD.transfer_key;
        UPDATE device_peers SET transfer_key = NULL WHERE id = OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS clear_transfer_access AFTER DELETE ON device_peers BEGIN
        DELETE FROM transfer_grants WHERE pairing = OLD.transfer_key;
      END;`);
    ensureColumn(db, "device_peers", "kind", "ALTER TABLE device_peers ADD COLUMN kind TEXT");
    ensureColumn(db, "device_peers", "installed_version", "ALTER TABLE device_peers ADD COLUMN installed_version TEXT");
    ensureColumn(db, "device_peers", "update_request", "ALTER TABLE device_peers ADD COLUMN update_request TEXT");
    db.prepare("INSERT OR IGNORE INTO device_link(singleton,id) VALUES(1,?)").run(randomUUID());
    const saved = db.prepare("SELECT id, kind FROM device_link").get() as { id: string; kind: string | null };
    this.deviceId = saved.id;
    this.name = options.name ?? computerName();
    this.detectedKind = options.kind ?? computerKinds.find(k => k === saved.kind);
    this.detectKind = options.detectKind ?? detectComputerKind;
    if (options.kind) this.kindProbed = true;
    if (options.net !== undefined) this.factory = options.net ?? undefined;
    else {
      const binary = netBinary();
      if (binary) this.factory = netOptions => new TailnetNet(binary, netOptions);
    }
    this.handoffs = new DeviceHandoffs(ctx);
    void this.handoffs.cleanup().catch(() => {});
    this.moves = new ProjectMoves(this);
    this.sends = new FileSends(this);
    this.videoRequests = new VideoRequests(this);
    this.incomingSends = new IncomingSends(this);
    this.arrivals = new FileArrivals(this);
    this.library = new SharedLibrary(this);
    this.updates = new AppUpdates(this);
    instances.set(ctx, this);
    if (this.signedIn()) void this.start().catch(e => ctx.log("[devices] " + (e as Error).message));
    ctx.shutdown.addEventListener("abort", () => this.stop(), { once: true });
  }

  /** Signed in (or signing in): the editor asked for their computers to be linked and hasn't signed out since. */
  signedIn() { return !!(this.ctx.db.prepare("SELECT signed_in FROM device_link").get() as { signed_in: number }).signed_in; }
  /** Linked and reachable: signed in, and the account is up. */
  enabled() { return this.signedIn() && this.last.state === "Running"; }

  /** The editor's choice to keep this computer from sleeping by itself while it is linked (Settings, on by default). */
  stayAwake() { return !!(this.ctx.db.prepare("SELECT stay_awake FROM device_link").get() as { stay_awake: number }).stay_awake; }
  async setStayAwake(on: boolean) {
    this.ctx.db.prepare("UPDATE device_link SET stay_awake=?").run(on ? 1 : 0);
    return this.view();
  }
  /**
   * Whether this computer should hold off idle sleep now: the editor wants it, it is signed in, and it has another
   * computer to stay reachable for. The desktop app asks every few seconds and holds the system's own keep-awake
   * (the screen may still lock and turn off); this engine holds nothing itself.
   */
  keepAwake() { return !!this.factory && this.signedIn() && this.stayAwake() && this.rows().length > 0; }

  private rememberedRows(): PeerRow[] {
    return this.ctx.db.prepare("SELECT * FROM device_peers WHERE removed=0 ORDER BY name").all() as PeerRow[];
  }
  private rows() {
    // Wait for the helper to confirm the grant for this local identity before showing a saved catalog.
    return this.rememberedRows().filter(row => !row.requires_approval || this.allowed(row.node));
  }
  private row(id: string) { return this.ctx.db.prepare("SELECT * FROM device_peers WHERE id=?").get(id) as PeerRow | undefined; }
  private rowByNode(node: string) { return this.ctx.db.prepare("SELECT * FROM device_peers WHERE node=?").get(node) as PeerRow | undefined; }

  private allowed(node: string): boolean {
    if (this.last.state !== "Running") return false;
    const peer = this.last.peers.find(p => p.id === node);
    // A same-account helper can still verify a direct connection during a control-plane blip.
    if (!peer) return !this.last.tailnetEnabled && !this.rowByNode(node)?.requires_approval;
    if (this.last.tailnetEnabled) return peer.approved === true && peer.requiresApproval !== undefined;
    return !peer.requiresApproval && peer.approved !== false;
  }

  private discoveries() {
    return this.last.peers.filter(p => p.requiresApproval).map(({ id, name, approved, online }) =>
      ({ id, name, approved: approved === true, online }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  private installStatus(next: NetStatus, revoked?: string) {
    this.last = next;
    if (revoked) this.forget(revoked, REVOKED);
    if (next.state !== "Running") return;
    // Reconcile saved grants on startup, after an account switch, and if the helper restarts.
    // A lost grant is different from an approved computer that is temporarily offline.
    const byNode = new Map(next.peers.map(p => [p.id, p]));
    for (const row of this.rememberedRows()) {
      const peer = byNode.get(row.node);
      if ((row.requires_approval || peer?.requiresApproval) && !this.allowed(row.node)) {
        this.forget(row.node, REVOKED);
        continue;
      }
      if (peer && peer.requiresApproval !== undefined && !!row.requires_approval !== peer.requiresApproval) {
        this.ctx.db.prepare("UPDATE device_peers SET requires_approval=? WHERE node=?").run(peer.requiresApproval ? 1 : 0, row.node);
      }
      if (peer?.requiresApproval && !peer.ips.length) {
        this.health.delete(row.node);
        this.dropPeerConnections(row.node);
      }
    }
  }

  /** Probe enclosure kind once in the background so slow OS queries (such as Windows PowerShell CIM) never stall linking. */
  private probeKind() {
    if (this.kindProbed || this.ctx.shutdown.aborted) return;
    this.kindProbed = true;
    void this.detectKind().then(found => {
      if (!found || this.ctx.shutdown.aborted) return;
      const changed = this.detectedKind !== found;
      this.detectedKind = found;
      try { this.ctx.db.prepare("UPDATE device_link SET kind=?").run(found); } catch { /* Closed during shutdown. */ }
      if (changed) this.notifyChanged();
    }).catch(() => {});
  }

  async identity(): Promise<DeviceIdentity> {
    this.probeKind();
    const kind = this.detectedKind ?? computerKindFromName(this.name);
    return { id: this.id, name: this.name, ...(kind && { kind }) };
  }

  private healthFor(node: string): PeerHealth {
    let h = this.health.get(node);
    if (!h) {
      h = { lastConfirmedAt: 0, ips: [], failures: 0, nextProbeAt: 0, reconnecting: false, supportsPing: true, receivedIdentity: false, catalogFetchedAt: 0, lastSeenSavedAt: 0 };
      this.health.set(node, h);
    }
    return h;
  }

  private dropPeerConnections(node: string) {
    const agent = this.agents.get(node);
    if (agent) {
      this.agents.delete(node);
      agent.destroy();
    }
    for (const [socket, owner] of this.sockets) {
      if (owner === node) {
        this.sockets.delete(socket);
        socket.destroy();
      }
    }
  }

  private noteAlive(node: string) {
    const now = Date.now();
    const h = this.healthFor(node);
    const wasDown = this.unreachable.has(node) || h.reconnecting || h.failures > 0;
    h.lastConfirmedAt = now;
    h.failures = 0;
    h.nextProbeAt = 0;
    h.reconnecting = false;
    this.unreachable.delete(node);
    if (now - h.lastSeenSavedAt >= 10_000) {
      h.lastSeenSavedAt = now;
      try { this.ctx.db.prepare("UPDATE device_peers SET seen=? WHERE node=?").run(now, node); } catch { /* Closed during shutdown. */ }
    }
    if (wasDown) {
      this.notifyChanged();
      const row = this.rowByNode(node);
      if (row && !row.removed && this.enabled()) {
        this.sends.wakePeer(row.id);
        this.videoRequests.retryCancellations(row.id);
        void this.moves.recover().catch(() => {});
        this.arrivals.checkNow();
      }
    }
  }

  private noteConfirmedOffline(node: string) {
    const now = Date.now();
    const h = this.healthFor(node);
    h.failures += 1;
    h.reconnecting = false;
    const delay = OFFLINE_BACKOFF_MS[Math.min(h.failures - 1, OFFLINE_BACKOFF_MS.length - 1)]!;
    h.nextProbeAt = now + delay;
    this.unreachable.set(node, now);
    this.dropPeerConnections(node);
    this.notifyChanged();
  }

  /** Notify local desktop windows over WebSocket whenever linked-computer reachability or catalogs change. */
  private notifyChanged(force = false) {
    if (this.ctx.shutdown.aborted) return;
    // The fetch time only controls freshness. A real catalog change is announced by doFetchCatalog.
    const sig = this.last.state + "|" + this.lastError + "|" + (this.detectedKind ?? "") + "|" + JSON.stringify(this.discoveries()) + "|" +
      JSON.stringify(this.rows().map(r => [r.id, r.name, r.kind, this.peerStatus(r)]));
    if (!force && sig === this.lastPublishedState) return;
    this.lastPublishedState = sig;
    this.ctx.bus.publish({ type: "devices.updated" });
  }

  /** Mark a peer's cached project catalog stale after a remote mutation so the next library read refreshes it. */
  invalidateCatalog(peerId: string, { trashed, restored }: { trashed?: string; restored?: boolean } = {}) {
    const row = this.row(peerId);
    if (!row) return;
    const h = this.health.get(row.node);
    if (h) h.catalogFetchedAt = 0;
    // Discard reads started before Trash or Undo. Ordinary edits keep sharing the current poll.
    if (trashed || restored) this.polling.delete(peerId);
    if (!trashed) return;
    // The other computer confirmed Trash. Stop showing it even if the next refresh takes a while.
    this.catalogRevision++;
    if (!row.projects) return;
    const projects = JSON.parse(row.projects) as DeviceProjects["projects"];
    const remaining = projects.filter(p => p.id !== trashed);
    if (remaining.length === projects.length) return;
    this.ctx.db.prepare("UPDATE device_peers SET projects=? WHERE id=? AND node=? AND removed=0")
      .run(JSON.stringify(remaining), peerId, row.node);
    this.notifyChanged(true);
  }

  private peerStatus(row: PeerRow): PeerConnectionStatus {
    const h = this.health.get(row.node);
    if (this.last.state === "NeedsLogin" || this.last.state === "NeedsMachineAuth") return "offline";
    if (this.last.state !== "Running") {
      // While scarlet-net is cleanly starting or reconnecting (no error), show Reconnecting… instead of Offline.
      const cleanStartup = !this.lastError && this.netStatusFailures === 0
        && (this.opening !== undefined || (this.startedAt > 0 && Date.now() - this.startedAt < STARTUP_GRACE_MS));
      return cleanStartup ? "reconnecting" : "offline";
    }
    if (h?.reconnecting) return "reconnecting";
    if (this.unreachable.has(row.node)) return "offline";
    const netPeer = this.last.peers.find(p => p.id === row.node);
    if (netPeer?.requiresApproval && !netPeer.ips.length) return "offline";
    if (netPeer?.online) return "online";
    // Tailscale's control plane can transiently lag even when a direct LAN/WireGuard probe just succeeded.
    if (h && h.lastConfirmedAt > 0 && Date.now() - h.lastConfirmedAt < DIRECT_ONLINE_TTL_MS && h.ips.length > 0) {
      return "online";
    }
    return "offline";
  }

  private present(): Map<string, NetPeer> {
    const now = Date.now();
    for (const [node, at] of this.unreachable) if (now - at > 30_000) this.unreachable.delete(node);
    return new Map(this.last.state === "Running" ? this.last.peers.map(p => [p.id, { ...p, online: p.online && !this.unreachable.has(p.id) }]) : []);
  }

  /**
   * The editor's other computers: every one met and not removed. One Tailscale doesn't list right now (this computer's
   * own link dropped, its key expired, or the other one left the account for a while) is offline, never gone: its
   * projects stay in the list with Reconnect. Only Remove or signing out takes a computer away.
   */
  peers() {
    if (!this.signedIn()) return [];
    this.present();
    return this.rows().map(r => {
      const status = this.peerStatus(r);
      return { ...peerIdentity(r), online: status === "online", status };
    });
  }

  /** How this computer is currently reaching a linked computer over the link, when known. */
  peerRoute(id: string): { route: FileSendRoute; relay?: string } | undefined {
    const row = this.row(id);
    if (!row || this.last.state !== "Running") return undefined;
    const peer = this.last.peers.find(p => p.id === row.node);
    if (!peer?.route) return undefined;
    return { route: peer.route, ...(peer.relay && { relay: peer.relay }) };
  }

  /** Every computer met, as Settings and the Projects list show it. */
  private computers(): LinkedComputer[] {
    const present = this.present();
    return this.rows().map(r => {
      const peer = present.get(r.node);
      const status = this.peerStatus(r);
      const online = status === "online";
      const lastSeen = online ? undefined : peer?.lastSeen ?? (r.seen ? new Date(r.seen).toISOString() : undefined);
      // How many projects it has, once it has said: never a guess of 0.
      const projects = r.projects === null ? undefined : (JSON.parse(r.projects) as unknown[]).length;
      return { ...peerIdentity(r), online, status, ...(lastSeen && { lastSeen }), ...(projects !== undefined && { projects }) };
    });
  }

  async view(options?: { maxWaitMs?: number }): Promise<LinkedDevicesView> {
    const device = await this.identity();
    if (!this.factory) return { state: "unavailable", device, peers: [] };
    if (!this.signedIn()) return { state: "off", device, peers: [] };
    if (this.opening) await this.opening.catch(() => {});
    const refresh = this.refresh();
    if (options?.maxWaitMs !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        refresh.catch(() => {}),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, options.maxWaitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    } else {
      await refresh;
    }
    const st = this.last;
    const peers = this.computers();
    let librarySync: LibrarySyncView | undefined;
    if (peers.length > 0) {
      try {
        librarySync = this.library.status();
      } catch (err) {
        if (!this.ctx.shutdown.aborted) {
          this.ctx.log("[devices] Couldn’t read library sync status: " + (err instanceof Error ? err.message : String(err)));
        }
      }
    }
    if (st.state === "Running") return { state: "on", account: st.account, stayAwake: this.stayAwake(), device, peers,
      ...(st.tailnetEnabled && { tailnetNodeId: st.self?.id, tailnetPeers: this.discoveries() }), ...(librarySync && { librarySync }) };
    // While this computer's own link is down or asks to sign in again, the others it knows stay listed.
    if (st.state === "NeedsLogin" || st.state === "NeedsMachineAuth") {
      return { state: "signingIn", ...(st.authURL && { authURL: st.authURL }), device, peers, ...(librarySync && { librarySync }), ...(this.lastError && { error: this.lastError }) };
    }
    return { state: "starting", device, peers, ...(librarySync && { librarySync }), ...(this.lastError && { error: this.lastError }) };
  }

  /** Only the local editor may call this. The helper validates the stable ID against its live network map. */
  async setApproval(node: string, approved: boolean) {
    const net = this.net;
    if (!net || !this.enabled() || !this.last.tailnetEnabled) throw forbidden("Computer approval is unavailable.");
    if (!this.last.peers.some(p => p.id === node && p.requiresApproval)) throw notFound("Computer");
    if (this.changingApproval) throw conflict("approval_pending", "Computer access is already changing.");
    this.changingApproval = true;
    try {
      const status = await net.setApproval(node, approved);
      if (this.net !== net || !this.signedIn()) throw forbidden();
      // A poll started before this change must never restore an obsolete grant.
      this.refreshing = undefined;
      this.installStatus(status, approved ? undefined : node);
      this.notifyChanged();
      return await this.view();
    } finally {
      this.changingApproval = false;
    }
  }

  /**
   * Reconnect, pressed on a computer that is offline or one of its projects: try now instead of waiting for Tailscale
   * or background backoff. It brings this computer's own link back up if it dropped and asks Tailscale to sign in
   * again if this computer's key expired (the view then carries the page to open).
   */
  async reconnect(id?: string) {
    if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
    if (!this.signedIn()) throw conflict("devices_off", "Sign in to reach your other computers.");
    const rows = id ? [this.row(id)] : this.rows();
    if (rows.some(r => !r || r.removed)) throw notFound("Linked computer");
    for (const r of rows) {
      this.unreachable.delete(r!.node);
      const h = this.healthFor(r!.node);
      h.failures = 0;
      h.nextProbeAt = 0;
      h.reconnecting = true;
    }
    this.notifyChanged();
    try {
      this.startedAt = Date.now();
      this.netStatusFailures = 0;
      this.lastError = "";
      await this.start();
      await this.refresh();
      if (this.last.state === "NeedsLogin" || this.last.state === "NeedsMachineAuth") {
        try { this.installStatus(await this.net!.login()); this.lastError = ""; }
        catch (e) { this.lastError = (e as Error).message; }
      }
      if (this.last.state === "Running") {
        // Clear any stale unreachable flags and probe each requested computer directly right now.
        for (const r of rows) {
          this.unreachable.delete(r!.node);
          await this.verifyPeer(r!.node, r!.id, { showReconnecting: true });
        }
        // Ask each online one for its latest project list and shared library state now.
        this.listed = Date.now();
        await this.catalogs().catch(() => {});
        await this.library.sync().catch(() => {});
      }
    } finally {
      for (const r of rows) {
        const h = this.health.get(r!.node);
        if (h) h.reconnecting = false;
      }
      this.notifyChanged();
    }
    return this.view();
  }

  private ensureFastStartupPolling() {
    if (this.fastStartupTimer || this.ctx.shutdown.aborted || !this.signedIn()) return;
    this.fastStartupTimer = setInterval(() => {
      if (this.last.state === "Running" || !this.signedIn() || this.ctx.shutdown.aborted) {
        clearInterval(this.fastStartupTimer);
        this.fastStartupTimer = undefined;
        return;
      }
      void this.refresh();
    }, 1_500);
    this.fastStartupTimer.unref();
  }

  private async start() {
    if (this.net) return;
    if (this.opening) return this.opening;
    this.startedAt = Date.now();
    this.opening = (async () => {
      if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
      const port = await this.listen();
      this.net = this.factory({ dir: join(this.ctx.paths.root, "linked-computers"), hostname: netHostname(this.name), token: this.token,
        forward: "127.0.0.1:" + port, log: line => this.ctx.log(line) });
      this.timer = setInterval(() => { void this.refresh(); }, 10_000);
      this.timer.unref();
      this.ensureFastStartupPolling();
      this.library.start();
      this.probeKind();
      // Start scarlet-net immediately in the background so connections are warm before the Projects page opens.
      void this.refresh();
    })().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    clearInterval(this.fastStartupTimer);
    this.fastStartupTimer = undefined;
    this.net?.stop();
    this.net = undefined;
    this.refreshing = undefined;
    this.last = { state: "NoState", peers: [] };
    for (const agent of this.agents.values()) agent.destroy();
    this.agents.clear();
    for (const socket of this.sockets.keys()) socket.destroy();
    this.sockets.clear();
    this.health.clear();
    this.unreachable.clear();
    this.probing.clear();
    this.polling.clear();
    this.greeting.clear();
    this.server?.close();
    this.server = undefined;
    this.library.stop();
  }

  async signIn() {
    if (!this.factory) throw new HttpError(503, "devices_unavailable", "This build of Scarlet can’t link computers.");
    this.ctx.db.prepare("UPDATE device_link SET signed_in=1").run();
    await this.start();
    try { this.installStatus(await this.net!.login()); this.lastError = ""; }
    catch (e) { this.lastError = (e as Error).message; throw e; }
    this.notifyChanged();
    return this.view();
  }

  async signOut() {
    try { await this.net?.logout(); } catch (e) { this.ctx.log("[devices] sign-out: " + (e as Error).message); }
    const nextId = randomUUID();
    this.ctx.db.transaction(() => {
      this.ctx.db.prepare("UPDATE device_link SET signed_in=0, id=?").run(nextId);
      // Signing out clears previously linked computers so signing back in on one device doesn't resurface them.
      this.ctx.db.prepare("DELETE FROM device_peers WHERE removed=0").run();
      this.ctx.db.prepare("DELETE FROM linked_saved_exports").run();
      this.videoRequests.clear();
    })();
    this.deviceId = nextId;
    await this.incomingSends.dropAll().catch(() => {});
    this.stop();
    this.notifyChanged(true);
    return this.view();
  }

  /** Forget a computer (one sold or lost). It comes back only once it signs in again, as a new computer. */
  async remove(id: string, editor = false) {
    const row = this.row(id);
    if (!row || row.removed) throw notFound("Linked computer");
    if (row.requires_approval) {
      if (!editor) throw forbidden("Only the local editor can change computer access.");
      return this.setApproval(row.node, false);
    }
    try { await (await this.request(id, "/unlink", { method: "POST", signal: AbortSignal.timeout(4000) })).body?.cancel(); }
    catch { /* An offline computer is refused from now on. */ }
    this.forget(row.node);
    return this.view();
  }
  private forget(node: string, removed = 1) {
    const peer = this.rowByNode(node);
    this.ctx.db.prepare("UPDATE device_peers SET removed=?, projects=NULL, update_request=NULL, installed_version=NULL WHERE node=? AND removed=0").run(removed, node);
    if (peer) this.ctx.db.prepare("DELETE FROM linked_saved_exports WHERE peer=?").run(peer.id);
    if (peer) this.polling.delete(peer.id);
    this.greeting.delete(node);
    this.health.delete(node);
    this.unreachable.delete(node);
    this.dropPeerConnections(node);
    if (peer) void this.incomingSends.dropForPeer(peer.id).catch(() => {});
    this.notifyChanged(true);
  }

  /** What Tailscale says now, direct verification when control-plane flickers, and keepalive pings. */
  async refresh(): Promise<NetStatus> {
    if (this.opening) await this.opening.catch(() => {});
    if (!this.net) return this.last;
    if (this.refreshing) return this.refreshing;
    const job = this.runRefresh().finally(() => { if (this.refreshing === job) this.refreshing = undefined; });
    this.refreshing = job;
    return job;
  }

  private async runRefresh(): Promise<NetStatus> {
    if (!this.net) return this.last;
    const previous = this.last;
    const prevOnline = new Map(this.last.peers.map(p => [p.id, p.online]));
    const wasRunning = this.last.state === "Running";
    let next: NetStatus;
    try {
      next = await this.net.status();
      this.netStatusFailures = 0;
      this.lastError = "";
    } catch (e) {
      if (this.last !== previous) return this.last;
      // Retry once quickly if our link was healthy a moment ago, so a single status hiccup never flashes offline.
      if (wasRunning && this.netStatusFailures === 0 && !this.ctx.shutdown.aborted) {
        await new Promise(resolve => setTimeout(resolve, 200));
        try {
          if (this.net) {
            next = await this.net.status();
            this.netStatusFailures = 0;
            this.lastError = "";
          } else {
            return this.last;
          }
        } catch (retryErr) {
          return this.last !== previous ? this.last : this.handleStatusFailure(retryErr);
        }
      } else {
        return this.handleStatusFailure(e);
      }
    }
    if (this.last !== previous) return this.last;
    this.installStatus(next);
    if (this.last.state !== "Running") {
      this.ensureFastStartupPolling();
      this.notifyChanged();
      return this.last;
    }
    if (this.fastStartupTimer) {
      clearInterval(this.fastStartupTimer);
      this.fastStartupTimer = undefined;
    }
    if (!wasRunning) {
      this.sends.recover();
      void this.moves.recover().catch(() => {});
    }
    const now = Date.now();
    const netPeersByNode = new Map<string, NetPeer>();
    const verifications: Promise<unknown>[] = [];
    for (const peer of this.last.peers) {
      if (!this.allowed(peer.id)) continue;
      netPeersByNode.set(peer.id, peer);
      if (peer.ips.length) this.healthFor(peer.id).ips = peer.ips;
      if (!peer.online) continue;
      const row = this.rowByNode(peer.id);
      if (row?.removed === REVOKED) { void this.greet(peer); continue; }
      if (row?.removed) continue;
      const h = this.healthFor(peer.id);
      // Refresh the saved type once per session. A newer Scarlet may recognize a more specific enclosure.
      if (!row || (!h.receivedIdentity && !prevOnline.get(peer.id))) void this.greet(peer);
      if (!row) continue;
      // Tailscale just saw a previously offline computer come back: clear backoff and verify immediately.
      if (!prevOnline.get(peer.id) && this.unreachable.has(peer.id)) {
        this.unreachable.delete(peer.id);
        h.failures = 0;
        h.nextProbeAt = 0;
        verifications.push(this.verifyPeer(peer.id, row.id, { showReconnecting: true }).then(ok => {
          if (ok) { void this.fetchCatalog(row).catch(() => {}); void this.library.sync(); }
        }));
      }
      if (now - h.lastSeenSavedAt >= 10_000) {
        h.lastSeenSavedAt = now;
        this.ctx.db.prepare("UPDATE device_peers SET seen=? WHERE node=?").run(now, peer.id);
      }
    }

    // Verify any recently-alive peer whose Tailscale control-plane bit flipped offline (or disappeared) before declaring it offline.
    for (const row of this.rows()) {
      const netPeer = netPeersByNode.get(row.node);
      const h = this.healthFor(row.node);
      const tailscaleOnline = !!netPeer?.online;
      if (!tailscaleOnline) {
        if (!this.unreachable.has(row.node) && h.lastConfirmedAt > 0) {
          const justFlipped = prevOnline.get(row.node) === true || !netPeer;
          if (justFlipped || now - h.lastConfirmedAt >= KEEPALIVE_IDLE_MS) {
            verifications.push(this.verifyPeer(row.node, row.id, { showReconnecting: true }));
          }
        } else if (this.unreachable.has(row.node) && now >= h.nextProbeAt && (netPeer?.ips.length || h.ips.length)) {
          // Quiet background recovery probe for an already-offline computer so it returns automatically when awake.
          void this.verifyPeer(row.node, row.id, { showReconnecting: false }).then(ok => {
            if (ok) void this.fetchCatalog(row).catch(() => {});
          });
        }
      } else if (this.unreachable.has(row.node)) {
        if (now >= h.nextProbeAt) {
          void this.verifyPeer(row.node, row.id, { showReconnecting: false }).then(ok => {
            if (ok) void this.fetchCatalog(row).catch(() => {});
          });
        }
      } else if (now - h.lastConfirmedAt >= KEEPALIVE_IDLE_MS) {
        // Keep the persistent HTTP keep-alive connection and WireGuard tunnel warm in the background.
        void this.keepAlivePeer(row.node, row.id);
      }
    }
    if (verifications.length) await Promise.allSettled(verifications);

    // Each computer's project list, kept current every half minute so it shows while that computer sleeps.
    if (now - this.listed > CATALOG_REFRESH_MS) { this.listed = now; void this.catalogs().catch(() => {}); }
    this.notifyChanged();
    return this.last;
  }

  private handleStatusFailure(e: unknown): NetStatus {
    this.netStatusFailures += 1;
    this.lastError = (e as Error).message;
    this.last = { state: "NoState", peers: [] };
    for (const node of [...this.agents.keys()]) this.dropPeerConnections(node);
    this.ensureFastStartupPolling();
    this.notifyChanged();
    return this.last;
  }

  private greet(peer: NetPeer) {
    const existing = this.greeting.get(peer.id);
    if (existing) return existing;
    const job = (async () => {
      if (peer.ips.length) this.healthFor(peer.id).ips = peer.ips;
      const socket = await this.dialDirect(peer.id, peer.ips, AbortSignal.timeout(8000), { skipOfflineMark: true });
      try {
        const reply = Hello.parse(await readReply(await send(socket, "/hello", jsonRequest(await this.identity()))));
        this.remember(reply, peer.id);
        this.noteAlive(peer.id);
        this.listed = 0;
        this.notifyChanged(true);
      } finally {
        this.sockets.delete(socket);
        socket.destroy();
      }
    })().catch(e => this.ctx.log(`[devices] hello ${peer.name}: ${(e as Error).message}`)).finally(() => {
      if (this.greeting.get(peer.id) === job) this.greeting.delete(peer.id);
    });
    this.greeting.set(peer.id, job);
    return job;
  }

  private remember(hello: Hello, node: string) {
    if (!this.allowed(node)) throw forbidden();
    const requiresApproval = this.last.peers.find(p => p.id === node)?.requiresApproval;
    if (hello.id === this.id) throw conflict("same_library", "Both computers use the same Scarlet library.");
    const db = this.ctx.db;
    db.transaction(() => {
      // A computer removed here stays out until it signs in again, which gives it a new place in the account.
      if (this.rowByNode(node)?.removed === 1) throw forbidden();
      // Never let a different Tailscale node claim an existing or previously removed peer's device ID.
      const existingById = this.row(hello.id);
      if (existingById && (existingById.node !== node || existingById.removed === 1)) throw forbidden();
      // A new pairing must never inherit a retired computer's downloads, even if it reuses its ID.
      if (!existingById) db.prepare("DELETE FROM linked_saved_exports WHERE peer=?").run(hello.id);
      db.prepare("DELETE FROM device_peers WHERE node=? AND id<>?").run(node, hello.id);
      db.prepare(`INSERT INTO device_peers(id,node,name,kind,seen,requires_approval) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=coalesce(excluded.kind,device_peers.kind),
          seen=excluded.seen, requires_approval=excluded.requires_approval, removed=0 WHERE node=excluded.node`)
        .run(hello.id, node, hello.name, hello.kind ?? null, Date.now(), requiresApproval ? 1 : 0);
    })();
    this.healthFor(node).receivedIdentity = true;
  }

  private resolveIps(node: string): string[] {
    const netPeer = this.last.peers.find(p => p.id === node);
    if (netPeer?.requiresApproval && !netPeer.ips.length) return [];
    if (netPeer?.ips.length) {
      this.healthFor(node).ips = netPeer.ips;
      return netPeer.ips;
    }
    return this.health.get(node)?.ips ?? [];
  }

  private async dialDirect(node: string, ips: string[], signal?: AbortSignal, options?: { skipOfflineMark?: boolean }) {
    if (!this.net) throw conflict("devices_off", "Sign in to reach your other computers.");
    if (!this.allowed(node)) throw forbidden();
    const ip = ips.find(a => !a.includes(":")) ?? ips[0];
    if (!ip) throw new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    let socket: Duplex;
    try { socket = await this.net.dial(ip, signal, node); }
    catch (e) {
      if (!isClientAbort(signal) && !options?.skipOfflineMark) {
        this.noteConfirmedOffline(node);
      }
      throw new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    }
    if (!this.allowed(node)) { socket.destroy(); throw forbidden(); }
    const tcp = socket as Socket;
    tcp.setKeepAlive?.(true, 15_000);
    tcp.setNoDelay?.(true);
    this.sockets.set(socket, node);
    socket.once("close", () => this.sockets.delete(socket));
    return socket;
  }

  private agentFor(node: string): PeerAgent {
    if (!this.allowed(node)) throw forbidden();
    let agent = this.agents.get(node);
    if (!agent) {
      agent = new PeerAgent(async () => {
        const ips = this.resolveIps(node);
        return this.dialDirect(node, ips, AbortSignal.timeout(DIAL_TIMEOUT_MS), { skipOfflineMark: true });
      });
      this.agents.set(node, agent);
    }
    return agent;
  }

  /** Lightweight keepalive over the peer's pooled keep-alive connection to keep TCP and WireGuard warm. */
  private async keepAlivePeer(node: string, peerId: string): Promise<boolean> {
    if (this.probing.has(node) || this.ctx.shutdown.aborted) return false;
    const h = this.healthFor(node);
    const path = h.supportsPing ? "/ping" : "/api/auth/me";
    try {
      const res = await sendOverAgent(this.agentFor(node), path, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
      await res.body?.cancel();
      if (res.status === 403 && h.supportsPing) {
        h.supportsPing = false;
        const fallback = await sendOverAgent(this.agentFor(node), "/api/auth/me", { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
        await fallback.body?.cancel();
        if (fallback.ok) { this.noteAlive(node); return true; }
      }
      if (res.ok) { this.noteAlive(node); return true; }
    } catch { /* Fall through to a direct live verification probe before marking offline. */ }
    return this.verifyPeer(node, peerId, { showReconnecting: true });
  }

  /**
   * Actively probe a peer on a fresh connection to confirm whether it is truly unreachable before ever calling it
   * offline. When `showReconnecting` is true, the UI shows "Reconnecting…" while the check is in flight.
   */
  private verifyPeer(node: string, peerId: string, { showReconnecting }: { showReconnecting: boolean }): Promise<boolean> {
    const existing = this.probing.get(node);
    if (existing) return existing;
    const job = (async () => {
      // First, since the database may already be closed by then.
      if (this.ctx.shutdown.aborted) return false;
      const row = this.row(peerId);
      if (!row || row.removed || !this.signedIn() || !this.net) return false;
      const h = this.healthFor(node);
      if (showReconnecting && !this.unreachable.has(node)) {
        h.reconnecting = true;
        this.notifyChanged();
      }
      const ips = this.resolveIps(node);
      if (!ips.length) {
        this.noteConfirmedOffline(node);
        return false;
      }
      let socket: Duplex | undefined;
      try {
        socket = await this.dialDirect(node, ips, AbortSignal.timeout(PING_TIMEOUT_MS), { skipOfflineMark: true });
        const path = h.supportsPing ? "/ping" : "/api/auth/me";
        let res = await send(socket, path, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
        await res.body?.cancel();
        if (res.status === 403 && h.supportsPing) {
          h.supportsPing = false;
          this.sockets.delete(socket);
          socket.destroy();
          socket = await this.dialDirect(node, ips, AbortSignal.timeout(PING_TIMEOUT_MS), { skipOfflineMark: true });
          res = await send(socket, "/api/auth/me", { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
          await res.body?.cancel();
        }
        if (res.ok || (res.status >= 200 && res.status < 500)) {
          this.noteAlive(node);
          return true;
        }
      } catch { /* Confirmed unreachable below. */ }
      finally {
        if (socket) {
          this.sockets.delete(socket);
          socket.destroy();
        }
      }
      this.noteConfirmedOffline(node);
      return false;
    })().finally(() => {
      this.probing.delete(node);
      const h = this.health.get(node);
      if (h?.reconnecting) {
        h.reconnecting = false;
        this.notifyChanged();
      }
    });
    this.probing.set(node, job);
    return job;
  }

  private async ensurePeerReady(id: string) {
    if (!this.signedIn()) throw conflict("devices_off", "Sign in to reach your other computers.");
    if (!this.net) await this.start();
    if (!this.net) throw conflict("devices_off", "Sign in to reach your other computers.");
    const row = this.row(id);
    if (!row || row.removed) throw notFound("Linked computer");
    let status = this.peerStatus(row);
    if (status !== "online") {
      if (!this.unreachable.has(row.node)) {
        await this.refresh();
        status = this.peerStatus(row);
      }
    }
    if (status !== "online") throw new HttpError(503, "device_offline", `${row.name} is offline.`);
    return row;
  }

  private async connection(id: string, signal?: AbortSignal) {
    const row = await this.ensurePeerReady(id);
    return this.dialDirect(row.node, this.resolveIps(row.node), signal);
  }

  async request(id: string, path: string, init: RequestInit = {}, options?: { skipOfflineMark?: boolean }): Promise<Response> {
    const row = await this.ensurePeerReady(id);
    try {
      const response = await sendOverAgent(this.agentFor(row.node), path, init);
      if (response.status !== 502 && response.status !== 503 && response.status !== 504) {
        this.noteAlive(row.node);
      }
      return response;
    } catch (err) {
      if (isClientAbort(init.signal)) throw err;
      if (!options?.skipOfflineMark) this.noteConfirmedOffline(row.node);
      throw err instanceof HttpError ? err : new HttpError(503, "device_offline", "That computer isn’t reachable right now.");
    }
  }

  async websocket(req: IncomingMessage, socket: Duplex, head: Buffer) {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const id = /^\/api\/devices\/to\/([a-f\d-]+)\/ws$/.exec(url.pathname)?.[1];
      const token = url.searchParams.get("token");
      if (!id || !token || !resolveToken(this.ctx, token)) { socket.destroy(); return; }
      const peer = await this.connection(id);
      if (socket.destroyed) { peer.destroy(); return; }
      const row = this.row(id);
      if (row) this.noteAlive(row.node);
      bridge(socket, head, httpRequest({ createConnection: () => peer, path: "/ws", headers: upgradeHeaders(req) }));
    } catch { socket.destroy(); }
  }

  async catalogs(options?: { allowStale?: boolean }): Promise<DeviceProjects[]> {
    if (!this.signedIn()) return [];
    if (this.opening) await this.opening.catch(() => {});
    if (this.last.state === "NoState" && !this.lastError && this.net && this.signedIn()) {
      await this.refresh();
    }
    const revision = this.catalogRevision;
    const results = await Promise.all(this.rows().map(row => this.catalogForRow(row, options)));
    // A slow reply from one computer can outlive a project or computer removed from another.
    const visible = new Map(this.rows().map(row => [row.id, row]));
    return results.flatMap(result => {
      const row = visible.get(result.id);
      if (!row) return [];
      return revision === this.catalogRevision ? [result] : [{ ...result, projects: JSON.parse(row.projects || "[]") as DeviceProjects["projects"] }];
    });
  }

  async transferDestination(id: string, projectId: string) {
    const row = this.signedIn() && this.rows().find(peer => peer.id === id);
    if (!row) throw notFound("Linked computer");
    const pairing = this.ctx.db.prepare(`UPDATE device_peers SET transfer_key=coalesce(transfer_key, ?)
      WHERE id=? AND node=? AND removed=0 RETURNING transfer_key AS key`).get(randomUUID(), id, row.node) as { key: string } | undefined;
    if (!pairing) throw notFound("Linked computer");
    const catalog = await this.catalogForRow(row);
    const project = catalog.projects.find(p => p.id === projectId);
    if (!project) throw notFound("Linked project");
    return { pairing: pairing.key, destination: row.name, projectName: project.name, projectId };
  }

  private async catalogForRow(row: PeerRow, options?: { allowStale?: boolean }): Promise<DeviceProjects> {
    const cachedProjects = () => JSON.parse(row.projects || "[]") as DeviceProjects["projects"];
    const status = this.peerStatus(row);
    if (status !== "online") {
      return { ...peerIdentity(row), online: false, status, projects: cachedProjects() };
    }
    const h = this.healthFor(row.node);
    if (options?.allowStale && row.projects !== null) {
      if (Date.now() - h.catalogFetchedAt > CATALOG_STALE_MS) {
        void this.fetchCatalog(row).catch(() => {});
      }
      return { ...peerIdentity(row), online: true, status: "online", projects: cachedProjects() };
    }
    return this.fetchCatalog(row);
  }

  private fetchCatalog(row: PeerRow): Promise<DeviceProjects> {
    const existing = this.polling.get(row.id);
    if (existing) return existing;
    const job: Promise<DeviceProjects> = this.doFetchCatalog(row, () => this.polling.get(row.id) === job).finally(() => {
      if (this.polling.get(row.id) === job) this.polling.delete(row.id);
    });
    this.polling.set(row.id, job);
    return job;
  }

  private async doFetchCatalog(row: PeerRow, current: () => boolean): Promise<DeviceProjects> {
    const cachedProjects = () => {
      const latest = this.row(row.id);
      return JSON.parse(latest?.projects || "[]") as DeviceProjects["projects"];
    };
    try {
      const reply = await readReply<{ projects: unknown }>(
        await this.request(row.id, "/api/projects", { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) }, { skipOfflineMark: true }),
      );
      if (!current()) return { ...peerIdentity(row), online: true, status: "online", projects: cachedProjects() };
      const projects = z.array(ProjectSummary).parse(reply.projects);
      const serialized = JSON.stringify(projects);
      const changed = serialized !== (this.row(row.id)?.projects ?? null);
      if (changed) this.ctx.db.prepare("UPDATE device_peers SET projects=? WHERE id=? AND node=? AND removed=0").run(serialized, row.id, row.node);
      this.healthFor(row.node).catalogFetchedAt = Date.now();
      if (changed) this.notifyChanged(true);
      return { ...peerIdentity(row), projects, online: true, status: "online" };
    } catch {
      // A slow or transiently failing /api/projects must NOT mark a live computer offline: verify reachability first.
      const alive = await this.verifyPeer(row.node, row.id, { showReconnecting: true });
      if (alive) {
        return { ...peerIdentity(row), online: true, status: "online", projects: cachedProjects() };
      }
      const status = this.peerStatus(row);
      return { ...peerIdentity(row), online: status === "online", status, projects: cachedProjects() };
    }
  }

  /** The link server on loopback. scarlet-net forwards the editor's other computers here, each request tagged. */
  private async listen(): Promise<number> {
    if (this.server?.listening) return (this.server.address() as AddressInfo).port;
    const server = createServer();
    server.requestTimeout = 6 * 60 * 60 * 1000;
    const caller = (req: IncomingMessage) => {
      const node = String(req.headers["x-scarlet-computer"] ?? "");
      return sameSecret(String(req.headers["x-scarlet-net"] ?? ""), this.token) && node ? node : undefined;
    };
    const listener = getRequestListener(async (req, env) => {
      try {
        const incoming = env.incoming as IncomingMessage;
        const node = caller(incoming);
        if (!node || !this.allowed(node)) throw forbidden();
        if (!this.sockets.has(incoming.socket)) {
          this.sockets.set(incoming.socket, node);
          incoming.socket.once("close", () => this.sockets.delete(incoming.socket));
        }
        return await this.receive(req, node);
      } catch (error) { return errorResponse(error); }
    });
    server.on("request", listener);
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Nothing catches a throw from this listener, so an uncaught error would exit the engine.
      try {
        const node = caller(req);
        const row = node ? this.rowByNode(node) : undefined;
        if (!row || row.removed || !this.signedIn() || !this.allowed(row.node) || req.url !== "/ws") { socket.destroy(); return; }
        this.noteAlive(node!);
        this.sockets.set(socket, node!);
        socket.once("close", () => this.sockets.delete(socket));
        bridge(socket, head, httpRequest({ host: "127.0.0.1", port: this.localPort, path: "/ws",
          headers: { ...upgradeHeaders(req), authorization: "Bearer " + accessToken(this.ctx), [PEER_HEADER]: "1" } }));
      } catch {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    this.server = server;
    return (server.address() as AddressInfo).port;
  }

  private async receive(req: Request, node: string) {
    const url = new URL(req.url);
    if (!this.signedIn()) throw forbidden();
    if (url.pathname === "/hello" && req.method === "POST") {
      this.remember(Hello.parse(await smallJson(req)), node);
      void this.refresh();
      return Response.json(await this.identity());
    }
    const row = this.rowByNode(node);
    if (!row || row.removed) throw forbidden();
    const peerId = row.id;
    if (url.pathname === "/unlink" && req.method === "POST") {
      this.ctx.db.prepare("UPDATE device_peers SET removed=1, projects=NULL, update_request=NULL, installed_version=NULL WHERE node=?").run(node);
      this.ctx.db.prepare("DELETE FROM linked_saved_exports WHERE peer=?").run(peerId);
      this.health.delete(node);
      this.unreachable.delete(node);
      void this.incomingSends.dropForPeer(peerId).catch(() => {});
      this.notifyChanged(true);
      setImmediate(() => this.dropPeerConnections(node));
      return Response.json({ ok: true });
    }
    this.noteAlive(node);
    if (url.pathname === "/ping" && req.method === "GET") {
      return Response.json({ ok: true, id: this.id, name: this.name });
    }
    if (url.pathname === "/move/start" && req.method === "POST") {
      const body = z.object({ projectId: z.string(), destination: DeviceId }).parse(await smallJson(req));
      if (body.destination !== peerId) throw forbidden("Projects can only be moved to the computer requesting the move.");
      return Response.json(this.moves.start(body.projectId, body.destination), { status: 202 });
    }
    if (url.pathname === "/move/status" && req.method === "GET") {
      return Response.json({ moves: this.moves.list().filter(m => m.destination === peerId) });
    }
    if (url.pathname.startsWith("/move/cancel/") && req.method === "POST") {
      return Response.json(this.moves.cancel(DeviceId.parse(url.pathname.split("/").pop()), peerId));
    }
    if (url.pathname.startsWith("/move/")) return this.moves.receive(peerId, url.pathname, req);
    // The authenticated requester is always the destination. Never accept a third computer or a file path.
    if (url.pathname === "/videos/send" && req.method === "POST") {
      const { projectId, videos } = VideoRequest.parse(await readBoundedJson(req, 2 * 1024 * 1024));
      try {
        return Response.json(await this.sends.sendRequested(peerId, projectId, videos, req.signal), { status: 202 });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw notFound("Video on the other computer");
        throw new HttpError(400, "unreadable_video", "One of the selected videos can’t be read. Refresh the list and try again.");
      }
    }
    if (url.pathname === "/videos/sends" && req.method === "GET") return Response.json({ sends: this.sends.list(peerId) });
    if (url.pathname.startsWith("/videos/sends/") && (req.method === "PUT" || req.method === "DELETE")) {
      const id = z.string().uuid().parse(url.pathname.slice("/videos/sends/".length));
      if (!this.sends.requestedBy(id, peerId)) throw notFound("Transfer");
      if (req.method === "DELETE") this.sends.cancel(id);
      else this.sends.pause(id, z.object({ paused: z.boolean() }).parse(await smallJson(req)).paused);
      return Response.json({ ok: true });
    }
    if (url.pathname.startsWith("/send/")) return this.incomingSends.receive(peerId, url, req);
    // Files this computer is sending there, and files that one is sending here.
    if (url.pathname === "/files-on-the-way" && req.method === "GET") return Response.json({ sends: this.sends.goingTo(peerId) });
    if (url.pathname === "/files-on-the-way" && req.method === "POST") {
      this.arrivals.announced(peerId, await readBoundedJson(req, 1024 * 1024));
      return Response.json({ ok: true });
    }
    if (url.pathname === "/media/reuse" && req.method === "POST") {
      return peerJson(await receiveMediaReuse(this.ctx, await readBoundedJson(req, 64 * 1024), req.signal));
    }
    if (url.pathname.startsWith("/handoff/") && req.method === "GET") return this.handoffs.read(peerId, url.pathname.slice(9));
    if (url.pathname.startsWith("/handoff/") && req.method === "DELETE") {
      await this.handoffs.releaseOffer(peerId, DeviceId.parse(url.pathname.slice(9)));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/export/save" && req.method === "POST") return Response.json(await saveOnDevice(this.ctx, peerId, await smallJson(req)));
    const download = /^\/api\/exports\/([\w-]+)\/file$/.exec(url.pathname);
    if (download && (req.method === "GET" || req.method === "HEAD")) return downloadHostExport(this.ctx, peerId, download[1]!, req);
    if (url.pathname === "/api/exports" && req.method === "GET") return Response.json({ renders: this.ctx.renders.exports().filter(r => r.export?.deviceId === peerId) });
    if (url.pathname.startsWith("/library/")) return this.library.receive(url.pathname, req);
    // Updating this computer from another of the editor's: how its update stands, and restarting into it.
    if (url.pathname === "/app-update" && req.method === "GET") return Response.json({ update: this.updates.current() });
    if (url.pathname === "/app-update/check" && req.method === "POST") return Response.json({ update: this.updates.askCheck() });
    if (url.pathname === "/app-update/restart" && req.method === "POST") {
      return Response.json(this.updates.ask(RestartAsk.parse(await smallJson(req)).ready), { status: 202 });
    }
    const connector = linkedConnectorRoute(url.pathname, req.method) && !row.requires_approval;
    if (!connector && !workspaceRoute(url.pathname, req.method)) throw forbidden(`Do this on ${this.name}.`);
    if (/\/attachments$/.test(url.pathname) && req.method === "POST" && !req.headers.get("content-type")?.startsWith("multipart/form-data")) throw forbidden();
    url.searchParams.delete("token");
    let body: RequestInit["body"] = req.body;
    const headers = forwardHeaders(req.headers);
    if (/\/media\/import$/.test(url.pathname) && req.method === "POST") {
      const input = await readBoundedJson(req, 64 * 1024) as { path?: unknown };
      if (input && typeof input === "object" && input.path !== undefined) {
        throw forbidden("Choose footage on the computer that holds it.");
      }
      body = JSON.stringify(input);
      delete headers["content-length"];
    }
    if (/^\/api\/projects\/[\w-]+\/renders$/.test(url.pathname) && req.method === "POST") {
      const input = await readBoundedJson(req, 256 * 1024) as { export?: { deviceId: string } };
      if (input && typeof input === "object" && input.export && typeof input.export === "object") input.export.deviceId = peerId;
      body = JSON.stringify(input);
      delete headers["content-length"];
    }
    headers.authorization = "Bearer " + accessToken(this.ctx);
    headers[PEER_HEADER] = "1";
    if (connector) markConnectorPeer(headers);
    const response = await fetch("http://127.0.0.1:" + this.localPort + url.pathname + url.search, {
      method: req.method, headers, body, duplex: "half", signal: req.signal, redirect: "error",
    } as RequestInit);
    if (response.ok && url.pathname.endsWith("/handoff") && req.method === "POST") return this.handoffs.offer(peerId, await response.json() as HandoffResponse);
    return response;
  }
}
