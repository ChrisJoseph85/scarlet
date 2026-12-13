import { createHash } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, realpath, readdir, readFile, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { AgentId, ScarletClient, TASK_HEADER, UsageResponse, type ComputerKind, type FileSend } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { WebSocket } from "ws";
import { afterEach, expect, it, onTestFailed, vi } from "vitest";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { ensureGraphics } from "../db.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { attachWebSocket } from "../ws.js";
import { AppUpdates } from "./appUpdates.js";
import { DeviceLinks, jsonRequest } from "./links.js";
import { ProjectMoves } from "./moves.js";
import * as fingerprints from "./fileFingerprints.js";
import { fileUpload, FileSends } from "./sends.js";
import { chassisKind, macBatteryIsBuiltIn } from "./computerKind.js";
import { Hello, readReply } from "./transport.js";
import type { LinkNet, NetFactory, NetOptions, NetStatus } from "./net.js";
import { importLut, listLuts } from "../services/luts.js";
import { importTransitionPack, listTransitionPacks } from "../services/transitions.js";
import { connector } from "../services/connectors.js";
import * as driveAuth from "../services/googleDriveAuth.js";
import { claimTask } from "../services/taskQueue.js";
import { createTask } from "../services/tasks.js";
import { storeVersion } from "../services/timeline.js";
import { purgeTrash } from "../services/trash.js";
import { editorFirst } from "../services/editorFirst.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { defaultVideoFolder, resolveHomeDir } from "../services/videoFolders.js";
import { installRows, manifestForPeer, snapshot } from "./projectSnapshot.js";

const clean:Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.restoreAllMocks(); for(const f of clean.splice(0).reverse()) await f();});

/**
 * Stands in for the editor's Tailscale account, as scarlet-net sees it (its own Go tests run the real one): computers
 * signed in to one account list and reach each other, and each request reaches the engine tagged with its caller.
 */
class Account {
  computers=new Map<string,Computer>();
  approve=false;
  tailnetEnabled=false;
  factory(user:string):NetFactory { return options=>new Computer(this,user,options); }
  byIp(ip:string) { return [...this.computers.values()].find(c=>c.ip===ip); }
}
class Computer implements LinkNet {
  static count=0;
  node:string; ip:string; signedIn=false; asked=false; online=true; stopped=false; route?: "local" | "direct" | "relay"; relay?: string;
  approvedNodes = new Set<string>();
  private proxies=new Map<string,Promise<number>>();
  private servers:Server[]=[];
  constructor(private account:Account, readonly user:string, readonly options:NetOptions) {
    const n=++Computer.count;
    this.node="node"+n; this.ip="100.64.0."+n;
    account.computers.set(this.node,this);
  }
  async status():Promise<NetStatus> {
    if (this.stopped) throw new Error("stopped");
    if (!this.signedIn) return {state:"NeedsLogin",peers:[],...(this.asked&&{authURL:"https://login.example/a/"+this.node})};
    const peers=[...this.account.computers.values()].filter(c=>c!==this&&(c.user===this.user||this.account.tailnetEnabled)&&c.signedIn&&c.options.hostname.startsWith("scarlet-"))
      .map(c=>({id:c.node,name:c.options.hostname,ips:[c.ip],online:c.online&&!c.stopped,
        approved:c.user===this.user||this.approvedNodes.has(c.node),requiresApproval:c.user!==this.user,...(c.route&&{route:c.route}),...(c.relay&&{relay:c.relay})}));
    for (const id of this.approvedNodes) {
      if (!peers.some(p => p.id === id)) peers.push({ id, name: "Offline computer", ips: [], online: false, approved: true, requiresApproval: true });
    }
    return {state:"Running",tailnetEnabled:this.account.tailnetEnabled,account:this.user+"@example.com",self:{id:this.node,name:this.options.hostname,ips:[this.ip],online:true},peers};
  }
  async login() { this.asked=true; if (this.account.approve) this.signedIn=true; return this.status(); }
  async logout() { this.signedIn=false; this.asked=false; return this.status(); }
  async setApproval(node: string, approved: boolean) {
    if (approved) this.approvedNodes.add(node);
    else this.approvedNodes.delete(node);
    return this.status();
  }
  async dial(ip:string, _signal?: AbortSignal, node?: string) {
    const target=this.account.byIp(ip);
    if (target && target.user !== this.user && (!this.account.tailnetEnabled || target.node !== node ||
        !this.approvedNodes.has(target.node) || !target.approvedNodes.has(this.node))) throw new Error("not approved");
    if (!target||!target.signedIn||!target.online||target.stopped||!this.signedIn) throw new Error("unreachable");
    const port=await target.proxy(this.node);
    const socket=connect(port,"127.0.0.1");
    await once(socket,"connect");
    return socket;
  }
  stop() { this.stopped=true; for (const s of this.servers) { s.closeAllConnections(); s.close(); } }
  /** What scarlet-net does for each caller: tag every request with who sent it and the engine's token. */
  proxy(caller:string) {
    let port=this.proxies.get(caller);
    if (port) return port;
    const [host,forward]=this.options.forward.split(":") as [string,string];
    const tag={"x-scarlet-net":this.options.token,"x-scarlet-computer":caller};
    const server=createServer((req,res)=>{
      const up=httpRequest({host,port:+forward,method:req.method,path:req.url,agent:false,headers:{...req.headers,...tag}},r=>{res.writeHead(r.statusCode!,r.headers);r.pipe(res);});
      up.on("error",()=>res.destroy()); req.pipe(up);
      // As Go's ReverseProxy does: a caller that goes away ends the request it was making.
      res.on("close",()=>{ if (!res.writableFinished) up.destroy(); });
    });
    server.on("upgrade",(req,socket,head)=>{
      const up=connect(+forward,host,()=>{
        const headers={...req.headers,...tag};
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n`+Object.entries(headers).map(([k,v])=>`${k}: ${v}`).join("\r\n")+"\r\n\r\n");
        if (head.length) up.write(head);
        socket.pipe(up).pipe(socket);
      });
      up.on("error",()=>socket.destroy()); socket.on("error",()=>up.destroy());
    });
    this.servers.push(server);
    port=new Promise<number>(resolve=>server.listen(0,"127.0.0.1",()=>resolve((server.address() as AddressInfo).port)));
    this.proxies.set(caller,port);
    return port;
  }
}

async function machine(name:string, account:Account, user="editor", kind: ComputerKind = "desktop") {
  const root=await mkdtemp(join(tmpdir(),"scarlet-linked-"));
  const logs:string[]=[];
  const {app,ctx}=createApp({dataDir:root,log:line=>{logs.push(line);},env:{}});
  const server=serve({hostname:"127.0.0.1",port:0,fetch:app.fetch}) as Server;
  if(!server.listening) await once(server,"listening");
  const port=(server.address() as AddressInfo).port;
  const links=new DeviceLinks(ctx,port,{name,kind,net:account.factory(user)});
  const ws=attachWebSocket(server,ctx,(req,sock,head)=>{void links.websocket(req,sock,head);});
  const baseUrl="http://127.0.0.1:"+port,token=accessToken(ctx);
  const client=new ScarletClient({baseUrl,token});
  clean.push(async()=>{
    for(const socket of ws.clients) socket.terminate();
    ws.close(); server.closeAllConnections(); server.close(); await ctx.close(); await rm(root,{recursive:true,force:true});
  });
  return {ctx,links,client,root,baseUrl,token,logs,remote:(peer:DeviceLinks)=>new ScarletClient({baseUrl:baseUrl+"/api/devices/to/"+peer.id,token})};
}
const linked=async(a:DeviceLinks,b:DeviceLinks)=>vi.waitFor(async()=>{
  await a.refresh(); await b.refresh();
  expect(a.peers().map(p=>p.id)).toContain(b.id);
  expect(b.peers().map(p=>p.id)).toContain(a.id);
},{timeout:5000});
async function paired() {
  const account=new Account(); account.approve=true;
  const studio=await machine("Mac Studio",account,"editor","mac-studio"), laptop=await machine("MacBook Pro",account,"editor","laptop");
  await studio.links.signIn(); await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  return {studio,laptop,account};
}

it("keeps quick desktop update check-ins quiet and logs delays and failures", async () => {
  const local = await machine("Desktop", new Account());
  const report = (payload: object) => fetch(local.baseUrl + "/api/devices/app-update", {
    method: "PUT", headers: { Authorization: "Bearer " + local.token, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const logged = () => local.logs.filter(line => line.includes("[http] PUT /api/devices/app-update"));
  const state = { version: "current", release: true };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (let n = 0; n < 6; n++) {
      expect((await report(state)).ok).toBe(true);
      vi.setSystemTime(Date.now() + 5000);
    }
    expect(logged()).toEqual([]);
    const send = local.links.updates.report.bind(local.links.updates);
    vi.spyOn(local.links.updates, "report").mockImplementationOnce(body => {
      vi.setSystemTime(Date.now() + 1500);
      return send(body);
    });
    expect((await report(state)).ok).toBe(true);
    expect(logged()).toEqual([expect.stringContaining("→ 200 in 1s")]);
    expect((await report({})).status).toBe(400);
    expect(logged().at(-1)).toContain("→ 400");
  } finally { vi.useRealTimers(); }
});

it("refreshes an unchanged catalog quietly but announces a renamed project", async () => {
  const { laptop, studio } = await paired();
  // Periodic library sync has its own notifications. Exercise just the catalog here.
  laptop.links.library.stop();
  studio.links.library.stop();
  const { project } = await studio.client.createProject({ name: "First" });
  await laptop.links.catalogs();
  await laptop.links.refresh();
  const changed = vi.fn();
  laptop.ctx.bus.on("ws", event => { if (event.type === "devices.updated") changed(); });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 1000);
    await laptop.links.catalogs();
    await laptop.links.refresh();
    expect(changed).not.toHaveBeenCalled();
    await studio.client.updateProject(project.id, { name: "Other" });
    await laptop.links.catalogs();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("removes a trashed project from the linked catalog even when an earlier read finishes late", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const { project: keep } = await studio.client.createProject({ name: "Keep" });
  const remote = laptop.remote(studio.links);
  await vi.waitFor(async () => expect((await laptop.links.catalogs())[0]!.projects).toHaveLength(2));
  const before = await studio.client.projects();
  const request = laptop.links.request.bind(laptop.links);
  const reads: ((response: Response) => void)[] = [];
  vi.spyOn(laptop.links, "request").mockImplementation((peer, path, ...args) => path === "/api/projects" && reads.length < 2
    ? new Promise<Response>(resolve => { reads.push(resolve); }) : request(peer, path, ...args));
  const pending = laptop.links.catalogs();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  // Ordinary edits must not starve catalog refreshes while work continues.
  await remote.updateProject(keep.id, { name: "Updated" });
  const joined = laptop.links.catalogs();
  expect(reads).toHaveLength(1);
  await remote.deleteProject(project.id);
  const cached = await laptop.links.catalogs({ allowStale: true });
  reads[0]!(Response.json(before));
  expect(cached[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await pending)[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await joined)[0]!.projects).toMatchObject([{ id: keep.id }]);
  expect((await laptop.links.catalogs({ allowStale: true }))[0]!.projects).toMatchObject([{ id: keep.id }]);

  // The refresh started by Trash can itself be late by the time Undo succeeds.
  const afterTrash = await studio.client.projects();
  await remote.restoreProject(project.id);
  const restored = laptop.links.catalogs();
  reads[1]!(Response.json(afterTrash));
  expect((await restored)[0]!.projects).toHaveLength(2);
});

async function discovered() {
  const account = new Account();
  account.approve = account.tailnetEnabled = true;
  const local = await machine("Studio", account);
  const other = await machine("Laptop", account, "other");
  await local.links.signIn();
  await other.links.signIn();
  const [here, there] = [...account.computers.values()] as [Computer, Computer];
  const editor = editorToken(local.ctx);
  const view = async (token = editor) => (await fetch(local.baseUrl + "/api/devices", {
    headers: { authorization: "Bearer " + token },
  })).json();
  const change = (approved: boolean, token = editor, headers = {}) => fetch(local.baseUrl + "/api/devices/tailnet-peers", {
    method: "PUT", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    body: JSON.stringify({ id: there.node, approved }),
  });
  const fromOther = (path: string, body?: unknown) => fetch("http://" + here.options.forward + path, {
    headers: { "x-scarlet-net": here.options.token, "x-scarlet-computer": there.node, "content-type": "application/json" },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
  });
  return { local, other, here, there, change, view, fromOther, account };
}

it("keeps unapproved tailnet discoveries local to Connections and lets only the editor grant access", async () => {
  const { local, other, here, there, change, view, fromOther } = await discovered();
  const dial = vi.spyOn(here, "dial");
  const expected = { id: there.node, name: "scarlet-laptop", online: true, approved: false };
  expect(await view()).toMatchObject({ peers: [], tailnetNodeId: here.node, tailnetPeers: [expected] });
  const workspace = await view(local.token);
  expect(workspace).not.toHaveProperty("tailnetPeers");
  expect(workspace).not.toHaveProperty("tailnetNodeId");
  expect((await change(true, local.token)).status).toBe(403);
  expect((await change(true, undefined, { "x-scarlet-peer": "1" })).status).toBe(403);
  expect((await fromOther("/hello", await other.links.identity())).status).toBe(403);
  expect((await fromOther("/api/projects")).status).toBe(403);
  expect(await local.links.catalogs()).toEqual([]);
  expect(dial).not.toHaveBeenCalled();

  // A grant on just this computer is revocable even though no Scarlet identity was exchanged.
  expect(await (await change(true)).json()).toMatchObject({ peers: [], tailnetPeers: [{ ...expected, approved: true }] });
  expect(dial).toHaveBeenCalledWith(there.ip, expect.anything(), there.node);
  expect(await other.links.catalogs()).toEqual([]);
  there.signedIn = false;
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ id: there.node, online: false, approved: true }] });
  expect(await (await change(false)).json()).toMatchObject({ peers: [], tailnetPeers: [] });
  expect(here.approvedNodes.size).toBe(0);
});

it("revokes a live tailnet peer, closes its sessions and rejects stale catalog and status responses", async () => {
  const { local, other, here, there, change, view, fromOther, account } = await discovered();
  const own = await machine("Backup", account);
  await own.links.signIn();
  await linked(own.links, local.links);
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const { project } = await other.client.createProject({ name: "Private" });
  const catalog = () => local.links.catalogs({ allowStale: true });
  // Let the initial project list arrive on the same schedule as the peer handshake.
  await vi.waitFor(async () => {
    const group = (await local.links.catalogs()).find(p => p.id === other.links.id);
    expect(group?.projects).toMatchObject([{ id: project.id }]);
  }, { timeout: 5_000 });
  expect((await other.links.request(local.links.id, "/api/devices/tailnet-peers", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: there.node, approved: false }),
  })).status).toBe(403);
  expect((await fetch(local.baseUrl + "/api/devices/peers/" + other.links.id, {
    method: "DELETE", headers: { authorization: "Bearer " + local.token },
  })).status).toBe(403);
  expect(here.approvedNodes.has(there.node)).toBe(true);
  const outgoing = new WebSocket(local.remote(other.links).wsUrl());
  const incoming = new WebSocket(other.remote(local.links).wsUrl());
  await Promise.all([once(outgoing, "open"), once(incoming, "open")]);

  const oldStatus = await here.status();
  let resume!: (status: NetStatus) => void;
  vi.spyOn(here, "status").mockImplementationOnce(() => new Promise<NetStatus>(resolve => { resume = resolve; }));
  const poll = local.links.refresh();
  await vi.waitFor(() => expect(resume).toBeDefined());
  const oldRequest = local.links.request.bind(local.links);
  let finish!: (response: Response) => void;
  const pendingRequest = vi.spyOn(local.links, "request").mockImplementation((id, path, ...args) => id === other.links.id && path === "/api/projects"
    ? new Promise<Response>(resolve => { finish = resolve; }) : oldRequest(id, path, ...args));
  const loading = local.links.catalogs();
  await vi.waitFor(() => expect(finish).toBeDefined());
  expect(await (await change(false)).json()).toMatchObject({ peers: [{ id: own.links.id }], tailnetPeers: [{ approved: false }] });
  resume(oldStatus);
  await poll;
  pendingRequest.mockRestore();
  finish(Response.json(await other.client.projects()));
  expect((await loading).map(p => p.id)).toEqual([own.links.id]);
  await vi.waitFor(() => expect([outgoing.readyState, incoming.readyState]).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]));
  expect((await catalog()).map(p => p.id)).toEqual([own.links.id]);
  expect(local.ctx.db.prepare("SELECT projects FROM device_peers WHERE node=?").get(there.node)).toEqual({ projects: null });
  await expect(local.links.request(other.links.id, "/api/projects")).rejects.toMatchObject({ status: 404 });
  expect((await fromOther("/api/projects")).status).toBe(403);
  expect((await fromOther("/hello", await other.links.identity())).status).toBe(403);
  expect(await view()).toMatchObject({ peers: [{ id: own.links.id }] });
});

it("supports reapproval by stable node ID and purges an offline peer when its grant is lost", async () => {
  const { local, other, here, there, change, view, fromOther } = await discovered();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await view();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  there.signedIn = false;
  expect(await view()).toMatchObject({ peers: [{ online: false }], tailnetPeers: [{ id: there.node, approved: true, online: false }] });
  expect(await (await change(false)).json()).toMatchObject({ peers: [], tailnetPeers: [] });
  there.signedIn = true;
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ id: there.node, approved: false }] });
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);

  // A missing approval from a restarted helper cannot expose saved projects or keep existing sessions alive.
  const status = await here.status();
  vi.spyOn(here, "status").mockResolvedValue({ ...status, peers: status.peers.map(p => ({ ...p, approved: undefined })) });
  expect(await view()).toMatchObject({ peers: [], tailnetPeers: [{ approved: false }] });
  expect(await local.links.catalogs({ allowStale: true })).toEqual([]);
  expect((await fromOther("/api/projects")).status).toBe(403);
});

const drivePath = "/api/connectors/google-drive";
const studioDrive = { configured: true, connected: true, connecting: false, allowLinked: true, account: "studio-private@example.com" };
function driveRequest(base: string, token: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(base + drivePath + path, {
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
  });
}

it("blocks workspace tokens and spoofed peer headers from Connectors locally and through the editor proxy", async () => {
  const { studio, laptop } = await paired();
  const status = vi.spyOn(connector("google-drive"), "status").mockReturnValue(studioDrive);
  const proxy = laptop.baseUrl + "/api/devices/to/" + studio.links.id;
  const forged = { "x-scarlet-peer": "1", "x-scarlet-connector-peer": "1" };
  for (const [base, token] of [[studio.baseUrl, studio.token], [proxy, laptop.token]] as const) {
    expect((await driveRequest(base, token, "/status")).status).toBe(403);
    expect((await driveRequest(base, token, "/search", {}, forged)).status).toBe(403);
    expect((await driveRequest(base, token, "/projects/prj_test/imports", undefined, forged)).status).toBe(403);
  }
  expect((await driveRequest(studio.baseUrl, editorToken(studio.ctx), "/status", undefined, forged)).status).toBe(403);
  expect((await fetch(proxy + drivePath + "/status?token=" + editorToken(laptop.ctx))).status).toBe(403);
  expect(status).not.toHaveBeenCalled();
});

it("keeps Connectors private from another account even after both computers approve project access", async () => {
  const { local, other, here, change, view, fromOther } = await discovered();
  const status = vi.spyOn(connector("google-drive"), "status").mockReturnValue(studioDrive);
  expect((await fromOther(drivePath + "/status")).status).toBe(403);
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  await view();
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const proxy = other.baseUrl + "/api/devices/to/" + local.links.id;
  const editor = editorToken(other.ctx);
  expect((await fromOther("/api/projects")).ok).toBe(true);
  expect((await driveRequest(proxy, editor, "/status")).status).toBe(403);
  expect((await driveRequest(proxy, editor, "/search", {})).status).toBe(403);
  expect((await fromOther(drivePath + "/projects/prj_test/imports")).status).toBe(403);
  expect(status).not.toHaveBeenCalled();
});

it("lets a same-account editor import from Drive directly on the Studio only after opt-in, without exposing account controls", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await remote.createProject({ name: "Drive interview" });
  const proxy = laptop.baseUrl + "/api/devices/to/" + studio.links.id;
  const editor = editorToken(laptop.ctx);
  const drive = connector("google-drive");
  const status = vi.spyOn(drive, "status").mockReturnValue({ ...studioDrive, allowLinked: false });
  const credential = vi.spyOn(driveAuth, "googleDriveToken").mockResolvedValue("studio-access");
  const imports = `/projects/${project.id}/imports`;
  const bytes = execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=blue:size=320x180:d=1",
    "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
  const sha256Checksum = createHash("sha256").update(bytes).digest("hex");
  const file = { id: "drive-123", name: "Camera.mp4", size: bytes.length, resourceKey: "0-k" };
  const meta = { ...file, size: String(file.size), mimeType: "video/mp4", capabilities: { canDownload: true }, sha256Checksum };
  const importId = crypto.randomUUID();
  const selection = { files: [{ ...file, importId }] };
  const originalFetch = globalThis.fetch;
  const googleRequests: string[] = [];
  // Keep both engines and the link real. Only the final hop to Google returns fixture bytes.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "www.googleapis.com") return originalFetch(input, init);
    googleRequests.push(url.pathname + (url.searchParams.get("alt") === "media" ? "?alt=media" : ""));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer studio-access");
    if (url.pathname.endsWith("/files")) return Response.json({ files: [meta] });
    expect(new Headers(init?.headers).get("X-Goog-Drive-Resource-Keys")).toBe(file.id + "/" + file.resourceKey);
    return url.searchParams.get("alt") === "media" ? new Response(bytes) : Response.json(meta);
  });

  expect(await (await driveRequest(proxy, editor, "/status")).json()).toEqual({
    configured: false, connected: false, connecting: false, allowLinked: false,
  });
  expect((await driveRequest(proxy, editor, "/search", {})).status).toBe(403);
  expect((await driveRequest(proxy, editor, imports, selection)).status).toBe(403);
  expect(credential).not.toHaveBeenCalled();

  status.mockReturnValue(studioDrive);
  expect(await (await driveRequest(proxy, editor, "/status")).json()).toEqual({
    configured: true, connected: true, connecting: false, allowLinked: true,
  });
  const controls = [
    vi.spyOn(drive, "connect").mockResolvedValue({ authUrl: "https://example.test" }),
    vi.spyOn(drive, "cancel").mockReturnValue(studioDrive),
    vi.spyOn(drive, "disconnect").mockReturnValue(studioDrive),
    vi.spyOn(drive, "setLinked").mockReturnValue(studioDrive),
  ];
  for (const path of ["/connect", "/cancel", "/disconnect", "/linked"]) {
    expect((await driveRequest(proxy, editor, path, { allow: false })).status).toBe(403);
  }
  for (const control of controls) expect(control).not.toHaveBeenCalled();
  expect(await (await driveRequest(proxy, editor, "/search", { query: "Camera" })).json()).toEqual({ files: [file] });
  expect((await driveRequest(proxy, editor, imports, selection)).status).toBe(202);
  await vi.waitFor(() => {
    expect(studio.ctx.repos.projects.importedMedia(project.id, importId)).toMatchObject({
      name: file.name, kind: "video", width: 320, height: 180, hash: sha256Checksum,
    });
  }, { timeout: 6_000 });
  const clip = studio.ctx.repos.projects.importedMedia(project.id, importId)!;
  expect(await readFile(join(studio.ctx.paths.media(project.id), clip.path))).toEqual(bytes);
  expect(await (await driveRequest(proxy, editor, imports)).json()).toEqual([]);
  expect(googleRequests).toEqual(["/drive/v3/files", "/drive/v3/files/drive-123", "/drive/v3/files/drive-123?alt=media"]);
  expect(credential.mock.calls.map(([ctx]) => ctx === studio.ctx)).toEqual([true, true, true]);
  expect(laptop.ctx.repos.projects.importedMedia(project.id, importId)).toBeFalsy();
  expect(laptop.links.sends.list()).toEqual([]);
});

it("keeps linked footage paths here while sharing the project, edits and original bytes", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await studio.client.createProject({ name: "Footage" });
  const path = join(studio.root, "original.mov");
  await writeFile(path, "sample footage");
  const media = studio.ctx.repos.projects.putMedia(project.id, { id: "med_camera", name: "Camera.mov", path, kind: "video", storage: "linked" }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, media.id, [{ start: 0, end: 1 }]), { parent: null });
  const remoteExport = await (await fetch(remote.otioUrl(project.id, version))).json();
  expect(JSON.stringify(remoteExport)).toContain('"target_url":"original.mov"');
  expect(await (await fetch(studio.client.otioUrl(project.id, version))).text()).toContain("file://");
  const replies = [
    remoteExport,
    await remote.project(project.id), await remote.projectInfo(project.id), await remote.workspace(project.id),
    await remote.updateProject(project.id, { name: "Updated" }),
    await (await laptop.links.request(studio.links.id, `/api/projects/${project.id}/media`)).json(),
  ];
  for (const reply of replies) {
    expect(JSON.stringify(reply)).toContain(media.id);
    expect(JSON.stringify(reply)).not.toContain(studio.root);
  }
  expect((await studio.client.project(project.id)).project.media[0]?.path).toBe(path);
  for (const route of ["/api/tasks/tsk_local/prompt", `/api/projects/${project.id}/tasks/tsk_local/prompt`]) {
    expect((await laptop.links.request(studio.links.id, route)).status).toBe(403);
  }
  const playback = await fetch(remote.mediaFileUrl(media.id));
  expect(await playback.text()).toBe("sample footage");
});

it("handles an earlier move before startup resumes requests and leaves subsequent local work alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-older-move-"));
  const open = () => createApp({ dataDir: root, env: {}, log: () => {} }).ctx;
  let ctx = open();
  clean.push(async () => { await ctx.close(); await rm(root, { recursive: true, force: true }); });
  const projectId = "prj_earlier";
  ctx.db.exec("CREATE TABLE linked_incoming (target TEXT, state TEXT); INSERT INTO linked_incoming VALUES ('prj_earlier','done')");
  ctx.repos.projects.insert({ ...createProject("Earlier move"), id: projectId });
  const request = () => createTask(ctx, { projectId, kind: "edit", agent: "claude", instruction: "Finish",
    createdBy: { type: "human", name: "Editor" }, state: "done", wordsRead: true });
  const imported = request();
  ctx.repos.tasks.put({ ...imported, continueWhenReady: true, needsTranscripts: ["med_earlier"] });
  ctx.repos.transcripts.put({ id: "trs_earlier", projectId, mediaId: "med_earlier", segments: [] });
  await ctx.close();
  ctx = open();
  expect(ctx.repos.tasks.get(imported.id)?.context.fromLinkedComputer).toBe(true);
  expect(ctx.repos.tasks.get(imported.id)?.continueWhenReady).toBeUndefined();
  expect(ctx.repos.tasks.get(imported.id)?.retryTaskId).toBeUndefined();
  const local = request();
  ctx.repos.tasks.put({ ...local, continueWhenReady: true, needsTranscripts: ["med_earlier"] });
  await ctx.close();
  ctx = open();
  expect(ctx.repos.tasks.get(local.id)?.context.fromLinkedComputer).toBeFalsy();
  expect(ctx.repos.tasks.get(local.id)?.retryTaskId).toBeTruthy();
});

it("deletes only the confirmed project copy across the link and keeps linked originals on disk", async () => {
  const { laptop, studio } = await paired();
  const remote = laptop.remote(studio.links);
  const { project } = await remote.createProject({ name: "Studio interview" });
  const { ctx } = studio;
  ctx.paths.ensureProject(project.id);
  const dir = ctx.paths.media(project.id);
  const outside = join(studio.root, "original.mov");
  await writeFile(outside, "original");
  await writeFile(join(dir, "med_camera.mov"), "video");
  ctx.repos.projects.putMedia(project.id, { id: "med_camera", name: "Camera.mov", path: "med_camera.mov", kind: "video" }, "ready");
  ctx.repos.projects.putMedia(project.id, { id: "med_link", name: "Original.mov", path: outside, kind: "video", storage: "linked" }, "ready");
  ctx.repos.transcripts.put({ id: "trs_camera", projectId: project.id, mediaId: "med_camera", segments: [] });
  const remove = (id: string, name: string, storage: string) =>
    fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${project.id}/library-videos/${id}`, {
      method: "DELETE", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
      body: JSON.stringify({ name, storage }),
    });

  const listing = await remote.libraryMedia();
  expect(listing.projects[0]!.files).toHaveLength(2);
  expect(listing.projects[0]!.files.every(f => !f.file)).toBe(true);
  expect((await remove("med_camera", "Camera.mov", "linked")).status).toBe(409);
  expect(await readFile(join(dir, "med_camera.mov"), "utf8")).toBe("video");
  const deleted = await remove("med_camera", "Camera.mov", "library");
  expect([deleted.status, await deleted.json()]).toEqual([200, {}]);
  expect(await readdir(dir)).toEqual([]);
  expect(ctx.repos.transcripts.get("trs_camera")).toBeNull();
  expect((await remote.libraryMedia()).projects[0]!.files.map(f => f.id)).toEqual(["med_link"]);
  expect((await remove("med_link", "Original.mov", "linked")).status).toBe(200);
  expect(await readFile(outside, "utf8")).toBe("original");
  expect((await remote.libraryMedia()).projects[0]!.files).toEqual([]);
});

it("lists videos on a linked computer without leaking paths and adds them to a new project across the link", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const remote = laptop.remote(studio.links);
  const { project: sourceProject } = await remote.createProject({ name: "Studio shoot" });
  studio.ctx.paths.ensureProject(sourceProject.id);
  const sourceFile = join(studio.ctx.paths.media(sourceProject.id), "med_clip.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=320x180:d=1", "-c:v", "libx264", "-y", sourceFile]);
  studio.ctx.repos.projects.putMedia(sourceProject.id, {
    id: "med_clip", name: "Interview A-cam.mp4", path: "med_clip.mp4", kind: "video", duration: 1, hash: "hash-a",
  }, "ready");

  const listing = await remote.libraryMedia();
  const item = listing.projects.find(p => p.id === sourceProject.id)?.files[0];
  expect(item).toMatchObject({ id: "med_clip", name: "Interview A-cam.mp4", kind: "video", hash: "hash-a" });
  expect(item?.file).toBeUndefined();

  // Passing a raw filesystem path over the link stays forbidden on the receiving computer.
  const rawPath = await laptop.links.request(studio.links.id, `/api/projects/${sourceProject.id}/media/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: sourceFile }),
  });
  expect(rawPath.status).toBe(403);

  // Adding the remote video by mediaId into a brand new project on studio succeeds without sending any file bytes or paths.
  const { project: targetProject } = await remote.createProject({ name: "Recut" });
  const { media } = await remote.importMedia(targetProject.id, { mediaId: "med_clip", importId: crypto.randomUUID() });
  expect(media).toMatchObject({ name: "Interview A-cam.mp4", kind: "video", width: 320, height: 180 });
  expect(media.id).not.toBe("med_clip");
  expect(media.storage).toBeUndefined();
  expect((await remote.media(targetProject.id)).media.map(m => m.id)).toEqual([media.id]);
});

function deviceRequest(local: { baseUrl: string; token: string }, path: string, method = "GET", body?: unknown) {
  return fetch(local.baseUrl + "/api/devices" + path, {
    method,
    headers: { authorization: "Bearer " + local.token, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

it("receives selected project and folder videos on this computer with their original names and bytes, once per import", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const { project } = await laptop.client.createProject({ name: "Recut" });
  studio.ctx.paths.ensureProject(shoot.id);
  const folder = join(studio.root, "Shared recordings");
  await mkdir(folder, { recursive: true });
  await studio.client.updateSettings({ remoteVideoFolders: [folder] });
  const camera = join(studio.ctx.paths.media(shoot.id), "med_camera.mp4");
  const screen = join(folder, "Screen.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=180x320:d=1", "-c:v", "libx264", "-y", camera]);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:size=320x180:d=1", "-c:v", "libx264", "-y", screen]);
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_camera", name: "Interview A-cam.mp4", path: "med_camera.mp4", kind: "video",
  }, "ready");

  const listing = await laptop.remote(studio.links).libraryMedia();
  expect(listing.canSendVideos).toBe(true);
  const videos = [
    { source: "project", id: listing.projects[0]!.files[0]!.id, importId: crypto.randomUUID() },
    { source: "folder", id: listing.folderVideos![0]!.id, importId: crypto.randomUUID() },
  ];
  const request = () => deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id, videos });
  const started = await request();
  expect([started.status, await started.json()]).toEqual([202, { ok: true }]);
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]), { timeout: 20_000 });
  // The landscape video wins over the portrait recording that got here first.
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.header(project.id)?.settings).toMatchObject({
    width: 320, height: 180, aspect: "16:9",
  }), { timeout: 6_000 });
  for (const [index, path] of [camera, screen].entries()) {
    const clip = laptop.ctx.repos.projects.importedMedia(project.id, videos[index]!.importId);
    const original = await readFile(path);
    expect(clip).toMatchObject({
      name: index === 0 ? "Interview A-cam.mp4" : "Screen.mp4", kind: "video",
      hash: createHash("sha256").update(original).digest("hex"),
    });
    const local = await fetch(laptop.client.mediaFileUrl(clip!.id));
    expect(Buffer.from(await local.arrayBuffer())).toEqual(original);
  }

  // A lost response may cause New project to repeat the request after both videos have already arrived.
  expect((await request()).status).toBe(202);
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]), { timeout: 10_000 });
  expect((await laptop.client.media(project.id)).media).toHaveLength(2);
  expect((await studio.client.media(shoot.id)).media.map(m => m.id)).toEqual(["med_camera"]);

  // Turning off a shared folder revokes even a selection made while the folder was still enabled.
  await studio.client.updateSettings({ remoteVideoFolders: [] });
  const revoked = await deviceRequest(laptop, "/receive", "POST", {
    source: studio.links.id, projectId: project.id, videos: [{ ...videos[1], importId: crypto.randomUUID() }],
  });
  expect(revoked.status).toBe(404);
  expect(studio.links.sends.list()).toEqual([]);
});

it("drops a pending video transfer from an in-flight progress check when approval is revoked", async () => {
  const { local, other, here, change, fromOther } = await discovered();
  await local.links.refresh();
  await other.links.refresh();
  await other.links.setApproval(here.node, true);
  expect((await change(true)).ok).toBe(true);
  await linked(local.links, other.links);
  const { project } = await local.client.createProject({ name: "Recut" });
  const { project: shoot } = await other.client.createProject({ name: "Shoot" });
  const path = join(other.root, "original.mp4");
  await writeFile(path, "footage");
  other.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_pending", name: "Pending.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  // Hold the transfer at its first request until the editor revokes access.
  const receive = vi.spyOn(local.links.incomingSends, "receive").mockImplementation(async () => new Response(null, { status: 503 }));
  const body = { source: other.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_pending", importId: crypto.randomUUID() }] };
  expect((await deviceRequest(local, "/receive", "POST", body)).status).toBe(202);
  await vi.waitFor(() => expect(receive).toHaveBeenCalled());
  expect(await local.links.videoRequests.list()).toMatchObject([{ source: other.links.id, name: "Pending.mp4" }]);
  const request = local.links.request.bind(local.links);
  let fail!: () => void;
  vi.spyOn(local.links, "request").mockImplementation((id, path, ...args) => path === "/videos/sends"
    ? new Promise<Response>((_, reject) => { fail = () => reject(new Error("Disconnected")); }) : request(id, path, ...args));
  const progress = deviceRequest(local, "/sends");
  await vi.waitFor(() => expect(fail).toBeDefined());
  expect((await change(false)).ok).toBe(true);
  fail();
  expect(await (await progress).json()).toEqual({ sends: [] });
  expect((await deviceRequest(local, "/receive", "POST", body)).status).toBe(404);
  expect((await fromOther("/videos/sends")).status).toBe(403);
  expect((await local.client.media(project.id)).media).toEqual([]);
});

it("keeps incoming video progress and controls scoped to the computer that requested the videos", async () => {
  const { laptop, studio, account } = await paired();
  const other = await machine("Office", account);
  await other.links.signIn();
  await linked(other.links, studio.links);
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "original.mp4");
  await writeFile(path, "footage");
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_original", name: "Recording.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  // Keep the transfer pending deterministically, even on a fast loopback connection.
  const receive = laptop.links.incomingSends.receive.bind(laptop.links.incomingSends);
  vi.spyOn(laptop.links.incomingSends, "receive").mockImplementation((peer, url, req) =>
    url.pathname.endsWith("/open") ? Promise.resolve(new Response(null, { status: 503 })) : receive(peer, url, req));
  const body = {
    source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_original", importId: crypto.randomUUID() }],
  };
  const progress = async () => (await (await deviceRequest(laptop, "/sends")).json() as { sends: FileSend[] }).sends;
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  const sends = await progress();
  expect(sends).toMatchObject([{
    source: studio.links.id, destination: laptop.links.id, projectId: project.id, name: "Recording.mp4", files: 1,
  }]);
  expect(JSON.stringify(sends)).not.toContain(studio.root);
  const id = sends[0]!.id;
  expect(await (await other.links.request(studio.links.id, "/videos/sends")).json()).toEqual({ sends: [] });
  expect((await other.links.request(studio.links.id, "/videos/sends/" + id, { method: "DELETE" })).status).toBe(404);
  const control = "/receive/" + studio.links.id + "/" + id;
  expect((await deviceRequest(laptop, control, "PUT", { paused: true })).status).toBe(200);
  expect(await progress()).toMatchObject([{ id, state: "paused" }]);
  expect((await deviceRequest(laptop, control, "PUT", { paused: false })).status).toBe(200);
  expect((await progress())[0]?.state).not.toBe("paused");
  expect((await deviceRequest(laptop, control, "DELETE")).status).toBe(200);
  expect(await progress()).toEqual([]);
  expect(studio.links.sends.list()).toEqual([]);
  expect((await laptop.client.media(project.id)).media).toEqual([]);
});

it("explains how to update a linked computer that can list videos but cannot send them", async () => {
  const { laptop, studio } = await paired();
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const request = laptop.links.request.bind(laptop.links);
  vi.spyOn(laptop.links, "request").mockImplementation((id, path, ...args) => path === "/videos/send"
    ? Promise.resolve(new Response(null, { status: 403 }))
    : request(id, path, ...args));
  const response = await deviceRequest(laptop, "/receive", "POST", {
    source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_camera", importId: crypto.randomUUID() }],
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "update_required", message: expect.stringContaining("Update Scarlet") } });
  expect(await (await deviceRequest(laptop, "/sends")).json()).toEqual({ sends: [] });
});

it("rejects remote paths, third-party destinations and videos no longer available to the linked picker", async () => {
  const { laptop, studio } = await paired();
  const { project } = await laptop.client.createProject({ name: "Local" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "private.mp4");
  await writeFile(path, "private");
  for (const id of ["audio", "generated", "failed", "camera"]) {
    studio.ctx.repos.projects.putMedia(shoot.id, {
      id, name: "Recording.mp4", path, kind: id === "audio" ? "audio" : "video", storage: "linked",
      ...(id === "generated" && { provenance: { by: "scarlet" as const } }),
    }, id === "failed" ? "failed" : "ready");
  }
  const video = { id: "camera", source: "project", importId: crypto.randomUUID() };
  const ask = (body: unknown) => laptop.links.request(studio.links.id, "/videos/send", jsonRequest(body));
  const body = { projectId: project.id, videos: [video] };
  expect((await ask({ ...body, destination: crypto.randomUUID() })).status).toBe(400);
  expect((await ask({ ...body, videos: [{ ...video, path }] })).status).toBe(400);
  expect((await studio.links.request(laptop.links.id, "/api/devices/receive", jsonRequest({ ...body, source: studio.links.id }))).status).toBe(403);
  const taskRequest = await fetch(laptop.baseUrl + "/api/devices/receive", {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json", [TASK_HEADER]: "tsk_edit" },
    body: JSON.stringify({ ...body, source: studio.links.id }),
  });
  expect(taskRequest.status).toBe(403);
  expect((await deviceRequest(laptop, "/receive", "POST", { ...body, projectId: "missing", source: studio.links.id })).status).toBe(404);
  for (const id of ["audio", "generated", "failed", "missing"]) {
    const rejected = await ask({ ...body, videos: [video, { ...video, id, importId: crypto.randomUUID() }] });
    expect(rejected.status).toBe(404);
    expect(await rejected.text()).not.toContain(studio.root);
  }
  await studio.client.deleteProject(shoot.id);
  expect((await ask(body)).status).toBe(404);
  expect(studio.links.sends.list()).toEqual([]);
});

it("saves transferred videos into the peer's default video folder and lets another computer pick and import them after the original project is deleted", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const remote = laptop.remote(studio.links);
  const localClip = join(laptop.root, "Transferred_Clip.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=purple:size=320x180:d=1", "-c:v", "libx264", "-y", localClip]);

  // Send a video from laptop to a remote project on studio (same proxy upload route used by New project / Media).
  const { project: firstProject } = await remote.createProject({ name: "Initial Transfer" });
  const uploadRes = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${firstProject.id}/media/import`, {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ path: localClip, name: "Transferred_Clip.mp4" }),
  });
  expect(uploadRes.status).toBe(201);

  // Even after the initial project is trashed, the transferred video remains available in studio's default Scarlet folder.
  await remote.deleteProject(firstProject.id);
  const listing = await remote.libraryMedia();
  expect(listing.projects).toEqual([]);
  const transferred = listing.folderVideos?.find(v => v.name === "Transferred_Clip.mp4");
  expect(transferred).toMatchObject({ name: "Transferred_Clip.mp4", folderName: "Scarlet", isDefaultFolder: true });
  expect(JSON.stringify(listing)).not.toContain(studio.root);

  // Thumbnail frame and folderVideoId import both work cleanly across the peer link.
  const thumbRes = await fetch(remote.folderVideoFrameUrl(transferred!.id, 120));
  expect(thumbRes.status).toBe(200);
  expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");

  const { project: secondProject } = await remote.createProject({ name: "Follow-up Cut" });
  const { media } = await remote.importMedia(secondProject.id, { folderVideoId: transferred!.id, importId: crypto.randomUUID() });
  expect(media).toMatchObject({ name: "Transferred_Clip.mp4", kind: "video", width: 320, height: 180 });

  // Local folder settings endpoint is blocked across the peer link and /api/settings strips local folder paths.
  const blocked = await laptop.links.request(studio.links.id, "/api/settings/video-folders");
  expect(blocked.status).toBe(403);
  const remoteSettings = await remote.settings();
  expect(remoteSettings.settings.remoteVideoFolders).toEqual([]);
});

it("reads Windows and Linux enclosure types and still links peers that omit or add a hardware type", () => {
  expect(["12\r\n10\r\n", "31", "7", "13", "23", "2"].map(chassisKind)).toEqual(["laptop", "laptop", "desktop", "all-in-one", "server", undefined]);
  expect(macBatteryIsBuiltIn('+-o AppleSmartBattery\n  "built-in" = Yes\n')).toBe(true);
  expect(macBatteryIsBuiltIn('+-o AppleSmartBattery\n  "built-in" = No\n')).toBe(false);
  expect(macBatteryIsBuiltIn("")).toBe(false);
  const legacy = { id: "11111111-1111-4111-8111-111111111111", name: "Cut room" };
  expect(Hello.parse(legacy)).toEqual(legacy);
  expect(Hello.parse({ ...legacy, kind: "future-hardware" })).toEqual(legacy);
});

it("links computers signed in to one account, edits live, lists projects while offline, and removes a computer",async()=>{
  // How long each step took, printed only if the test fails (Windows CI runs it many times slower than a Mac).
  const t0=Date.now(), marks:string[]=[], mark=(step:string)=>marks.push(`${Date.now()-t0} ms  ${step}`);
  onTestFailed(()=>{console.log("linked computers steps:\n"+marks.join("\n"));});
  const account=new Account();
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account), stranger=await machine("Neighbour",account,"someone-else");
  mark("machines up");
  expect(await studio.links.view()).toMatchObject({state:"off",device:{name:"Mac Studio"},peers:[]});
  expect(await studio.links.signIn()).toMatchObject({state:"signingIn",authURL:expect.stringContaining("/a/")});
  account.approve=true;
  for (const c of account.computers.values()) if (c.asked) c.signedIn=true;
  expect(await studio.links.view()).toMatchObject({state:"on",account:"editor@example.com",peers:[]});
  mark("studio signed in");
  await laptop.links.signIn(); await stranger.links.signIn();
  await linked(studio.links,laptop.links);
  mark("linked");
  // Someone else's computer, though signed in, is never listed or let in.
  expect((await laptop.links.view()).peers.map(p=>p.name)).toEqual(["Mac Studio"]);
  expect(studio.links.peers().map(p=>p.name)).toEqual(["MacBook Pro"]);
  // A request that didn't come through the account, or that names itself, is refused.
  const link=[...account.computers.values()].find(c=>c.options.hostname==="scarlet-mac-studio")!;
  const refused=await fetch("http://"+link.options.forward+"/api/projects",{headers:{"x-scarlet-computer":"node2","x-scarlet-net":"guess"}});
  expect(refused.status).toBe(403);
  mark("refused a forged caller");
  const remote=laptop.remote(studio.links);
  const {project}=await remote.createProject({name:"Studio interview"});
  mark("created a project remotely");
  const socket=new WebSocket(remote.wsUrl());
  await once(socket,"open");
  const updated= new Promise<void>((resolve,reject)=>{
    socket.on("error",reject);
    socket.on("message",data=>{const event=JSON.parse(data.toString());if(event.type==="project.updated" && event.project?.name==="Revised cut") resolve();});
  });
  const subscribed=once(socket,"message"); socket.send(JSON.stringify({type:"subscribe",projectId:project.id})); await subscribed;
  await remote.updateProject(project.id,{name:"Revised cut"}); await updated; socket.close();
  mark("live edit and event arrived");
  expect((await studio.client.projects()).projects[0]?.name).toBe("Revised cut");
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  mark("listed projects");
  // Asleep: still listed, with its projects as they were.
  link.online=false;
  await laptop.links.refresh();
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:false,projects:[{id:project.id}]});
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false,projects:1}]);
  await expect(remote.projects()).rejects.toThrow();
  mark("offline listing");
  // Gone without Tailscale noticing yet (a lid just closed): offline as soon as it doesn't answer.
  link.online=true; await laptop.links.refresh();
  const answer=Computer.prototype.proxy; link.proxy=()=>Promise.reject(new Error("asleep"));
  await expect(remote.projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false}]);
  link.proxy=answer;
  (laptop.links as unknown as {unreachable:Map<string,number>}).unreachable.clear();
  await laptop.links.refresh();
  mark("unreachable shown offline");
  await laptop.links.remove(studio.links.id);
  await expect(remote.projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toEqual([]);
  expect((await studio.links.view()).peers).toEqual([]);
  mark("removed");
  // Signing out leaves nothing reachable.
  await studio.links.signOut();
  expect(await studio.links.view()).toMatchObject({state:"off"});
  mark("signed out");
},60000);

it("keeps a computer and its projects listed, offline, when it drops out of the account or this computer's link goes down, and reconnects",async()=>{
  const {studio,laptop,account}=await paired();
  const {project}=await studio.client.createProject({name:"Studio interview"});
  expect((await laptop.links.catalogs())[0]).toMatchObject({online:true,projects:[{id:project.id}]});
  const nets=[...account.computers.values()];
  const studioNet=nets.find(c=>c.options.hostname==="scarlet-mac-studio")!, laptopNet=nets.find(c=>c.options.hostname==="scarlet-macbook-pro")!;
  // Tailscale stops listing it (its key expired, or it left the account for a while): offline, never gone.
  studioNet.signedIn=false;
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",kind:"mac-studio",online:false,projects:1}]);
  expect(await laptop.links.catalogs()).toMatchObject([{kind:"mac-studio",online:false,projects:[{id:project.id}]}]);
  // This computer's own link goes down: the computers it knows stay listed, offline.
  const status=laptopNet.status.bind(laptopNet);
  laptopNet.status=()=>Promise.reject(new Error("link down"));
  expect(await laptop.links.view()).toMatchObject({state:"starting",peers:[{name:"Mac Studio",online:false,projects:1}]});
  expect(await laptop.links.catalogs()).toMatchObject([{online:false,projects:[{id:project.id}]}]);
  laptopNet.status=status;
  studioNet.signedIn=true;
  // Didn't answer a moment ago: left alone for half a minute, unless Reconnect is pressed.
  const answer=Computer.prototype.proxy; studioNet.proxy=()=>Promise.reject(new Error("asleep"));
  await expect(laptop.remote(studio.links).projects()).rejects.toThrow();
  expect((await laptop.links.view()).peers).toMatchObject([{name:"Mac Studio",online:false}]);
  studioNet.proxy=answer;
  await studio.client.updateProject(project.id,{name:"Revised cut"});
  expect((await laptop.links.reconnect(studio.links.id)).peers).toMatchObject([{name:"Mac Studio",online:true,projects:1}]);
  expect(await laptop.links.catalogs()).toMatchObject([{online:true,projects:[{name:"Revised cut"}]}]);
  await expect(laptop.links.reconnect("33333333-3333-4333-8333-333333333333")).rejects.toThrow();
  // Removed is the one way out of the list, short of signing out.
  await laptop.links.remove(studio.links.id);
  expect((await laptop.links.view()).peers).toEqual([]);
},60000);

it("says when this build can't link computers",async()=>{
  const {ctx}=createApp({dataDir:await mkdtemp(join(tmpdir(),"scarlet-linked-")),log:()=>{},env:{}});
  clean.push(()=>ctx.close());
  const links=new DeviceLinks(ctx,1,{name:"Mac Studio",net:null});
  expect(await links.view()).toMatchObject({state:"unavailable"});
  await expect(links.signIn()).rejects.toThrow();
  expect(links.keepAwake()).toBe(false);
});

it("transfers processed handoff WAVs and removes the temporary copies from both computers", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Linked soundtrack" });
  const ctx = studio.ctx;
  ctx.paths.ensureProject(project.id);
  const source = join(ctx.paths.media(project.id), "dialogue.wav");
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=d=1", source]);
  ctx.repos.projects.putMedia(project.id, {
    id: "voice", name: "dialogue.wav", kind: "audio", path: "dialogue.wav", duration: 1, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "voice", [{ start: 0, end: 1 }]), { parent: null });
  const handoff = await laptop.remote(studio.links).handoff(project.id, version, join(laptop.root, "Transfer"), true);
  expect(handoff.processedAudio).toBe(true);
  const waves = handoff.files.filter(file => file.path.startsWith("Processed audio/"));
  expect(waves).toHaveLength(2);
  for (const file of waves) {
    if (!("source" in file)) throw new Error("Missing WAV");
    const data = await readFile(file.source);
    expect(data.length).toBe(file.size);
    expect(data.toString("ascii", 8, 12)).toBe("WAVE");
  }
  expect(await readdir(join(ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
  expect(await readdir(join(laptop.ctx.paths.tmp, "linked-handoffs"))).toEqual([handoff.staging]);
  await laptop.client.delete("/devices/handoffs/" + handoff.staging);
  expect(await readdir(join(laptop.ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
});

it("discards the local download if cancelled while releasing processed audio on the other computer", async () => {
  const local = await machine("Desktop", new Account());
  const stop = new AbortController();
  const staging = crypto.randomUUID();
  const request = vi.spyOn(local.links, "request").mockImplementationOnce(async () => {
    stop.abort();
    return new Response(null, { status: 204 });
  });
  await expect(local.links.handoffs.stage(local.links, "peer", { staging, files: [], mediaBytes: 0 }, stop.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledWith("peer", "/handoff/" + staging, expect.objectContaining({ method: "DELETE" }), expect.anything());
  expect(await readdir(join(local.ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
});

it("stops a processed handoff when the editor cancels the HTTP request and removes unfinished WAVs", async () => {
  const studio = await machine("Desktop", new Account());
  const { project } = await studio.client.createProject({ name: "Interrupted soundtrack" });
  const { ctx } = studio;
  ctx.paths.ensureProject(project.id);
  execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=d=1", join(ctx.paths.media(project.id), "voice.wav")]);
  ctx.repos.projects.putMedia(project.id,
    { id: "voice", name: "voice.wav", kind: "audio", path: "voice.wav", duration: 1, hasAudio: true }, "ready");
  const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "voice", [{ start: 0, end: 1 }]), { parent: null });
  const controller = new AbortController();
  const render = await import("@scarlet/render");
  let stopped = false;
  vi.spyOn(render, "renderProgramAudio").mockImplementationOnce(async (_project, _timeline, _cache, { signal, wavDirectory }) => {
    await writeFile(join(wavDirectory!, "unfinished.wav"), "incomplete");
    controller.abort();
    await once(signal!, "abort", { signal: AbortSignal.timeout(5000) });
    stopped = true;
    throw signal!.reason;
  });
  await expect(studio.client.handoff(project.id, version, join(studio.root, "Transfer"), true, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(async () => {
    expect(stopped).toBe(true);
    expect(await readdir(join(ctx.paths.tmp, "linked-handoffs"))).toEqual([]);
  }, { timeout: 5000 });
});

it("refuses a linked timeline folder when the project computer quietly ignores the request for WAV files", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Old engine" });
  vi.spyOn(studio.links.handoffs, "offer").mockImplementation(async () => Response.json({ files: [], mediaBytes: 0 }));
  await expect(laptop.remote(studio.links).handoff(project.id, "head", join(laptop.root, "Transfer"), true))
    .rejects.toMatchObject({ status: 409, code: "handoff_update_needed" });
});

it("promotes a playback request on a linked computer without opening a second render", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 8, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 8 }]), { parent: null });
  let finish!: () => void, background: (() => boolean) | undefined;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const draw = vi.spyOn(studio.ctx.render, "renderPlaybackSegment").mockImplementation(async (_p, _t, _range, _cache, out) => {
    background = editorFirst.current();
    await ready;
    await writeFile(out, "shared picture");
  });
  const url = laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/projects/" + project.id + "/renders";
  const post = (suffix: string, body: object) => fetch(url + suffix, {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const ticket = crypto.randomUUID();
  const reading = post("?wait=1&priority=standby&ticket=" + ticket, { kind: "playback", quality: "preview", version, range: { start: 0, end: 4 } });
  try {
    await vi.waitFor(() => expect(background?.()).toBe(true));
    expect((await post("/priority", { ticket, priority: "playback", revision: 1 })).status).toBe(204);
    expect(background?.()).toBe(false);
    finish();
    expect(await (await reading).text()).toBe("shared picture");
    expect(draw).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    draw.mockRestore();
  }
});

it("carries preview seek parameters and the exact next keyframe across a device link", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Linked preview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null });
  const draw = vi.spyOn(studio.ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => {
    execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001:duration=2",
      "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=2", "-c:v", "libx264", "-bf", "0", "-g", "15", "-c:a", "aac", out]);
  });
  try {
    const render = studio.ctx.renders.request({ projectId: project.id, version, kind: "full", quality: "preview", range: null });
    await vi.waitFor(() => expect(studio.ctx.repos.renders.get(render.id)?.state).toBe("done"), { timeout: 10_000 });
    const path = `/api/renders/${render.id}/file?fmp4=preview`;
    const linked = (query: string) => fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + path + query, {
      headers: { authorization: "Bearer " + laptop.token, origin: "http://localhost:5173" },
    });
    const first = await linked("&seconds=0.4");
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const next = first.headers.get("X-Scarlet-Next-Start");
    expect(next).toBe("0.5005");
    expect(first.headers.get("Access-Control-Expose-Headers")).toContain("X-Scarlet-Next-Start");
    const tail = `&start=${next}&continue=1&seconds=4`;
    const remote = await linked(tail);
    const local = await fetch(studio.baseUrl + path + tail, { headers: { authorization: "Bearer " + studio.token } });
    expect(remote.headers.get("X-Scarlet-Next-Start")).toBe("end");
    expect(Buffer.from(await remote.arrayBuffer()).equals(Buffer.from(await local.arrayBuffer()))).toBe(true);
  } finally { draw.mockRestore(); }
});

it("identifies the same usage across a linked project move and a move back beside the original in Trash", async () => {
  const { studio, laptop } = await paired();
  const { client: api, ctx } = studio;
  const { project } = await api.createProject({ name: "Interview" });
  const startedAt = new Date().toISOString();
  const task = ctx.repos.tasks.put({
    id: "tsk_edit", projectId: project.id, kind: "edit", instruction: "First cut", agent: AgentId.options[0],
    state: "done", createdAt: startedAt, startedAt, createdBy: { type: "human", name: "Editor" },
    context: {}, hostId: null, changeIds: [], question: null, summary: null,
  });
  const counts = { inputTokens: 5, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1 };
  await api.recordTaskUsage(task.id, { ...counts, startedAt });

  expect(await api.usage()).not.toHaveProperty("entries");
  expect(await api.usage("day", { includeRuns: true })).not.toHaveProperty("entries");
  expect(await api.projectUsage(project.id)).not.toHaveProperty("entries");
  const report = await api.usage("project", { includeRuns: true });
  expect(UsageResponse.parse(report)).toEqual(report);
  expect(report.entries).toEqual([{
    id: expect.stringMatching(/^use_/), projectId: project.id, agent: task.agent, model: null, at: report.total.lastAt, ...counts,
  }]);

  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(move.state, move.error).toBe("done"), { timeout: 10000 });
  const remote = studio.remote(laptop.links);
  expect((await remote.usage("project", { includeRuns: true })).entries).toEqual(report.entries);

  await vi.waitFor(() => expect(laptop.ctx.projectWorkPending(project.id)).toBe(false), { timeout: 10000 });
  const back = laptop.links.moves.start(project.id, studio.links.id);
  await vi.waitFor(() => expect(back.state, back.error).toBe("done"), { timeout: 10000 });
  const returned = await laptop.remote(studio.links).usage("project", { includeRuns: true });
  const target = ctx.repos.projects.summaries()[0]!.id;
  expect(target).not.toBe(project.id);
  const original = report.entries![0]!;
  expect(returned.entries).toHaveLength(2);
  expect(returned.entries).toContainEqual(original);
  const moved = returned.entries!.find(entry => entry.projectId === target)!;
  expect(returned.previousIds?.[moved.id]).toBe(original.id);

  // Only the studio saw the id change, even after the laptop gets the new copy alongside its old one.
  await vi.waitFor(() => expect(ctx.projectWorkPending(target)).toBe(false), { timeout: 10000 });
  const again = studio.links.moves.start(target, laptop.links.id);
  await vi.waitFor(() => expect(again.state, again.error).toBe("done"), { timeout: 10000 });
  const away = await remote.usage("project", { includeRuns: true });
  expect(away.entries).toEqual(expect.arrayContaining([original, moved]));
  expect(away.previousIds?.[moved.id]).toBeUndefined();
}, 30000);

it("moves project records and linked footage, retains a recoverable original, and can move back",async()=>{
  const {studio,laptop}=await paired();
  const {project}=await studio.client.createProject({name:"Documentary"});
  const file=join(studio.root,"camera.mov"), bytes=Buffer.from("original footage fixture");
  await writeFile(file,bytes);
  const id="med_fixture";
  const asset={id,kind:"video",name:"A camera",path:file,storage:"linked",duration:3};
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)").run(id,project.id,JSON.stringify(asset),new Date().toISOString());
  const { note }=await studio.client.createNote(project.id,{time:1,mediaId:id,text:"Keep this answer."});
  await mkdir(studio.ctx.paths.notes(project.id));
  await writeFile(join(studio.ctx.paths.notes(project.id),"notes.txt"),"Director’s notes");
  const { manifest } = await snapshot(studio.ctx, project.id);
  expect(manifestForPeer(manifest)).not.toContain(studio.root);
  const job=studio.links.moves.start(project.id,laptop.links.id);
  await vi.waitFor(()=>expect(job.state,job.error).toBe("done"),{timeout:10000});
  expect(studio.ctx.repos.projects.listDeleted().map(p=>p.id)).toContain(project.id);
  const imported=laptop.ctx.repos.projects.get(project.id)!;
  expect(laptop.ctx.repos.notes.get(note.id)?.text).toBe("Keep this answer.");
  expect(imported.name).toBe(project.name);
  expect(imported.media[0]?.storage).not.toBe("linked");
  expect(await readFile(join(laptop.ctx.paths.media(project.id),imported.media[0]!.path))).toEqual(bytes);
  expect(await readFile(join(laptop.ctx.paths.notes(project.id),"notes.txt"),"utf8")).toBe("Director’s notes");
  // The move can finish before the destination finishes copying the video into its
  // default folder. A new move correctly refuses to snapshot a busy project.
  await vi.waitFor(()=>expect(laptop.ctx.projectWorkPending(project.id)).toBe(false),{timeout:10000});
  const back=laptop.links.moves.start(project.id,studio.links.id);
  await vi.waitFor(()=>expect(back.state,back.error).toBe("done"),{timeout:10000});
  expect(back.reusedFiles).toBeGreaterThanOrEqual(1);
  expect(back.reusedBytes).toBeGreaterThanOrEqual(bytes.length);
  expect(studio.ctx.repos.projects.summaries().map(p=>p.name)).toEqual(["Documentary"]);
  expect(studio.ctx.repos.projects.listDeleted()).toHaveLength(1);
  // The copy that came back and the one in Trash each keep their own versions.
  const branches=studio.ctx.db.prepare("SELECT COUNT(*) n, COUNT(DISTINCT branch_id) ids FROM cut_branches").get() as {n:number;ids:number};
  expect(branches.ids).toBe(branches.n);
},60000);

it("checks again for edits requested while a previous library index is in flight", async () => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const request = laptop.links.request.bind(laptop.links);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let snapshots = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    const response = await request(id, path, ...rest);
    if (path === "/library/index" && ++snapshots === 1) await hold;
    return response;
  });
  const first = laptop.links.library.sync();
  try {
    await vi.waitFor(() => expect(snapshots).toBe(1));
    const { skill } = await studio.client.createSkill({ name: "late-change", content: "Keep pauses." });
    const next = laptop.links.library.sync();
    const also = laptop.links.library.sync();
    release();
    await Promise.all([first, next, also]);
    expect(laptop.ctx.repos.skills.get(skill.id)?.content).toBe(skill.content);
    expect(snapshots).toBe(2);
  } finally { release(); await first; }
});

it.each([true, false])("rechecks a missing skill once and reports it only if still listed (removed: %s)", async removed => {
  const { studio, laptop } = await paired();
  studio.links.library.stop();
  laptop.links.library.stop();
  const { skill } = await studio.client.createSkill({ name: "moving-skill", content: "Keep pauses." });
  const request = laptop.links.request.bind(laptop.links);
  let snapshots = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/library/index") snapshots++;
    if (path === "/library/skill/" + skill.id) {
      if (!removed) return Response.json({ error: { code: "not_found", message: "Shared asset not found" } }, { status: 404 });
      await studio.client.deleteSkill(skill.id);
    }
    return request(id, path, ...rest);
  });
  await laptop.links.library.sync();
  expect(snapshots).toBe(2);
  expect(laptop.logs.filter(line => line.includes("Couldn’t sync skill"))).toHaveLength(removed ? 0 : 1);
  expect(laptop.ctx.repos.skills.get(skill.id)).toBeNull();
});

it("syncs a custom skill, a style with its files, saved LUTs and transitions, including offline deletes",async()=>{
  const {studio,laptop}=await paired();
  const {skill}=await studio.client.createSkill({name:"interview-tone",content:"Keep natural pauses."});
  const {styleGuide}=await studio.client.createStyleGuide({name:"evening",instructions:"Use blue."});
  const lut=await importLut(studio.ctx,{filename:"warm.cube",text:"LUT_3D_SIZE 2\n"+["0 0 0","1 0 0","0 1 0","1 1 0","0 0 1","1 0 1","0 1 1","1 1 1"].join("\n")});
  const {asset}=await studio.client.uploadStyleGuideAsset(styleGuide.id,new Blob(["style reference"]),"reference.txt");
  const bytes=await readFile(new URL("../../../web/public/sample.mp4",import.meta.url));
  vi.spyOn(studio.ctx.render,"probeMedia").mockResolvedValue({kind:"video",duration:1,width:1920,height:1080} as never);
  const transition=await importTransitionPack(studio.ctx,{filename:"wipe.mp4",stream:(async function*(){yield bytes;})()});
  await laptop.links.library.sync();
  // What the library said while syncing, shown if a shared item didn't arrive.
  const said=()=>laptop.logs.concat(studio.logs).filter(l=>l.includes("[devices]")||l.includes("[transitions]")||l.includes("[luts]")).join("\n");
  expect(listTransitionPacks(laptop.ctx).map(p=>p.id),said()).toContain(transition.id);
  expect(await readFile(join(laptop.ctx.paths.styleGuideAssets(styleGuide.id),asset.id,"reference.txt"),"utf8")).toBe("style reference");
  expect(laptop.ctx.repos.skills.get(skill.id)?.content).toEqual(skill.content);
  expect(laptop.ctx.repos.styleGuides.get(styleGuide.id)?.name).toBe(styleGuide.name);
  expect(listLuts(laptop.ctx).map(l=>l.id)).toContain(lut.id);
  await studio.client.deleteSkill(skill.id);
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(skill.id)).toBeNull();
});

/** Two computers that already share one skill, and the rounds of sync that settle an edit made on each. */
async function sharing(content:string) {
  const {studio,laptop}=await paired();
  const settle=async()=>{ for (let i=0;i<3;i++) { await laptop.links.library.sync(); await studio.links.library.sync(); } };
  const {skill}=await studio.client.createSkill({name:"my-style",content});
  await settle();
  return {studio,laptop,settle,id:skill.id};
}
const skillsOn=(m:{ctx:Ctx})=>
  m.ctx.repos.skills.select("coalesce(json_extract(json, '$.source'), '') != 'bundled'").map(s=>[s.id,s.name,s.version,s.content]).sort();
const stockBroll=(m:{ctx:Ctx})=>m.ctx.repos.skills.select("name = 'b-roll'")[0]!;

it("combines edits made to one skill on two computers, keeping both histories",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n\nUse blue.\n");
  await laptop.client.updateSkill(id,{content:"Cut loose.\n\nUse blue.\n"});
  await studio.client.updateSkill(id,{content:"Cut tight.\n\nUse green.\n"});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)).toMatchObject({content:"Cut loose.\n\nUse green.\n"});
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
    expect(m.ctx.repos.skillVersions.list(id).map(v=>v.content)).toEqual(expect.arrayContaining(["Cut loose.\n\nUse blue.\n","Cut tight.\n\nUse green.\n"]));
  }
  expect(skillsOn(studio)).toEqual(skillsOn(laptop));
  const revisions=()=>studio.ctx.db.prepare("SELECT kind,id,time FROM linked_assets ORDER BY id").all();
  const before=revisions(); await settle();
  expect(revisions()).toEqual(before);
});

it("keeps the newer wording when both computers changed the same line, and asks on both until it is settled on one",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.\n\nUse blue.\n");
  await laptop.client.updateSkill(id,{content:"Cut loose.\n\nUse blue.\n"});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{content:"Never cut.\n\nUse blue.\n"});
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toMatchObject({content:"Never cut.\n\nUse blue.\n",
    conflicts:[{computer:"MacBook Pro",content:"Cut loose.\n\nUse blue.\n"}]});
  // An edit made since stays when the other wording is chosen.
  await laptop.client.updateSkill(id,{content:"Never cut.\n\nUse green.\n"});
  const at=laptop.ctx.repos.skills.get(id)!.conflicts![0]!.createdAt;
  await laptop.client.settleSkillConflict(id,{createdAt:at,use:true});
  await settle();
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut loose.\n\nUse green.\n");
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("takes one change of another computer's wording and leaves another, on every computer",async()=>{
  const text=(when:string,cut:string,color:string)=>`---\nname: my-style\ndescription: ${when}\n---\n\n${cut}\n\nMiddle.\n\n${color}\n`;
  const {studio,laptop,settle,id}=await sharing(text("Any video","Cut tight.","Use blue."));
  await laptop.client.updateSkill(id,{content:text("Interviews","Cut loose.","Use green."),description:"Interviews"});
  await new Promise(r=>setTimeout(r,5));
  await studio.client.updateSkill(id,{content:text("Demos","Never cut.","Use red."),description:"Demos"});
  await settle();
  const choose=async(use:boolean,index:number,of:number)=>{
    const {conflicts,version}=studio.ctx.repos.skills.get(id)!;
    await studio.client.settleSkillConflict(id,{createdAt:conflicts![0]!.createdAt,use,change:{index,of,version}});
    await settle();
  };
  await choose(true,0,3);
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toMatchObject({description:"Interviews",content:text("Interviews","Never cut.","Use red."),
    conflicts:[{computer:"MacBook Pro",content:text("Interviews","Cut loose.","Use green.")}]});
  // Pressed twice, or on a page that is behind: never the next change by mistake.
  await expect(choose(true,0,3)).rejects.toThrow("changed");
  await choose(false,0,2);
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.conflicts).toMatchObject([{content:text("Interviews","Never cut.","Use green.")}]);
  await choose(true,0,1);
  for (const m of [studio,laptop]) {
    expect(m.ctx.repos.skills.get(id)?.content).toBe(text("Interviews","Never cut.","Use green."));
    expect(m.ctx.repos.skills.get(id)?.conflicts).toBeUndefined();
  }
});

it("puts a customized skill in the place of the standard one by the same name, with what pointed at it",async()=>{
  const {studio,laptop}=await paired();
  const stock=stockBroll(studio);
  const {project}=await studio.client.createProject({name:"Pinned"});
  const task=createTask(studio.ctx,{projectId:project.id,kind:"edit",agent:"claude",instruction:"Add b-roll",context:{skillIds:[stock.id]},createdBy:{type:"human",name:"Editor"}});
  const mine=stockBroll(laptop);
  await laptop.client.updateSkill(mine.id,{content:"Mine."});
  await studio.links.library.sync();
  expect(skillsOn(studio)).toEqual([[mine.id,"b-roll",2,"Mine."]]);
  expect(studio.ctx.repos.skills.get(stock.id)).toBeNull();
  expect(studio.ctx.repos.tasks.get(task.id)?.context.skillIds).toEqual([mine.id]);
});

it("makes one skill of two that each computer customized under the same name",async()=>{
  const {studio,laptop}=await paired();
  const text=stockBroll(studio).content;
  await studio.client.updateSkill(stockBroll(studio).id,{content:text.replace(/^# .*$/m,"# Always")});
  await laptop.client.updateSkill(stockBroll(laptop).id,{content:text+"\nFramed.\n"});
  for (let i=0;i<4;i++) await Promise.all([laptop.links.library.sync(),studio.links.library.sync()]);
  expect(skillsOn(studio)).toMatchObject([[expect.any(String),"b-roll",expect.any(Number),text.replace(/^# .*$/m,"# Always")+"\nFramed.\n"]]);
  expect(stockBroll(studio).conflicts).toBeUndefined();
  expect(skillsOn(laptop)).toEqual(skillsOn(studio));
});

it("settles on the same skills whatever order edits, renames and syncs happen in",async()=>{
  const {studio,laptop}=await paired(), machines=[studio,laptop];
  let seed=7; const pick=(n:number)=>(seed=(seed*1103515245+12345)%2147483648)%n;
  for (let i=0;i<60;i++) {
    const m=machines[pick(2)]!, mine=skillsOn(m), [id,,,content]=mine[pick(mine.length||1)] ?? [];
    const name="style-"+pick(4), taken=m.ctx.repos.skills.select("name = ?",[name]).length;
    const lines=(content??"").split("\n"); lines[pick(lines.length)]="Rule "+i;
    const act=pick(6);
    if (act===0 || !id) { if (!taken) await m.client.createSkill({name,content:"One\nTwo\nThree\nFour "+i}); }
    else if (act===1) { if (!taken) await m.client.updateSkill(id,{name}); }
    else if (act===2) await m.client.updateSkill(id,{content:lines.join("\n")});
    else if (act===3) await m.client.deleteSkill(id);
    else await m.links.library.sync();
  }
  for (let i=0;i<5;i++) for (const m of machines) await m.links.library.sync();
  expect(skillsOn(studio)).toEqual(skillsOn(laptop));
  const revisions=()=>machines.map(m=>m.ctx.db.prepare("SELECT kind,id,time FROM linked_assets ORDER BY id").all());
  const before=revisions();
  for (const m of machines) await m.links.library.sync();
  expect(revisions()).toEqual(before);
  expect(machines.flatMap(m=>m.logs).filter(l=>l.includes("Couldn’t sync"))).toEqual([]);
},60000);

it("gives a skill an earlier sync renamed its own name back, and the skills that call it",async()=>{
  const {studio,laptop}=await paired();
  const {skill}=await studio.client.createSkill({name:"mine",content:"Mine."});
  const renamed="b-roll-"+skill.id.slice(-6);
  await studio.client.updateSkill(skill.id,{name:renamed});
  const {skill:style}=await studio.client.createSkill({name:"my-style",content:`Follow /${renamed}. Then /pacing.`});
  await studio.links.library.sync(); await laptop.links.library.sync();
  for (const m of [studio,laptop]) {
    expect(skillsOn(m).map(s=>s[1]).sort()).toEqual(["b-roll","my-style"]);
    expect(m.ctx.repos.skills.get(skill.id)).toMatchObject({name:"b-roll",content:"Mine."});
    expect(m.ctx.repos.skills.get(style.id)?.content).toBe("Follow /b-roll. Then /pacing.");
  }
});

it("keeps a skill edited on one computer before it heard the other deleted it",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  await laptop.client.updateSkill(id,{content:"Cut loose."});
  await laptop.links.library.receive("/library/index",new Request("http://x"));
  await new Promise(r=>setTimeout(r,5));
  await studio.client.deleteSkill(id);
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut loose.");
  await studio.client.deleteSkill(id);
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)).toBeNull();
});

it("leaves a shared skill on the other computer when this one's copy becomes the standard skill again",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  studio.ctx.repos.skills.put({...studio.ctx.repos.skills.get(id)!,source:"bundled"});
  await settle();
  for (const m of [studio,laptop]) expect(m.ctx.repos.skills.get(id)?.content).toBe("Cut tight.");
});

it("replaces a deleted skill with a new one made under its name",async()=>{
  const {studio,laptop,settle,id}=await sharing("Cut tight.");
  await studio.client.deleteSkill(id);
  const {skill}=await studio.client.createSkill({name:"my-style",content:"Start over."});
  await settle();
  for (const m of [studio,laptop]) expect(skillsOn(m)).toEqual([[skill.id,"my-style",1,"Start over."]]);
});

it("keeps a deleted style deleted when another style became the default in its place",async()=>{
  const {studio,laptop}=await paired();
  const sync=async()=>{ await laptop.links.library.sync(); await studio.links.library.sync(); };
  const {styleGuide:kept}=await laptop.client.createStyleGuide({name:"kept"});
  const {styleGuide:old}=await studio.client.createStyleGuide({name:"old",isDefault:true});
  await sync();
  // Edited last, so the laptop hears about the new default before it hears about the delete.
  await studio.client.updateStyleGuide(old.id,{description:"Edited"});
  await sync();
  await studio.client.deleteStyleGuide(old.id);
  await studio.client.updateStyleGuide(kept.id,{isDefault:true});
  await sync();
  for (const {ctx} of [studio,laptop]) expect(ctx.repos.styleGuides.select("1=1").map(g=>[g.name,g.isDefault])).toEqual([["kept",true]]);
});

it("settles on the same default style on both computers, the one changed last",async()=>{
  const {studio,laptop}=await paired();
  await studio.client.createStyleGuide({name:"earlier",isDefault:true});
  await studio.links.library.sync();
  await laptop.client.createStyleGuide({name:"later",isDefault:true});
  await laptop.links.library.sync();
  await studio.links.library.sync();
  for (const {ctx} of [studio,laptop]) expect(ctx.repos.styleGuides.select("is_default = 1").map(g=>g.name)).toEqual(["later"]);
});

it("approves a learning from either computer: it is the editor's own call, wherever the project is", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Learned" });
  const { skill } = await studio.client.createSkill({ name: "browser-graphics", content: "Show the page as it is." });
  studio.ctx.repos.learnings.put({ id: "lrn_remote", projectId: project.id, rule: "Do not add status labels or badges to browser graphics.",
    said: "no badges on the browser graphics", taskId: "tsk_gone", skillId: skill.id, state: "suggested", createdAt: new Date().toISOString() });

  const res = await laptop.links.request(studio.links.id, `/api/projects/${project.id}/learnings/lrn_remote/approve`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ skillId: skill.id }),
  });
  expect(res.status).toBe(200);
  expect(studio.ctx.repos.learnings.get("lrn_remote")).toMatchObject({ state: "saving", skillId: skill.id });
});

it("lists, restores and empties the Trash of another computer from this one", async () => {
  const { studio, laptop } = await paired();
  const remote = laptop.remote(studio.links);
  const kept = await studio.client.createProject({ name: "Kept" });
  const gone = await studio.client.createProject({ name: "Gone" });
  await remote.deleteProject(kept.project.id);
  await remote.deleteProject(gone.project.id);

  const { projects } = await remote.trash();
  expect(projects.map(p => p.name).sort()).toEqual(["Gone", "Kept"]);
  expect(projects.every(p => typeof p.updatedAt === "string" && p.bytes === undefined)).toBe(true);

  studio.ctx.paths.ensureProject(gone.project.id);
  await writeFile(join(studio.ctx.paths.media(gone.project.id), "clip.mp4"), Buffer.alloc(2048, 7));
  const sized = (await remote.trash({ sizes: true })).projects;
  expect(sized.find(p => p.id === gone.project.id)).toMatchObject({ bytes: 2048, estimated: true });
  expect(sized.find(p => p.id === kept.project.id)).toMatchObject({ bytes: 0, estimated: false });

  await remote.restoreProject(kept.project.id);
  const left = (await remote.trash()).projects;
  expect(left.map(p => p.name)).toEqual(["Gone"]);

  await remote.cleanStorage({ kind: "trash", projects: left.map(({ id, deletedAt }) => ({ id, deletedAt })) });
  expect((await studio.client.trash()).projects).toEqual([]);
  expect((await studio.client.projects()).projects.map(p => p.name)).toEqual(["Kept"]);
});

it("enforces peer boundary hardening: blocks YouTube/global mutations, peer hijack, future-clock wipes, and unsafe project snapshots", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Hardened" });
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;

  // H3: YouTube routes and project-scoped global skill/style mutations cannot cross a device link.
  for (const [method, path, body] of [
    ["GET", "/api/settings/youtube", undefined],
    ["POST", `/api/projects/${project.id}/youtube/publish`, {}],
    ["GET", `/api/projects/${project.id}/youtube/uploads`, undefined],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/skill-edit`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/skill`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/style-guide-edit`, {}],
    ["POST", `/api/projects/${project.id}/tasks/tsk_1/style-guide-preview-backdrop`, {}],
  ] as const) {
    const res = await laptop.links.request(studio.links.id, path, {
      method,
      ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} ${path}`).toBe(403);
    // Nothing turned away says the computer belongs to someone else: the editor owns all of them.
    expect((await res.json() as { error: { message: string } }).error.message, `${method} ${path}`).not.toMatch(/other computer|owner/i);
  }

  // H3: Peer cannot start a project move to a third-party destination device ID.
  const otherId = "11111111-1111-4111-8111-111111111111";
  const badMove = await laptop.links.request(studio.links.id, "/move/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: project.id, destination: otherId }),
  });
  expect(badMove.status).toBe(403);

  // H3: Peer WebSocket filters out local-only YouTube/quota/settings events while delivering
  // subscribed project updates and live `host.updated` model availability for the remote host.
  const remote = laptop.remote(studio.links);
  const ws = new WebSocket(remote.wsUrl());
  await once(ws, "open");
  const seen: string[] = [];
  const seenHosts: Array<{ id: string; agents: Array<{ id: string }> }> = [];
  ws.on("message", data => {
    const ev = JSON.parse(data.toString()) as { type: string; host?: { id: string; agents: Array<{ id: string }> } };
    seen.push(ev.type);
    if (ev.type === "host.updated" && ev.host) seenHosts.push(ev.host);
  });
  ws.send(JSON.stringify({ type: "subscribe", projectId: project.id }));
  await vi.waitFor(() => expect(seen).toContain("project.subscribed"));
  studio.ctx.bus.publish({ type: "youtube.connection.updated", status: { configured: true, connected: true, source: "builtin", connecting: false } });
  studio.ctx.bus.publish({ type: "render.settings.updated" });
  studio.ctx.bus.publish({ type: "host.quota_refresh", force: true });
  studio.ctx.bus.publish({ type: "devices.updated" });
  studio.ctx.bus.publish({ type: "notification", title: "Local only" });
  const regRes = await fetch(`${studio.baseUrl}/api/hosts/register`, {
    method: "POST",
    headers: { Authorization: `Bearer ${studio.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Mac Studio (desktop)", platform: "macos", agents: [] }),
  });
  const { host: studioHost } = await regRes.json() as { host: { id: string } };
  await fetch(`${studio.baseUrl}/api/hosts/${studioHost.id}/heartbeat`, {
    method: "POST",
    headers: { Authorization: `Bearer ${studio.token}`, "content-type": "application/json" },
    body: JSON.stringify({ agents: [{ id: "codex", installed: true, loggedIn: true, models: ["gpt-6.2-sol"] }], running: [] }),
  });
  await remote.updateProject(project.id, { name: "Hardened v2" });
  await vi.waitFor(() => expect(seen).toContain("project.updated"));
  await vi.waitFor(() => expect(seenHosts.some(h => h.id === studioHost.id && h.agents.some(a => a.id === "codex"))).toBe(true));
  expect(seen).not.toContain("youtube.connection.updated");
  expect(seen).not.toContain("render.settings.updated");
  expect(seen).not.toContain("host.quota_refresh");
  expect(seen).not.toContain("devices.updated");
  expect(seen).not.toContain("notification");
  ws.close();

  // H1: Another node cannot hijack an existing peer's device ID via /hello.
  const hijack = await fetch("http://" + studioNet.options.forward + "/hello", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-scarlet-net": studioNet.options.token,
      "x-scarlet-computer": "attacker-node",
    },
    body: JSON.stringify({ id: laptop.links.id, name: "Spoofed" }),
  });
  expect(hijack.status).toBe(403);

  // C1: Sync refuses a malicious peer trying to overwrite index.json via id="index", path="index.json".
  const origRequest = laptop.links.request.bind(laptop.links);
  const evilOrigin = "22222222-2222-4222-8222-222222222222";
  const nowMs = Date.now();
  const fakeSpy = vi.spyOn(laptop.links, "request").mockImplementation(async (peerId, path, init) => {
    if (path === "/library/index") {
      return Response.json([
        { kind: "lut", id: "index", time: nowMs, origin: evilOrigin, deleted: false },
        { kind: "skill", id: "skl_future", time: nowMs + 60 * 60_000, origin: evilOrigin, deleted: true },
      ]);
    }
    if (path === "/library/lut/index") {
      return Response.json({
        revision: { kind: "lut", id: "index", time: nowMs, origin: evilOrigin, deleted: false },
        item: { id: "index", name: "Evil", fileName: "index.json", path: "index.json", size: 2, createdAt: new Date().toISOString() },
        versions: [],
        files: [{ name: "index.json", size: 2 }],
      });
    }
    if (path === "/library/lut/index/0") return new Response("[]", { headers: { "content-length": "2" } });
    return origRequest(peerId, path, init);
  });
  await laptop.links.library.sync();
  fakeSpy.mockRestore();
  expect(listLuts(laptop.ctx)).toEqual([]);
  // Future-dated tombstone must not have been recorded.
  expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_assets WHERE id='skl_future'").get()).toBeUndefined();

  // C3 + M4: Project move snapshot validation rejects queued tasks and out-of-project sourceRoot paths.
  const snap = await snapshot(studio.ctx, project.id);
  const badTaskSnap = structuredClone(snap.manifest);
  const taskCols = (laptop.ctx.db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map(c => c.name);
  const badTaskRow: Record<string, string | number | null> = Object.fromEntries(taskCols.map(c => [c, null]));
  badTaskRow.id = "tsk_evil";
  badTaskRow.project_id = project.id;
  badTaskRow.state = "queued";
  badTaskRow.json = JSON.stringify({ id: "tsk_evil", projectId: project.id, state: "queued" });
  if ("created_at" in badTaskRow) badTaskRow.created_at = new Date().toISOString();
  if ("updated_at" in badTaskRow) badTaskRow.updated_at = new Date().toISOString();
  badTaskSnap.rows.tasks = [badTaskRow];
  expect(() => laptop.ctx.db.transaction(() => installRows(laptop.ctx, badTaskSnap, {}))()).toThrow(/active or queued tasks/i);

  const badPathSnap = structuredClone(snap.manifest);
  const p0 = badPathSnap.rows.projects![0]!;
  p0.settings = JSON.stringify({ ...JSON.parse(String(p0.settings ?? "{}")), leaked: join(badPathSnap.sourceRoot, "access-token") });
  expect(() => laptop.ctx.db.transaction(() => installRows(laptop.ctx, badPathSnap, {}))()).toThrow(/outside its own folder/i);

  // Files on disk are named by these ids, so a moved project can't bring one that is a path, or two for one recording.
  const footage = (id: string, jsonId: string) => {
    const moved = structuredClone(snap.manifest);
    const cols = (laptop.ctx.db.prepare("PRAGMA table_info(media)").all() as { name: string }[]).map(c => c.name);
    moved.rows.media = [{ ...Object.fromEntries(cols.map(c => [c, null])), id, project_id: project.id, status: "ready", created_at: new Date().toISOString(),
      json: JSON.stringify({ id: jsonId, name: "a.mp4", kind: "video", path: "a.mp4" }) }];
    moved.files.push({ name: "media/a.mp4", size: 1 });
    return () => laptop.ctx.db.transaction(() => installRows(laptop.ctx, moved, {}))();
  };
  expect(footage("../../../other", "../../../other")).toThrow();
  expect(footage("med_1", "../../../other")).toThrow(/two different ids/);

  // H1: Signing out rotates device ID.
  const oldId = studio.links.id;
  await studio.links.signOut();
  expect(studio.links.id).not.toBe(oldId);
}, 60000);

it("keeps a request sent from another computer off the YouTube channel connected here, however it is picked up", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Channel" });
  const away = laptop.remote(studio.links);
  const ask = { kind: "edit" as const, agent: "claude" as const, instruction: "Publish it" };
  // A request from an older agent host still has to pass the engine's check.
  const publish = async (taskId: string) => {
    const res = await fetch(`${studio.baseUrl}/api/projects/${project.id}/youtube/publish`, { method: "POST",
      headers: { authorization: "Bearer " + studio.token, "content-type": "application/json", "x-scarlet-task": taskId }, body: JSON.stringify({ title: "Cut" }) });
    return { status: res.status, text: await res.text() };
  };
  const { task: sent } = await away.createTask(project.id, ask);
  expect(await publish(sent.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });
  // Picked up again here, it is still that computer's request.
  studio.ctx.repos.tasks.put({ ...studio.ctx.repos.tasks.get(sent.id)!, state: "failed" });
  const { task: retried } = await studio.client.retryTask(sent.id);
  expect(await publish(retried.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });

  const { task: own } = await studio.client.createTask(project.id, ask);
  expect(await publish(own.id)).toMatchObject({ status: 403, text: expect.stringContaining("Only the editor") });
  // Words added to it from the other computer count as that computer's.
  studio.ctx.repos.tasks.put({ ...studio.ctx.repos.tasks.get(own.id)!, state: "waiting_for_user", question: "Public?" });
  await away.answerTask(own.id, "Yes, public");
  expect(await publish(own.id)).toMatchObject({ status: 403, text: expect.stringContaining("came from another computer") });
}, 60000);

it("survives a malformed link token and a reply with no end", async () => {
  const { studio, laptop, account } = await paired();
  const net = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  // As many characters as the real token, and more bytes.
  const token = "é".repeat(net.options.token.length);
  const [host, port] = net.options.forward.split(":") as [string, string];
  const socket = connect(+port, host);
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(Buffer.from(`GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-scarlet-computer: node\r\nx-scarlet-net: ${token}\r\n\r\n`, "latin1"));
  await once(socket, "close");
  expect((await studio.client.createProject({ name: "Still here" })).project.name).toBe("Still here");

  let sent = 0;
  const endless = () => new Response(new ReadableStream({ pull(c) { sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20).fill(32)); } }));
  await expect(readReply(endless())).rejects.toThrow("too large");
  expect(sent).toBeLessThan(16 << 20);
  expect(laptop.links.peers()).toHaveLength(1);
}, 60000);

it("drops a check on another computer that is still under way when Scarlet closes", async () => {
  const { studio, laptop } = await paired();
  await laptop.ctx.close();
  laptop.ctx.close = async () => {}; // The clean-up closes it too.
  // The database is closed by now: a check that fell through to here read it and failed outside any request.
  await expect(laptop.links["verifyPeer"]("node", studio.links.id, { showReconnecting: true })).resolves.toBe(false);
}, 60000);

it("clears previously linked computers on sign-out so signing back in on one computer does not resurface them", async () => {
  const { studio, laptop, account } = await paired();
  await studio.client.createProject({ name: "Studio interview" });
  expect((await laptop.links.catalogs())[0]).toMatchObject({ online: true, projects: [{ name: "Studio interview" }] });
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, projects: 1 }]);

  // Sign out on laptop: previously linked peers and their cached catalogs are cleared immediately.
  expect(await laptop.links.signOut()).toMatchObject({ state: "off", peers: [] });
  expect(laptop.links.peers()).toEqual([]);
  expect(await laptop.links.catalogs()).toEqual([]);

  // Later signing back in on just this one computer (no other computer in the account) stays single-device.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  studioNet.signedIn = false;
  expect(await laptop.links.signIn()).toMatchObject({ state: "on", peers: [] });
  expect(laptop.links.peers()).toEqual([]);
  expect(await laptop.links.catalogs()).toEqual([]);
}, 60000);

it.each([null, "desktop"])("opens a remote project at startup and refreshes its cached computer type (%s)", async savedKind => {
  const account = new Account();
  account.approve = true;
  const studio = await machine("Mac Studio", account, "editor", "mac-studio");
  const laptop = await machine("MacBook Pro", account);
  await Promise.all([studio.links.signIn(), laptop.links.signIn()]);
  await vi.waitFor(async () => {
    await Promise.all([studio.links.refresh(), laptop.links.refresh()]);
    expect(laptop.links.peers().some(p => p.id === studio.links.id && p.online)).toBe(true);
  });

  // Simulate restarting the local laptop engine while signed in: the same Tailscale node comes back up and a remote
  // project request arrives immediately before the constructor's background `start()` finishes initializing `this.net`.
  const laptopNode = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  laptop.ctx.db.prepare("UPDATE device_peers SET kind=? WHERE id=?").run(savedKind, studio.links.id);
  const restartedLinks = new DeviceLinks(laptop.ctx, laptop.links.localPort, {
    name: "MacBook Pro", kind: "laptop",
    net: () => laptopNode,
  });
  const reply = await restartedLinks.request(studio.links.id, "/api/projects");
  expect(reply.status).toBe(200);
  await vi.waitFor(() => expect(restartedLinks.peers()).toMatchObject([{ id: studio.links.id, kind: "mac-studio" }]));
}, 30000);

it("reuses persistent keep-alive connections, retries stale sockets, resists transient blips, and reports reconnecting during startup", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Keep-alive test" });
  const nets = [...account.computers.values()];
  const studioNet = nets.find(c => c.options.hostname === "scarlet-mac-studio")!;
  const laptopNet = nets.find(c => c.options.hostname === "scarlet-macbook-pro")!;

  // 1. Multiple requests reuse the same keep-alive socket instead of dialing a brand new connection each time.
  const dialSpy = vi.spyOn(laptopNet, "dial");
  const remote = laptop.remote(studio.links);
  await remote.projects();
  await remote.projects();
  await remote.projects();
  // At most one: pairing's own first look may already have opened the pooled socket these reuse.
  expect(dialSpy.mock.calls.length).toBeLessThanOrEqual(1);

  // 2. When the remote closes an idle pooled socket, the next request transparently retries on a fresh socket
  //    without throwing or flipping the peer offline.
  for (const s of (studioNet as unknown as { servers: Server[] }).servers) s.closeIdleConnections();
  await new Promise(r => setTimeout(r, 20));
  expect((await remote.projects()).projects.map(p => p.name)).toContain("Keep-alive test");
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  // 3. A client-aborted request (e.g. leaving a remote project to go back to Projects) never marks the peer offline.
  const ctrl = new AbortController();
  const origDial = laptopNet.dial.bind(laptopNet);
  let abortHit = false;
  dialSpy.mockImplementationOnce(async (ip: string) => {
    abortHit = true;
    setTimeout(() => ctrl.abort(), 10);
    await new Promise(r => setTimeout(r, 150));
    return origDial(ip);
  });
  // Force a fresh socket by closing pooled connections on the client first.
  (laptop.links as unknown as { dropPeerConnections(node: string): void }).dropPeerConnections(studioNet.node);
  const pending = laptop.links.request(studio.links.id, "/api/projects", { signal: ctrl.signal });
  await expect(pending).rejects.toThrow();
  expect(abortHit).toBe(true);
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
  dialSpy.mockRestore();

  // 4. A single failing /api/projects call while the peer still answers /ping keeps it online with cached projects.
  await laptop.links.catalogs();
  const reqOrig = laptop.links.request.bind(laptop.links);
  const failProjects = vi.spyOn(laptop.links, "request").mockImplementation(async (peerId, path, init) => {
    if (path === "/api/projects") throw new Error("remote projects busy");
    return reqOrig(peerId, path, init);
  });
  const catalogsAfterBlip = await laptop.links.catalogs();
  failProjects.mockRestore();
  expect(catalogsAfterBlip).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ id: project.id }] }]);

  // 5. Tailscale control-plane flicker (peer.online = false) while the peer still answers directly keeps it online.
  const statusOrig = laptopNet.status.bind(laptopNet);
  laptopNet.status = async () => {
    const st = await statusOrig();
    return { ...st, peers: st.peers.map(p => ({ ...p, online: false })) };
  };
  await laptop.links.refresh();
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
  laptopNet.status = statusOrig;

  // 6. Stale-while-revalidate catalogs({ allowStale: true }) returns immediately and updates via devices.updated WS event.
  const localWs = new WebSocket(laptop.client.wsUrl());
  await once(localWs, "open");
  const localEvents: string[] = [];
  localWs.on("message", data => {
    const ev = JSON.parse(data.toString()) as { type: string };
    localEvents.push(ev.type);
  });
  await studio.client.updateProject(project.id, { name: "Updated remotely" });
  laptop.links.invalidateCatalog(studio.links.id);
  const immediate = await laptop.links.catalogs({ allowStale: true });
  expect(immediate).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ name: "Keep-alive test" }] }]);
  await vi.waitFor(() => expect(localEvents).toContain("devices.updated"), { timeout: 5000 });
  const refreshed = await laptop.links.catalogs({ allowStale: true });
  expect(refreshed).toMatchObject([{ name: "Mac Studio", online: true, status: "online", projects: [{ name: "Updated remotely" }] }]);

  // 7. Clean startup ("Starting" with no error) reports status: "reconnecting" rather than "offline",
  //    and pushes devices.updated when it finishes reaching "Running".
  localEvents.length = 0;
  laptopNet.status = async () => ({ state: "Starting", peers: [] });
  (laptop.links as unknown as { startedAt: number }).startedAt = Date.now();
  expect(await laptop.links.view()).toMatchObject({
    state: "starting",
    peers: [{ name: "Mac Studio", online: false, status: "reconnecting" }],
  });
  expect(await laptop.links.catalogs({ allowStale: true })).toMatchObject([
    { name: "Mac Studio", online: false, status: "reconnecting", projects: [{ name: "Updated remotely" }] },
  ]);
  laptopNet.status = statusOrig;
  await laptop.links.refresh();
  await vi.waitFor(() => expect(localEvents).toContain("devices.updated"), { timeout: 5000 });
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  // 8. Incoming traffic from a peer immediately clears any stale unreachable state.
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.set(studioNet.node, Date.now());
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: false, status: "offline" }]);
  await studio.links.request(laptop.links.id, "/ping");
  expect((await laptop.links.view()).peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);

  localWs.close();
}, 60000);

it("stays awake while linked to another computer, unless the editor turns it off, and only they can",async()=>{
  const account=new Account(); account.approve=true;
  const studio=await machine("Mac Studio",account), laptop=await machine("MacBook Pro",account);
  const awake=async(m:typeof studio)=>(await (await fetch(m.baseUrl+"/api/devices/keep-awake",{headers:{authorization:"Bearer "+m.token}})).json()) as {awake:boolean};
  // Not signed in, or signed in with no other computer yet: nothing to stay awake for.
  expect(await awake(studio)).toEqual({awake:false});
  await studio.links.signIn();
  expect(studio.links.keepAwake()).toBe(false);
  await laptop.links.signIn();
  await linked(studio.links,laptop.links);
  // On by default once there is another computer to be reached from.
  expect(await studio.links.view()).toMatchObject({state:"on",stayAwake:true});
  expect(await awake(studio)).toEqual({awake:true});
  // The editor's choice, kept across a restart of the engine.
  const off=await fetch(studio.baseUrl+"/api/devices/stay-awake",{method:"PUT",headers:{authorization:"Bearer "+studio.token,"content-type":"application/json"},body:JSON.stringify({on:false})});
  expect(await off.json()).toMatchObject({state:"on",stayAwake:false});
  expect(await awake(studio)).toEqual({awake:false});
  expect(studio.ctx.db.prepare("SELECT stay_awake FROM device_link").get()).toEqual({stay_awake:0});
  await studio.links.setStayAwake(true);
  // The other computer can't change it.
  const remote=await fetch(laptop.baseUrl+"/api/devices/to/"+studio.links.id+"/api/devices/stay-awake",{method:"PUT",headers:{authorization:"Bearer "+laptop.token,"content-type":"application/json"},body:JSON.stringify({on:false})});
  expect(remote.ok).toBe(false);
  expect(studio.links.stayAwake()).toBe(true);
  // Signing out lets the computer sleep again.
  await studio.links.signOut();
  expect(await awake(studio)).toEqual({awake:false});
},60000);

it("remembers a linked computer’s last build offline without offering its cached update", async () => {
  const { studio, laptop } = await paired();
  const installed = { appVersion: "1.4.0", version: "a".repeat(40), release: false };
  studio.links.updates.report({ ...installed, ready: "b".repeat(40) });
  expect(await laptop.links.updates.others()).toMatchObject([{ ...installed, ready: "b".repeat(40) }]);
  const peers = laptop.links.peers();
  const offline = vi.spyOn(laptop.links, "peers").mockReturnValue(peers.map(peer => ({ ...peer, online: false, status: "offline" })));
  try {
    const coordinator = new AppUpdates(laptop.links);
    const [remembered] = await coordinator.others();
    expect(remembered).toMatchObject({ ...installed, unavailable: "offline" });
    expect(remembered?.ready).toBeUndefined();
    expect((await coordinator.restart()).failures).toEqual([]);
  } finally { offline.mockRestore(); }
  studio.links.updates.report({ version: "1.6.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([expect.objectContaining({ version: "1.6.0", release: true })]);
}, 60000);

it("shares live preparation progress without caching it or offering an older update", async () => {
  const { studio, laptop } = await paired();
  const installed = { version: "1.3.0", release: true };
  const building = { revision: "1.5.0", done: 0, step: 0, stepStarted: 0, stepSeconds: 0 };
  const report = async (done: number, ready?: string) => {
    const response = await fetch(studio.baseUrl + "/api/devices/app-update", {
      method: "PUT", headers: { authorization: "Bearer " + studio.token, "content-type": "application/json" },
      body: JSON.stringify({ ...installed, ready, building: { ...building, done } }),
    });
    expect(response.ok).toBe(true);
    return (await laptop.links.updates.others())[0];
  };
  expect(await report(0)).toMatchObject({ preparingPercent: 0 });
  const underway = await report(0.42, "1.4.0");
  expect(underway).toMatchObject({ preparingPercent: 42 });
  expect(underway?.ready).toBeUndefined();
  expect(studio.links.updates.current()).not.toHaveProperty("building");
  expect(() => studio.links.updates.ask("1.4.0")).toThrow(/no longer ready/);
  expect(await report(1)).toMatchObject({ preparingPercent: 99 });
  const peers = laptop.links.peers();
  const offline = vi.spyOn(laptop.links, "peers").mockReturnValue(peers.map(peer => ({ ...peer, online: false, status: "offline" })));
  try {
    const [remembered] = await laptop.links.updates.others();
    expect(remembered).toMatchObject({ ...installed, unavailable: "offline" });
    expect(remembered?.preparingPercent).toBeUndefined();
  } finally { offline.mockRestore(); }
  const ready = await report(1, "1.5.0");
  expect(ready?.preparingPercent).toBeUndefined();
  expect(ready?.ready).toBe("1.5.0");
}, 60000);

it("sends a fresh check to every linked app without asking any to restart", async () => {
  const { studio, laptop, account } = await paired();
  const mini = await machine("Mac mini", account);
  await mini.links.signIn();
  await linked(mini.links, laptop.links);
  const release = { version: "1.4.0", release: true };
  const local = { version: "abcdef1", appVersion: "1.4.0", release: false };
  const report = async (machine: typeof studio, body: object) => {
    const response = await fetch(machine.baseUrl + "/api/devices/app-update", {
      method: "PUT", headers: { authorization: "Bearer " + machine.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return await response.json() as { restart: string | null; check?: string };
  };
  await report(studio, release);
  await report(mini, local);
  await laptop.links.updates.others();
  expect(await report(studio, release)).toEqual({ restart: null });
  const check = async () => {
    const response = await fetch(laptop.baseUrl + "/api/devices/updates/check", {
      method: "POST", headers: { authorization: "Bearer " + laptop.token },
    });
    expect(response.ok).toBe(true);
    return (await response.json() as { computers: { check?: string }[] }).computers;
  };
  expect((await check()).map(c => c.check)).toEqual(["checking", "checking"]);
  const a = await report(studio, release), b = await report(mini, local);
  for (const answer of [a, b]) expect(answer).toEqual({ restart: null, check: expect.any(String) });
  await check();
  expect(await report(mini, local)).toEqual({ restart: null });
  await report(studio, { ...release, checked: { id: a.check, result: "current" } });
  await report(mini, { ...local, checked: { id: b.check, result: "available" } });
  expect(await laptop.links.updates.others()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: studio.links.id, check: "current" }),
    expect.objectContaining({ id: mini.links.id, check: "available" }),
  ]));
  await check();
  const newer = await report(studio, release);
  expect(newer.check).not.toBe(a.check);
  await report(studio, { ...release, checked: { id: a.check, result: "current" } });
  expect(studio.links.updates.current()?.check).toBe("checking");
  await report(studio, { ...release, checked: { id: newer.check, result: "failed" } });
  expect(studio.links.updates.current()?.check).toBe("failed");
  await report(studio, { ...release, version: "1.5.0" });
  expect(studio.links.updates.current()?.check).toBeUndefined();
}, 60000);

it("updates the editor's other computers from this one: lists what each has ready and restarts them into it", async () => {
  const { studio, laptop } = await paired();
  const call = async (m: typeof studio, method: string, path: string, body?: unknown) => {
    const res = await fetch(m.baseUrl + "/api/devices" + path, { method, headers: { authorization: "Bearer " + m.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
  const report = (m: typeof studio, update: object) => call(m, "PUT", "/app-update", update);
  // All linked computers are listed, even before the first report and with nothing to install.
  const identity = { id: studio.links.id, name: "Mac Studio", kind: "mac-studio" };
  const localIdentity = { id: laptop.links.id, name: "MacBook Pro", kind: "laptop" };
  expect((await call(laptop, "GET", "/self")).body).toEqual(localIdentity);
  const initialUpdates = (await call(laptop, "GET", "/updates")).body;
  expect(initialUpdates.device).toEqual(localIdentity);
  const list = async () => (await call(laptop, "GET", "/updates")).body.computers;
  expect(initialUpdates.computers).toEqual([{ ...identity, unavailable: "unreported", release: false }]);
  expect((await report(studio, { version: "1.4.0", release: true })).body).toEqual({ restart: null });
  expect(await list()).toEqual([{ ...identity, version: "1.4.0", release: true }]);
  expect((await call(laptop, "POST", "/updates/restart", {})).body.failures).toEqual([]);
  expect((await call(laptop, "POST", "/updates/restart", { ids: [studio.links.id] })).body.failures).toHaveLength(1);
  // Once it has one ready, the other computer sees it.
  await report(studio, { version: "1.4.0", ready: "1.5.0", release: true });
  const listed = (await call(laptop, "GET", "/updates")).body.computers;
  expect(listed).toEqual([{ ...identity, version: "1.4.0", ready: "1.5.0", release: true }]);
  // The other computer can't speak for this one's app.
  const forged = await fetch(laptop.baseUrl + "/api/devices/to/" + studio.links.id + "/api/devices/app-update", { method: "PUT",
    headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" }, body: JSON.stringify({ version: "1.4.0", release: true }) });
  expect(forged.ok).toBe(false);
  // Restarting it from the laptop: the studio's app hears of it on its next report, once.
  const asked = (await call(laptop, "POST", "/updates/restart", {})).body.computers;
  expect(asked).toEqual([expect.objectContaining({ id: studio.links.id, ready: "1.5.0", restarting: true })]);
  expect((await report(studio, { version: "1.4.0", ready: "1.5.0", release: true })).body).toEqual({ restart: "1.5.0", expiresAt: expect.any(Number) });
  expect((await report(studio, { version: "1.4.0", ready: "1.5.0", release: true })).body).toEqual({ restart: null });
  // A fresh coordinator reads the request after this computer also restarts.
  expect(await new AppUpdates(laptop.links).others()).toMatchObject([{ id: studio.links.id, restarting: true }]);
  // The target only becomes the installed version after the app confirms it.
  expect(await list()).toMatchObject([{ version: "1.4.0", restarting: true }]);
  await report(studio, { version: "1.5.0", release: true });
  expect(await list()).toEqual([{ ...identity, version: "1.5.0", release: true }]);
  // One that can't install by itself says why, and isn't asked.
  await report(studio, { version: "1.5.0", ready: "1.6.0", release: true, blocked: "Ubuntu asks for your password on Mac Studio." });
  expect((await call(laptop, "POST", "/updates/restart", { ids: [studio.links.id] })).body.computers)
    .toEqual([expect.objectContaining({ ready: "1.6.0", blocked: "Ubuntu asks for your password on Mac Studio." })]);
  expect((await report(studio, { version: "1.5.0", ready: "1.6.0", release: true })).body).toEqual({ restart: null });
  // An install that failed there says so here, and a restart asked for an update that's gone is refused.
  await report(studio, { version: "1.5.0", ready: "1.6.0", release: true, error: "The installer couldn’t replace Scarlet." });
  expect((await call(laptop, "GET", "/updates")).body.computers).toEqual([expect.objectContaining({ error: "The installer couldn’t replace Scarlet." })]);
  expect(() => studio.links.updates.ask("1.7.0")).toThrow(/no longer ready/);

  studio.links.updates.ask("1.6.0");
  const later = Date.now() + 3_600_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try {
    expect(studio.links.updates.report({ version: "1.5.0", ready: "1.6.0", release: true })).toEqual({ restart: null });
  } finally { clock.mockRestore(); }

  // The target drops offline during the request and is missing from subsequent scans.
  const request = laptop.links.request.bind(laptop.links);
  let lost = false;
  const transport = vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/app-update/restart") lost = true;
    if (lost) throw new Error("Connection lost.");
    return request(id, path, ...rest);
  });
  try {
    const offer = { id: studio.links.id, ready: "1.6.0", release: true };
    const result = await call(laptop, "POST", "/updates/restart", { ids: [offer.id], offers: [offer] });
    expect(result.body.failures).toEqual([{ id: offer.id, name: "Mac Studio", error: "Connection lost." }]);
    expect(await new AppUpdates(laptop.links).others()).toMatchObject([{ id: offer.id, error: "Connection lost." }]);
  } finally { transport.mockRestore(); }
}, process.platform === "win32" ? 180_000 : 60_000);

it("lets a failed restart go once that computer has moved on from the update it was about", async () => {
  const { studio, laptop } = await paired();
  const identity = { id: studio.links.id, name: "Mac Studio", kind: "mac-studio" };
  const saved = () => (laptop.ctx.db.prepare("SELECT update_request FROM device_peers WHERE id=?").get(studio.links.id) as { update_request: string | null }).update_request;
  const dirty = "Save your changes on that computer before restarting.";
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true });
  expect((await laptop.links.updates.restart([studio.links.id])).failures).toEqual([]);
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true })).toMatchObject({ restart: "1.5.0" });
  // It didn't happen there, and says why here.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: dirty });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.4.0", ready: "1.5.0", release: true, error: dirty }]);
  // While a newer update is prepared there, the failure still says what happened.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: dirty,
    building: { revision: "1.6.0", done: 0.5, step: 0, stepStarted: 0, stepSeconds: 0 } });
  expect(await laptop.links.updates.others()).toMatchObject([{ preparingPercent: 50, error: dirty }]);
  // The editor updated it there directly: the old offer and its failure are gone for good.
  studio.links.updates.report({ version: "1.6.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", release: true }]);
  expect(saved()).toBeNull();
  expect(await new AppUpdates(laptop.links).others()).toEqual([{ ...identity, version: "1.6.0", release: true }]);

  // A restart refused because the offer changed there in the meantime: the newer offer stands, without the old failure.
  studio.links.updates.report({ version: "1.6.0", ready: "1.7.0", release: true });
  const stale = { id: studio.links.id, ready: "1.6.5", release: true };
  const refused = await laptop.links.updates.restart([stale.id], [stale]);
  expect(refused.failures).toEqual([{ id: stale.id, name: "Mac Studio", error: "Couldn’t confirm the selected update on that computer." }]);
  expect(refused.computers).toEqual([{ ...identity, version: "1.6.0", ready: "1.7.0", release: true }]);
  expect(saved()).toBeNull();

  // One that didn't answer keeps its failure while it still offers the same update, and loses it once it moves on.
  const request = laptop.links.request.bind(laptop.links);
  const transport = vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...rest) => {
    if (path === "/app-update/restart") throw new Error("Connection lost.");
    return request(id, path, ...rest);
  });
  try {
    expect((await laptop.links.updates.restart([studio.links.id])).failures).toEqual([{ id: studio.links.id, name: "Mac Studio", error: "Connection lost." }]);
  } finally { transport.mockRestore(); }
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", ready: "1.7.0", release: true, error: "Connection lost." }]);
  studio.links.updates.report({ version: "1.6.0", ready: "1.8.0", release: true });
  expect(await laptop.links.updates.others()).toEqual([{ ...identity, version: "1.6.0", ready: "1.8.0", release: true }]);
  expect(saved()).toBeNull();
}, 60000);

it("delivers a restart the editor asked for even when a newer update starts preparing there first", async () => {
  const { studio, laptop } = await paired();
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true });
  expect(await laptop.links.updates.restart([studio.links.id])).toMatchObject({ failures: [], computers: [{ restarting: true }] });
  const building = { revision: "1.6.0", done: 0.1, step: 0, stepStarted: 0, stepSeconds: 0 };
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, building }))
    .toEqual({ restart: "1.5.0", expiresAt: expect.any(Number) });
  expect(studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, building })).toEqual({ restart: null });
  // Still under way here, and it settles once that computer opens on what was asked.
  expect(await laptop.links.updates.others()).toMatchObject([{ restarting: true, ready: "1.5.0" }]);
  studio.links.updates.report({ version: "1.5.0", release: true, building });
  expect(await laptop.links.updates.others()).toMatchObject([{ version: "1.5.0", preparingPercent: 10 }]);
  expect((await laptop.links.updates.others())[0]?.restarting).toBeUndefined();
}, 60000);

it("forgets the last failed restart once another is asked, also while a manual check is under way", async () => {
  const { studio, laptop } = await paired();
  const failed = "Save your changes on that computer before restarting.";
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: failed });
  expect(studio.links.updates.askCheck()).toMatchObject({ check: "checking", error: failed });
  studio.links.updates.ask("1.5.0");
  expect(studio.links.updates.current()).toMatchObject({ check: "checking" });
  expect(studio.links.updates.current()?.error).toBeUndefined();
  // Asked from the other computer, it reads as restarting there rather than the old failure.
  studio.links.updates.report({ version: "1.4.0", ready: "1.5.0", release: true, error: failed });
  studio.links.updates.askCheck();
  const asked = await laptop.links.updates.restart([studio.links.id]);
  expect(asked.failures).toEqual([]);
  expect(asked.computers).toMatchObject([{ id: studio.links.id, ready: "1.5.0", restarting: true }]);
}, 60000);

it("stops only sends to the project and computer that confirmed Trash, even after Undo", async () => {
  const { studio, laptop, account } = await paired();
  const other = await machine("Office", account);
  await other.links.signIn();
  await linked(other.links, laptop.links);
  const { project } = await studio.client.createProject({ name: "Interview" });
  other.ctx.repos.projects.insert({ ...createProject("Same ID"), id: project.id });
  const { project: keep } = await studio.client.createProject({ name: "Keep" });
  const file = join(laptop.root, "recording.mp4");
  await writeFile(file, "footage");
  const request = laptop.links.request.bind(laptop.links);
  let refuse = true;
  let chunk!: AbortSignal;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    // Hold one upload on the wire and leave the rest waiting for the destination.
    if (path.includes("/chunk?") && !chunk) {
      chunk = init!.signal!;
      await once(chunk, "abort");
      throw chunk.reason;
    }
    if (chunk && path.startsWith("/send/") && path.endsWith("/open")) return new Response(null, { status: 503 });
    if (refuse && path === "/api/projects/" + project.id && init?.method === "DELETE") {
      return Response.json({ error: { code: "busy", message: "Try again" } }, { status: 409 });
    }
    return request(peer, path, init, options);
  });
  const sends = laptop.links.sends;
  await sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(chunk).toBeDefined());
  await sends.start(studio.links.id, project.id, [file], "editor");
  await sends.start(other.links.id, project.id, [file], "editor");
  await sends.start(studio.links.id, keep.id, [file], "editor");
  await vi.waitFor(() => expect(sends.list().map(s => s.state)).toEqual(["sending", "waiting", "waiting", "waiting"]));
  sends.pause(sends.list()[1]!.id, true);
  const remote = laptop.remote(studio.links);
  await expect(remote.deleteProject(project.id)).rejects.toThrow("Try again");
  expect(sends.list()).toHaveLength(4);
  expect(chunk.aborted).toBe(false);
  refuse = false;
  await remote.deleteProject(project.id);
  expect(chunk.aborted).toBe(true);
  await remote.restoreProject(project.id);
  expect(sends.list()).toMatchObject([
    { destination: other.links.id, projectId: project.id },
    { destination: studio.links.id, projectId: keep.id },
  ]);
  expect(laptop.ctx.db.prepare("SELECT id FROM linked_sends").all()).toHaveLength(2);
});

it("does not restart a send whose project went to Trash during the transfer announcement", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const file = join(laptop.root, "recording.mp4");
  await writeFile(file, "footage");
  const request = laptop.links.request.bind(laptop.links);
  let release!: () => void;
  vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (path === "/files-on-the-way" && init?.method === "POST") {
      await new Promise<void>(resolve => { release = resolve; });
      return new Response(null, { status: 204 });
    }
    return request(peer, path, init, options);
  });
  const queued = laptop.links.sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(release).toBeDefined());
  await laptop.remote(studio.links).deleteProject(project.id);
  release();
  expect((await queued).sends).toEqual([]);
});

it.each(["online", "offline until polled", "offline until reconnect"])("stops a requested incoming video when its local project goes to Trash with the sender %s", async status => {
  const { studio, laptop } = await paired();
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const { project: shoot } = await studio.client.createProject({ name: "Shoot" });
  const path = join(studio.root, "original.mp4");
  await writeFile(path, "footage");
  studio.ctx.repos.projects.putMedia(shoot.id, {
    id: "med_original", name: "Recording.mp4", path, kind: "video", storage: "linked",
  }, "ready");
  const receive = laptop.links.incomingSends.receive.bind(laptop.links.incomingSends);
  vi.spyOn(laptop.links.incomingSends, "receive").mockImplementation((peer, url, req) =>
    url.pathname.endsWith("/open") ? Promise.resolve(new Response(null, { status: 503 })) : receive(peer, url, req));
  const body = { source: studio.links.id, projectId: project.id,
    videos: [{ source: "project", id: "med_original", importId: crypto.randomUUID() }] };
  expect((await deviceRequest(laptop, "/receive", "POST", body)).status).toBe(202);
  await vi.waitFor(() => expect(studio.links.sends.list()).toMatchObject([{ state: "waiting" }]));
  const request = laptop.links.request.bind(laptop.links);
  let offline = status !== "online";
  const cancel = vi.spyOn(laptop.links, "request").mockImplementation(async (peer, path, init, options) => {
    if (offline && path.startsWith("/videos/sends")) throw new Error("offline");
    return request(peer, path, init, options);
  });
  await laptop.client.deleteProject(project.id);
  if (offline) {
    expect(cancel.mock.calls.some(([, path, init]) => path.startsWith("/videos/sends/") && init?.method === "DELETE")).toBe(true);
    await laptop.client.restoreProject(project.id);
    expect(await laptop.links.videoRequests.list()).toEqual([]);
    offline = false;
    if (status === "offline until reconnect") laptop.links.videoRequests.retryCancellations(studio.links.id);
    else expect(await laptop.links.videoRequests.list()).toEqual([]);
  }
  await vi.waitFor(() => expect(studio.links.sends.list()).toEqual([]));
  expect(await laptop.links.videoRequests.list()).toEqual([]);
  expect((await studio.client.media(shoot.id)).media).toHaveLength(1);
});

it("cancels a copying project move when its source goes to Trash and does not resume it on Undo", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const request = studio.links.request.bind(studio.links);
  const offline = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const move = studio.links.moves.start(project.id, laptop.links.id);
  const { db } = studio.ctx;
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }));
  await studio.client.deleteProject(project.id);
  expect(move.state).toBe("cancelled");
  expect(db.prepare("SELECT id FROM linked_outgoing WHERE id=?").get(move.id)).toBeUndefined();
  await studio.client.restoreProject(project.id);
  offline.mockRestore();
  await studio.links.moves.recover();
  expect(studio.ctx.repos.projects.header(project.id)).toBeTruthy();
  expect(laptop.ctx.repos.projects.header(project.id)).toBeNull();
});

it("sends files to a project on another computer with progress, and pauses, resumes, cancels and survives a restart", async () => {
  const { studio, laptop, account } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, ...(await res.json() as { sends: FileSend[] }) };
  };
  const { project } = await studio.client.createProject({ name: "Crypto2" });
  const files = await Promise.all(["a.png", "b.png"].map(async name => {
    const file = join(laptop.root, name);
    // Padding after the picture makes it big enough to be caught on its way.
    await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6, name)]));
    return file;
  }));
  const arrived = async () => (await studio.client.media(project.id)).media.map(m => m.name).sort();
  const partial = async () => [
    ...(await readdir(studio.ctx.paths.media(project.id)).catch(() => [])).filter(n => n.endsWith(".part")),
    ...(await readdir(join(studio.ctx.paths.root, "device-sends")).catch(() => [])).filter(n => n.endsWith(".part")),
  ];

  // Advertise a relay route so FileSend exposes how the transfer is connected.
  for (const c of account.computers.values()) if (c.options.hostname.includes("studio")) { c.route = "relay"; c.relay = "sfo"; }
  await laptop.links.refresh();

  expect((await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [join(laptop.root, "gone.mp4")] })).status).toBe(400);
  const started = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: files });
  const id = started.sends[0]!.id;
  expect(started.sends[0]).toMatchObject({
    projectId: project.id, destination: studio.links.id, state: "sending", name: "a.png", file: 1, files: 2,
    route: "relay", relay: "sfo",
    items: [
      { name: "a.png", state: "sending" },
      { name: "b.png", sent: 0, state: "queued" },
    ],
  });
  expect((await call("PUT", "/" + id, { paused: true })).sends[0]).toMatchObject({
    state: "paused",
    items: [
      { name: "a.png", state: "paused" },
      { name: "b.png", sent: 0, state: "queued" },
    ],
  });
  // What was already on its way settles, then nothing more leaves.
  await new Promise(r => setTimeout(r, 300));
  const held = (await call("GET")).sends[0]!;
  expect(held.sent).toBeLessThan(held.total);
  await new Promise(r => setTimeout(r, 300));
  expect((await call("GET")).sends[0]).toEqual(held);
  expect(await arrived()).toEqual([]);

  // If no bytes have moved for >8s while actively sending, phase flips to stalled and stale rate is hidden.
  const liveJob = laptop.links.sends["jobs"].get(id)!;
  liveJob.paused = false;
  liveJob.phase = "sending";
  liveJob.rate = 5_000_000;
  liveJob.lastChunkAt = Date.now() - 10_000;
  const stalled = laptop.links.sends.list()[0]!;
  expect(stalled.phase).toBe("stalled");
  expect(stalled.rate).toBeUndefined();
  liveJob.paused = true;
  liveJob.rate = undefined;

  // Scarlet restarts while it is paused: the next engine has it, still paused, and it finishes from there.
  laptop.links.sends["jobs"].get(id)!.controller.abort();
  laptop.links.sends["jobs"].clear();
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();
  laptop.links.sends.recover();
  expect((await call("GET")).sends[0]).toMatchObject({ id, state: "paused", files: 2 });
  await call("PUT", "/" + id, { paused: false });
  await vi.waitFor(async () => expect((await call("GET")).sends).toEqual([]), { timeout: 20_000 });
  expect(await arrived()).toEqual(["a.png", "b.png"]);

  // Cancelled: what arrived stays, and nothing half-sent is left on the other computer.
  const freshFile = join(laptop.root, "c.png");
  await writeFile(freshFile, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6, "c")]));
  const again = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [freshFile] });
  await call("PUT", "/" + again.sends[0]!.id, { paused: true });
  expect((await call("DELETE", "/" + again.sends[0]!.id)).sends).toEqual([]);
  await vi.waitFor(async () => expect(await partial()).toEqual([]), { timeout: 5000 });
  expect(await arrived()).toEqual(["a.png", "b.png"]);
  expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_sends").all()).toEqual([]);

  // The other computer out of reach: it waits instead of failing and reports the retry count.
  for (const c of account.computers.values()) if (c.options.hostname.includes("studio")) c.online = false;
  await laptop.links.refresh();
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: files });
  await vi.waitFor(async () => {
    const waiting = (await call("GET")).sends[0];
    expect(waiting).toMatchObject({
      state: "waiting", sent: 0,
      items: [
        { name: "a.png", sent: 0, state: "waiting" },
        { name: "b.png", sent: 0, state: "queued" },
      ],
    });
    expect(waiting?.retries).toBeGreaterThanOrEqual(1);
  }, { timeout: 5000 });
}, 60_000);

it("keeps a file change detected while paused until the editor chooses Retry", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Recording" });
  const file = join(laptop.root, "recording.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, Buffer.concat([picture, Buffer.alloc(1024)]));
  const { sends } = laptop.links;
  const inspect = fingerprints.inspectLocalFile;
  // Pause after the sender has recorded the size but before it checks for a copy on the other computer.
  vi.spyOn(fingerprints, "inspectLocalFile").mockImplementationOnce(async (...args) => {
    sends.pause(sends.list()[0]!.id, true);
    await truncate(file, picture.length);
    return inspect(...args);
  });
  const { sends: [send] } = await sends.start(studio.links.id, project.id, [file], "editor");
  await vi.waitFor(() => expect(sends.list()[0]).toMatchObject({
    state: "paused", items: [{ state: "failed", error: expect.stringMatching(/changed while it was being sent/) }],
  }), { timeout: 5000 });
  expect(sends.pause(send!.id, false).sends[0]).toMatchObject({ state: "failed" });
  expect((await studio.client.media(project.id)).media).toEqual([]);
  // Recovery must leave the same warning in place, too.
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL WHERE id=?").run(send!.id);
  const recovered = new FileSends(laptop.links);
  expect(recovered.list()).toMatchObject([{ state: "failed", id: send!.id }]);
  recovered.pause(send!.id, false);
  await vi.waitFor(() => expect(recovered.list()).toEqual([]), { timeout: 20_000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["recording.png"]);
}, 30_000);

it("stops sending a file that changes on its way and says why, then sends it again on Retry", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Recording" });
  const file = join(laptop.root, "a.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  // Mutate the file after the receiver has committed its first chunk, before the sender can read the next.
  const receive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let change: (() => Promise<void>) | undefined = () => appendFile(file, Buffer.alloc(1e6, 1));
  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    const response = await receive(peer, url, req);
    if (change && response.ok && url.pathname.endsWith("/chunk") && url.searchParams.get("offset") === "0") {
      const mutate = change;
      change = undefined;
      await mutate();
    }
    return response;
  });
  await writeFile(file, Buffer.concat([picture, Buffer.alloc(4e6)]));
  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  const failed = { state: "failed", items: [{ name: "a.png", state: "failed", error: expect.stringMatching(/changed while it was being sent/) }] };
  await vi.waitFor(async () => expect((await call("GET"))[0]).toMatchObject(failed), { timeout: 20_000 });
  // It isn't sent again and again in the background.
  await new Promise(r => setTimeout(r, 6000));
  const after = (await call("GET"))[0]!;
  expect(after).toMatchObject(failed);
  expect(after.retries).toBeUndefined();
  expect(await studio.client.media(project.id)).toMatchObject({ media: [] });
  // Once it's finished saving, Retry sends it whole.
  await call("PUT", "/" + send!.id, { paused: false });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 20_000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["a.png"]);

  // One cut short on its way says so too, rather than waiting on the other computer for bytes that never come.
  const short = join(laptop.root, "b.png");
  await writeFile(short, Buffer.concat([picture, Buffer.alloc(4e6)]));
  change = () => truncate(short, 2e6);
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [short] });
  await vi.waitFor(async () => expect((await call("GET"))[0]).toMatchObject({ ...failed, items: [{ ...failed.items[0], name: "b.png" }] }), { timeout: 20_000 });
  expect((await call("GET"))[0]?.retries).toBeUndefined();
}, 60_000);

it("holds a request until the files chosen before it have arrived from the other computer, and counts them as part of it", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, { method, headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Interview" });
  const host = studio.ctx.repos.hosts.put({ id: "host_studio", name: "Mac Studio", userId: "user", platform: "darwin", online: true,
    agents: [{ id: "claude", installed: true }], lastSeenAt: new Date().toISOString() });
  const ask = (instruction: string, context = {}) => createTask(studio.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction, context,
    createdBy: { type: "human", name: "Editor" } });
  // Scarlet's own checks run in slots of their own, which this host has none of.
  const start = () => claimTask(studio.ctx, host, undefined, ["claude"], undefined, []);
  const file = join(laptop.root, "a.png");
  await writeFile(file, Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(40e6)]));

  const before = ask("Asked before any file was chosen");
  await new Promise(r => setTimeout(r, 5));
  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await call("PUT", "/" + send!.id, { paused: true });
  const held = ask("Make a first cut");

  // The window says what it waits for, wherever the project is open from.
  const { files } = await laptop.remote(studio.links).filesOnTheWay(project.id);
  expect(files).toEqual([{ since: expect.any(String), sent: expect.any(Number), total: send!.total }]);
  expect(start()?.id).toBe(before.id);
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(before.id);
  expect(start()).toBeNull();

  // Still on their way after the other computer was asked about them again.
  await new Promise(r => setTimeout(r, 2500));
  expect(start()).toBeNull();

  const woken: string[] = [];
  studio.ctx.bus.on("task.queued", e => { woken.push(e.taskId); });
  await call("PUT", "/" + send!.id, { paused: false });
  await vi.waitFor(() => expect(woken).toContain(held.id), { timeout: 20_000 });
  expect((await studio.client.filesOnTheWay(project.id)).files).toEqual([]);
  expect(start()?.id).toBe(held.id);
  // It was chosen before the request, so it is part of it, however long it took to arrive.
  const [media] = (await studio.client.media(project.id)).media;
  expect(Date.parse(media!.addedAt!)).toBeLessThanOrEqual(Date.parse(held.createdAt!));
  expect(Date.parse(media!.addedAt!)).toBeGreaterThan(Date.parse(before.createdAt!));
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(held.id);

  // The editor can start without them, and cancelling the files lets a request go.
  const [again] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await call("PUT", "/" + again!.id, { paused: true });
  const early = ask("Add a title");
  expect(start()).toBeNull();
  await studio.client.startBeforeCalls(early.id);
  expect(start()?.id).toBe(early.id);
  studio.ctx.db.prepare("UPDATE tasks SET state='done', json=json_set(json,'$.state','done') WHERE id=?").run(early.id);
  const last = ask("Add music");
  expect(start()).toBeNull();
  await call("DELETE", "/" + again!.id);
  await vi.waitFor(() => expect(start()?.id).toBe(last.id), { timeout: 8000 });
}, 60_000);

it("reports live librarySync state across synced, syncing, out-of-sync, poke, and offline peers", async () => {
  const { account, studio, laptop } = await paired();
  // Before syncing any library index, an online peer starts in syncing until verified.
  expect((await laptop.links.view()).librarySync).toMatchObject({
    state: "syncing",
    syncing: true,
    peers: [{ id: studio.links.id, name: "Mac Studio", state: "syncing" }],
  });

  const { styleGuide } = await laptop.client.createStyleGuide({ name: "studio-look", instructions: "Clean white captions.", isDefault: true });
  const { skill } = await laptop.client.createSkill({ name: "fast-cut", content: "Cut pauses." });
  const lut = await importLut(laptop.ctx, { filename: "cool.cube", text: "LUT_3D_SIZE 2\n" + ["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n") });
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  vi.spyOn(studio.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, width: 1920, height: 1080 } as never);
  vi.spyOn(laptop.ctx.render, "probeMedia").mockResolvedValue({ kind: "video", duration: 1, width: 1920, height: 1080 } as never);
  await importTransitionPack(laptop.ctx, { filename: "swipe.mp4", stream: (async function* () { yield bytes; })() });

  await studio.links.library.sync();
  await laptop.links.library.sync();

  const syncedView = (await laptop.links.view()).librarySync!;
  expect(syncedView.state).toBe("synced");
  expect(syncedView.syncing).toBe(false);
  expect(syncedView.kinds).toEqual({ style: "synced", skill: "synced", transition: "synced", lut: "synced" });
  expect(syncedView.peers[0]).toMatchObject({
    id: studio.links.id,
    state: "synced",
    pending: { style: [], skill: [], transition: [], lut: [] },
  });
  expect(syncedView.peers[0]?.lastSyncedAt).toBeTruthy();
  expect(listLuts(studio.ctx).map(l => l.id)).toContain(lut.id);
  expect(studio.ctx.repos.skills.get(skill.id)?.name).toBe("fast-cut");

  // Editing a style locally immediately marks only style as syncing with that style id pending,
  // and becomes out_of_sync if still unconfirmed past the grace window.
  await laptop.client.updateStyleGuide(styleGuide.id, { instructions: "Use bold yellow captions." });
  const afterEdit = laptop.links.library.status();
  expect(afterEdit.kinds.style).toBe("syncing");
  expect(afterEdit.kinds.skill).toBe("synced");
  expect(afterEdit.peers[0]?.pending.style).toEqual([styleGuide.id]);
  const pastGrace = laptop.links.library.status(Date.now() + 30_000);
  expect(pastGrace.kinds.style).toBe("out_of_sync");
  expect(pastGrace.state).toBe("out_of_sync");

  // Poking the peer pulls the update immediately, and the next index check confirms exact match.
  const poke = await laptop.links.request(studio.links.id, "/library/poke", { method: "POST" });
  expect(poke.status).toBe(204);
  await laptop.links.library.sync();
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.instructions).toBe("Use bold yellow captions.");
  expect(laptop.links.library.status()).toMatchObject({
    state: "synced",
    kinds: { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
  });

  // Peer goes offline with no local changes since last verification -> calm "offline" state.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-mac-studio")!;
  studioNet.online = false;
  await laptop.links.refresh();
  expect(laptop.links.library.status()).toMatchObject({
    state: "offline",
    kinds: { style: "offline", skill: "offline", transition: "offline", lut: "offline" },
  });

  // Editing while the peer is offline marks that specific kind/item out_of_sync until it returns.
  await laptop.client.updateStyleGuide(styleGuide.id, { instructions: "Offline edit." });
  expect(laptop.links.library.status()).toMatchObject({
    state: "out_of_sync",
    kinds: { style: "out_of_sync", skill: "offline" },
    peers: [{ id: studio.links.id, pending: { style: [styleGuide.id] } }],
  });

  // Peer returns online and syncs -> back to synced.
  studioNet.online = true;
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  await laptop.links.refresh();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.links.library.status().state).toBe("synced");
}, 30_000);

it("keeps GET /api/devices healthy and preserves saved styles when a stored style row fails schema validation", async () => {
  const { studio, laptop } = await paired();
  const { styleGuide } = await laptop.client.createStyleGuide({ name: "studio-look", instructions: "Clean white captions.", isDefault: true });
  await laptop.client.createSkill({ name: "fast-cut", content: "Cut pauses." });
  await studio.links.library.sync();
  await laptop.links.library.sync();
  expect(laptop.links.library.status().state).toBe("synced");

  // Direct SQLite writes exceeding the usageRule limit are blocked by the style_guides validation trigger.
  const raw = (laptop.ctx.db.prepare("SELECT json FROM style_guides WHERE id = ?").get(styleGuide.id) as { json: string }).json;
  const corrupted = JSON.parse(raw) as Record<string, unknown>;
  corrupted.graphics = [{
    id: "gfx_bad_rule",
    name: "Float over the shoulder",
    kind: "graphic",
    html: "<div>Card</div>",
    editableText: true,
    usageRule: "x".repeat(600),
  }];
  expect(() =>
    laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id),
  ).toThrow(/style_guides graphic usageRule must be at most 500 characters/);

  // Simulate a pre-existing out-of-schema row left behind by an earlier build before the trigger existed,
  // then re-run ensureGraphics so the trigger is back in place for subsequent writes.
  laptop.ctx.db.exec("DROP TRIGGER style_guides_validate_update;");
  laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id);
  ensureGraphics(laptop.ctx.db);

  // GET /api/devices must stay 200 with live Tailscale/peer state and truthful out_of_sync style status.
  const devicesRes = await fetch(laptop.baseUrl + "/api/devices", { headers: { authorization: "Bearer " + laptop.token } });
  expect(devicesRes.status).toBe(200);
  const devicesBody = await devicesRes.json() as Awaited<ReturnType<typeof laptop.links.view>>;
  expect(devicesBody.state).toBe("on");
  expect(devicesBody.peers[0]).toMatchObject({ id: studio.links.id, online: true, status: "online" });
  expect(devicesBody.librarySync).toMatchObject({
    state: "out_of_sync",
    kinds: { style: "out_of_sync", skill: "synced", transition: "synced", lut: "synced" },
  });
  expect(devicesBody.librarySync?.peers[0]?.error).toMatch(/style_guides.*usageRule/);

  // Reading the broken table directly surfaces a clear stored-record error (500), never 400 "request validation failed".
  const stylesRes = await fetch(laptop.baseUrl + "/api/style-guides", { headers: { authorization: "Bearer " + laptop.token } });
  expect(stylesRes.status).toBe(500);
  const stylesBody = await stylesRes.json() as { error: { code: string; message: string } };
  expect(stylesBody.error.code).toBe("internal_error");
  expect(stylesBody.error.message).toMatch(/Saved style_guides record is invalid.*usageRule/);

  // Scanning/syncing must never tombstone saved styles or delete them on the peer.
  await laptop.links.library.sync();
  await studio.links.library.sync();
  const assetRow = laptop.ctx.db.prepare("SELECT deleted FROM linked_assets WHERE kind = 'style' AND id = ?").get(styleGuide.id) as { deleted: number };
  expect(assetRow.deleted).toBe(0);
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.name).toBe("studio-look");

  // Other healthy library kinds keep syncing normally while styles are unreadable.
  const { skill: peerSkill } = await studio.client.createSkill({ name: "keep-syncing", content: "Tighten gaps." });
  await laptop.links.library.sync();
  expect(laptop.ctx.repos.skills.get(peerSkill.id)?.name).toBe("keep-syncing");

  // Even an unexpected error in library.status() cannot break GET /api/devices.
  vi.spyOn(laptop.links.library, "status").mockImplementationOnce(() => { throw new Error("unexpected sync status failure"); });
  const guardedRes = await fetch(laptop.baseUrl + "/api/devices", { headers: { authorization: "Bearer " + laptop.token } });
  expect(guardedRes.status).toBe(200);
  expect((await guardedRes.json() as { state: string }).state).toBe("on");

  // Fixing the stored usageRule (including a 320-char rule within the raised 500-char limit) recovers sync cleanly.
  const longValidRule = "Float a screenshot over the studio camera. ".repeat(8).trim();
  expect(longValidRule.length).toBeGreaterThan(240);
  expect(longValidRule.length).toBeLessThanOrEqual(500);
  (corrupted.graphics as Array<Record<string, unknown>>)[0]!.usageRule = longValidRule;
  laptop.ctx.db.prepare("UPDATE style_guides SET json = ? WHERE id = ?").run(JSON.stringify(corrupted), styleGuide.id);

  await laptop.links.library.sync();
  await studio.links.library.sync();
  await laptop.links.library.sync();
  const recovered = laptop.links.library.status();
  expect(recovered.state).toBe("synced");
  expect(recovered.kinds).toEqual({ style: "synced", skill: "synced", transition: "synced", lut: "synced" });
  expect(recovered.peers[0]?.error).toBeUndefined();
  expect(studio.ctx.repos.styleGuides.get(styleGuide.id)?.graphics[0]?.usageRule).toBe(longValidRule);
}, 30_000);

it("serves cached local preview thumbnails for visual items while a file send is active", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Transfer Thumbs" });

  // Build a real short video, still image, and audio-only file on the sending computer.
  const video = join(laptop.root, "clip.mp4");
  const still = join(laptop.root, "still.png");
  const audio = join(laptop.root, "voice.wav");
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=0x2266aa:s=320x180:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", video], { stdio: "ignore" });
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=0xdd6622:s=160x90:d=0.1", "-frames:v", "1", still], { stdio: "ignore" });
  execFileSync(FFMPEG, ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "1", audio], { stdio: "ignore" });

  const startRes = await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [video, still, audio, "https://example.com/clip.mp4"] }),
  });
  expect(startRes.status).toBe(202);
  const { sends } = await startRes.json() as { sends: FileSend[] };
  const sendId = sends[0]!.id;
  await fetch(laptop.baseUrl + "/api/devices/sends/" + sendId, {
    method: "PUT",
    headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
    body: JSON.stringify({ paused: true }),
  });

  const extractSpy = vi.spyOn(laptop.ctx.render, "extractFrame");
  const frameUrl = (index: string | number, w = 320) =>
    `${laptop.baseUrl}/api/devices/sends/${sendId}/items/${index}/frame?token=${encodeURIComponent(laptop.token)}&w=${w}`;

  // Video item returns a real JPEG thumbnail, cached across repeated requests.
  const videoRes = await fetch(frameUrl(0, 320));
  expect(videoRes.status).toBe(200);
  expect(videoRes.headers.get("content-type")).toBe("image/jpeg");
  expect(videoRes.headers.get("cache-control")).toBe("private, max-age=3600");
  const videoBytes = Buffer.from(await videoRes.arrayBuffer());
  expect(videoBytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(extractSpy).toHaveBeenCalledTimes(1);

  const cachedRes = await fetch(frameUrl(0, 320));
  expect(cachedRes.status).toBe(200);
  expect(Buffer.from(await cachedRes.arrayBuffer())).toEqual(videoBytes);
  expect(extractSpy).toHaveBeenCalledTimes(1);

  // Still image returns a real JPEG thumbnail.
  const stillRes = await fetch(frameUrl(1, 320));
  expect(stillRes.status).toBe(200);
  expect(Buffer.from(await stillRes.arrayBuffer()).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));

  // Audio, URL, out-of-range, and invalid index return 404/400 cleanly.
  expect((await fetch(frameUrl(2))).status).toBe(404);
  expect((await fetch(frameUrl(3))).status).toBe(404);
  expect((await fetch(frameUrl(99))).status).toBe(404);
  expect((await fetch(frameUrl("nope"))).status).toBe(400);

  // Once cancelled, the transfer thumbnail endpoint returns 404.
  await fetch(laptop.baseUrl + "/api/devices/sends/" + sendId, {
    method: "DELETE",
    headers: { authorization: "Bearer " + laptop.token },
  });
  expect((await fetch(frameUrl(0))).status).toBe(404);
}, 30_000);

it("reuses existing raw video files on the destination when moving a project, without uploading them", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const altVideo = Buffer.from(sampleVideo);
  // Same byte length as sampleVideo, different interior payload -> must NOT be reused!
  altVideo[Math.floor(altVideo.length / 2)] ^= 0xff;

  // Destination (laptop) already has sampleVideo inside an unrelated project under a different filename,
  // and has altVideo's filename with different bytes in ~/Movies.
  const { project: existingProject } = await laptop.client.createProject({ name: "Existing on Laptop" });
  laptop.ctx.paths.ensureProject(existingProject.id);
  const existingOnLaptop = join(laptop.ctx.paths.media(existingProject.id), "med_existing.mp4");
  await writeFile(existingOnLaptop, sampleVideo);
  laptop.ctx.repos.projects.putMedia(existingProject.id, {
    id: "med_existing", kind: "video", name: "already-there-different-name.mp4",
    path: "med_existing.mp4", duration: 2,
  }, "ready");

  const laptopMovies = join(resolveHomeDir(laptop.ctx), process.platform === "darwin" ? "Movies" : "Videos");
  await mkdir(laptopMovies, { recursive: true });
  await writeFile(join(laptopMovies, "different-content.mp4"), sampleVideo); // same filename as altVideo below, wrong bytes!

  // Source (studio) project contains both the matching video and a same-size non-matching video.
  const { project } = await studio.client.createProject({ name: "Reimann Move" });
  const srcMatch = join(studio.root, "2026-12-03 10-20-30.mp4");
  const srcDiff = join(studio.root, "different-content.mp4");
  await writeFile(srcMatch, sampleVideo);
  await writeFile(srcDiff, altVideo);
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_match", kind: "video", name: "2026-12-03 10-20-30.mp4",
    path: srcMatch, storage: "linked", duration: 2,
  }, "ready");
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_diff", kind: "video", name: "different-content.mp4",
    path: srcDiff, storage: "linked", duration: 2,
  }, "ready");

  const uploadedPaths: string[] = [];
  const origRequest = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation((peer, path, init, opts) => {
    if (init?.method === "PUT" && /^\/move\/[^/]+\/file\/\d+$/.test(path)) uploadedPaths.push(path);
    return origRequest(peer, path, init, opts);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(job.state, job.error).toBe("done"), { timeout: 15_000 });

  // Only the non-matching file (and any non-media files) were uploaded; the matching raw video was reused locally!
  expect(job.reusedFiles).toBe(1);
  expect(job.reusedBytes).toBe(sampleVideo.length);
  expect(uploadedPaths).toHaveLength(1);

  // Moved project has exact bytes for both media files and stays intact even if the earlier project is deleted.
  const moved = laptop.ctx.repos.projects.get(project.id)!;
  const movedMatch = moved.media.find(m => m.name === "2026-12-03 10-20-30.mp4")!;
  const movedDiff = moved.media.find(m => m.name === "different-content.mp4")!;
  await rm(existingOnLaptop, { force: true });
  expect((await readFile(join(laptop.ctx.paths.media(project.id), movedMatch.path))).equals(sampleVideo)).toBe(true);
  expect((await readFile(join(laptop.ctx.paths.media(project.id), movedDiff.path))).equals(altVideo)).toBe(true);
}, 30_000);

it("falls back to normal upload when moving a project to an older peer that rejects /move/:id/reuse", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const { project } = await studio.client.createProject({ name: "Legacy Peer Move" });
  const src = join(studio.root, "clip.mp4");
  await writeFile(src, sampleVideo);
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "med_legacy", kind: "video", name: "clip.mp4", path: src, storage: "linked", duration: 2,
  }, "ready");

  const origRequest = studio.links.request.bind(studio.links);
  vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init, opts) => {
    if (/^\/move\/[^/]+\/reuse$/.test(path)) {
      return Response.json({ error: { code: "move_state", message: "This step of the move is already complete or unavailable." } }, { status: 409 });
    }
    return origRequest(peer, path, init, opts);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(job.state, job.error).toBe("done"), { timeout: 15_000 });
  expect(job.reusedFiles).toBeUndefined();
  const moved = laptop.ctx.repos.projects.get(project.id)!;
  expect(await readFile(join(laptop.ctx.paths.media(project.id), moved.media[0]!.path))).toEqual(sampleVideo);
}, 30_000);

it("reuses existing raw videos on the destination during FileSends and direct remote imports without uploading bytes", async () => {
  const { studio, laptop } = await paired();
  const sampleVideo = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  const pngBytes = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    Buffer.alloc(300_000, "z"),
  ]);

  // Put sampleVideo in studio's default Scarlet video folder under a different name so content-based reuse finds it.
  const studioDef = defaultVideoFolder(studio.ctx);
  await mkdir(studioDef, { recursive: true });
  await writeFile(join(studioDef, "previously-transferred.mp4"), sampleVideo);

  // Put a copy on laptop to send to a new project on studio, along with a brand-new file.
  const existingOnLaptop = join(laptop.root, "2026-12-03 10-20-30.mp4");
  const brandNewOnLaptop = join(laptop.root, "fresh-still.png");
  await writeFile(existingOnLaptop, sampleVideo);
  await writeFile(brandNewOnLaptop, pngBytes);

  const { project } = await studio.client.createProject({ name: "Reimann MBS" });

  const uploadedUrls: string[] = [];
  const reuseUrls: string[] = [];
  const isUpload = (path: string, method?: string) =>
    (method === "POST" && (/^\/api\/projects\/[^/]+\/media(?:\?|$)/.test(path) || /^\/send\/[^/]+\/complete$/.test(path)))
    || (method === "PUT" && /^\/api\/projects\/[^/]+\/media\/chunks\/[^/]+$/.test(path));
  const origRequest = laptop.links.request.bind(laptop.links);
  const requestSpy = vi.spyOn(laptop.links, "request").mockImplementation((peer, path, init, opts) => {
    if (isUpload(path, init?.method)) uploadedUrls.push(path);
    if (init?.method === "POST" && path === "/media/reuse") reuseUrls.push(path);
    return origRequest(peer, path, init, opts);
  });

  // 1. Mixed FileSends batch: existing video is reused locally; new file uploads normally.
  const startRes = await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [existingOnLaptop, brandNewOnLaptop] }),
  });
  expect(startRes.status).toBe(202);
  await vi.waitFor(async () => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends", { headers: { authorization: "Bearer " + laptop.token } });
    expect((await res.json() as { sends: FileSend[] }).sends).toEqual([]);
  }, { timeout: 20_000 });

  expect(reuseUrls.length).toBeGreaterThanOrEqual(2);
  // Only the brand-new PNG was uploaded; the existing MP4 sent 0 upload bytes!
  expect(uploadedUrls).toHaveLength(1);
  const mediaList = (await studio.client.media(project.id)).media;
  expect(mediaList.map(m => m.name).sort()).toEqual(["2026-12-03 10-20-30.mp4", "fresh-still.png"]);

  // 2. Direct remote import proxy (/api/devices/to/:peer/api/projects/:id/media/import) also reuses without uploading.
  uploadedUrls.length = 0;
  const { project: project2 } = await studio.client.createProject({ name: "Direct Import Reuse" });
  const directRes = await fetch(`${laptop.baseUrl}/api/devices/to/${studio.links.id}/api/projects/${project2.id}/media/import`, {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ path: existingOnLaptop, name: "2026-12-03 10-20-30.mp4" }),
  });
  expect(directRes.status).toBe(201);
  expect(uploadedUrls).toEqual([]);
  expect((await studio.client.media(project2.id)).media.map(m => m.name)).toEqual(["2026-12-03 10-20-30.mp4"]);

  // 3. Older peer rejecting /media/reuse with 403 falls back cleanly to normal upload.
  uploadedUrls.length = 0;
  requestSpy.mockImplementation(async (peer, path, init, opts) => {
    if (path === "/media/reuse") return Response.json({ error: { code: "forbidden", message: "Do this on Studio." } }, { status: 403 });
    if (isUpload(path, init?.method)) uploadedUrls.push(path);
    return origRequest(peer, path, init, opts);
  });
  const { project: project3 } = await studio.client.createProject({ name: "Legacy Peer Send" });
  await fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST",
    headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project3.id, sources: [existingOnLaptop] }),
  });
  await vi.waitFor(async () => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends", { headers: { authorization: "Bearer " + laptop.token } });
    expect((await res.json() as { sends: FileSend[] }).sends).toEqual([]);
  }, { timeout: 20_000 });
  expect(uploadedUrls).toHaveLength(1);
  expect((await studio.client.media(project3.id)).media.map(m => m.name)).toEqual(["2026-12-03 10-20-30.mp4"]);
}, 60_000);

it.each(["lost request", "lost reply", "expired on an older peer", "missing files"])(
  "keeps a recoverable original across move retries and restarts after a %s", async interruption => {
    const { studio, laptop } = await paired();
    const { project } = await studio.client.createProject({ name: "Once only" });
    const file = (ctx: Ctx) => join(ctx.paths.project(project.id), "original.txt");
    await writeFile(file(studio.ctx), "only copy");
    const request = studio.links.request.bind(studio.links);
    let dropped = false;
    const interception = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
      if (!path.endsWith("/commit")) return request(peer, path, init);
      if (interruption === "lost reply") {
        const reply = await request(peer, path, init);
        await reply.body?.cancel();
      }
      dropped = true;
      throw new Error("offline");
    });
    const move = studio.links.moves.start(project.id, laptop.links.id);
    await vi.waitFor(() => expect(dropped, move.error).toBe(true), { timeout: 10_000 });
    expect(move.state).toBe("finishing");
    expect(studio.ctx.repos.projects.listDeleted().map(p => p.id)).toContain(project.id);
    const receiver = new ProjectMoves(laptop.links);
    laptop.ctx.db.prepare("UPDATE linked_incoming SET updated=? WHERE id=?").run(Date.now() - 25 * 3600_000, move.id);
    await receiver.recover();
    if (interruption === "expired on an older peer") {
      laptop.ctx.db.prepare("DELETE FROM linked_incoming WHERE id=?").run(move.id);
      await rm(join(laptop.root, "device-transfers", move.id), { recursive: true, force: true });
    } else if (interruption === "missing files") {
      await rm(join(laptop.root, "device-transfers", move.id, "files", "original.txt"));
    }
    expect(purgeTrash(studio.ctx, Date.now() + 31 * 86_400_000)).toBe(0);
    expect(await readFile(file(studio.ctx), "utf8")).toBe("only copy");
    interception.mockRestore();
    const sender = new ProjectMoves(studio.links);
    const restored = vi.fn();
    studio.ctx.bus.on("ws", event => {
      if (event.type === "devices.updated" && studio.ctx.repos.projects.header(project.id)) restored();
    });
    await sender.recover();
    expect(studio.ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(project.id)).toBeUndefined();
    if (interruption === "expired on an older peer" || interruption === "missing files") {
      expect(sender.list()).toMatchObject([{ state: "failed" }]);
      expect(restored).toHaveBeenCalled();
      expect(studio.ctx.repos.projects.header(project.id)?.name).toBe(project.name);
      expect(await readFile(file(studio.ctx), "utf8")).toBe("only copy");
      expect(laptop.ctx.repos.projects.header(project.id)).toBeFalsy();
      expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_incoming WHERE id=?").get(move.id)).toBeUndefined();
    } else {
      expect(sender.list()).toMatchObject([{ state: "done" }]);
      expect(laptop.ctx.repos.projects.summaries().map(p => p.id)).toEqual([project.id]);
      expect(await readFile(file(laptop.ctx), "utf8")).toBe("only copy");
      expect(purgeTrash(studio.ctx, Date.now() + 31 * 86_400_000)).toBe(1);
    }
  }, 30_000);

it("reserves copy slots and disk space only for incoming moves still copying", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Unrelated move" });
  const { db } = laptop.ctx;
  const begin = async () => {
    const { manifest } = await snapshot(studio.ctx, project.id);
    return studio.links.request(laptop.links.id, "/move/" + crypto.randomUUID() + "/begin",
      { method: "POST", body: manifestForPeer(manifest) });
  };
  for (let i = 0; i < 4; i++) {
    db.prepare(`INSERT INTO linked_incoming(id,peer,project,target,state,names,updated,bytes)
      VALUES(?,?,?,?,'copying','{}',?,?)`).run(crypto.randomUUID(), studio.links.id, "p" + i, "p" + i, Date.now(), 1e15);
  }
  expect(await (await begin()).json()).toMatchObject({ error: { code: "move_busy" } });
  db.exec("UPDATE linked_incoming SET state='sealed' WHERE project<>'p0'");
  expect(await (await begin()).json()).toMatchObject({ error: { code: "disk_space" } });
  // Older receivers recorded a nonzero reservation even after sealing.
  db.exec("UPDATE linked_incoming SET state='sealed'");
  expect(await (await begin()).json()).toMatchObject({ hash: expect.any(String) });
  expect(db.prepare("SELECT count(*) AS n FROM linked_incoming WHERE state='sealed'").get()).toEqual({ n: 4 });
});

it("releases cancelled moves while the old peer is offline and resumes cleanup separately after restart", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Cancelled" });
  const request = studio.links.request.bind(studio.links);
  const offline = vi.spyOn(studio.links, "request").mockImplementation(async (peer, path, init) => {
    if (path.startsWith("/move/")) throw new Error("offline");
    return request(peer, path, init);
  });
  const { db } = studio.ctx;
  const move = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(move.id)).toEqual({ worker: null }));
  studio.links.moves.cancel(move.id);
  expect(move.state).toBe("cancelled");
  const again = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(again.id)).toEqual({ worker: null }));
  // An older engine shut down after cancelling but before it could reach the destination.
  db.prepare("UPDATE linked_outgoing SET state='discard' WHERE id=?").run(again.id);
  const restarted = new ProjectMoves(studio.links);
  expect(db.prepare("SELECT id FROM linked_move_discards").all()).toHaveLength(2);
  const third = restarted.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(db.prepare("SELECT worker FROM linked_outgoing WHERE id=?").get(third.id)).toEqual({ worker: null }));
  const resumed = new ProjectMoves(studio.links);
  expect(() => resumed.cancel(third.id, studio.links.id)).toThrow(/another computer/);
  resumed.cancel(third.id, laptop.links.id);
  expect(db.prepare("SELECT id FROM linked_outgoing").all()).toHaveLength(0);
  offline.mockRestore();
  await resumed.recover();
  await vi.waitFor(() => expect(db.prepare("SELECT id FROM linked_move_discards").all()).toHaveLength(0));
  const final = resumed.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(final.state, final.error).toBe("done"), { timeout: 10_000 });
}, 30_000);

it("resumes an interrupted project move from already-transferred files when the destination returns online", async () => {
  const { studio, laptop, account } = await paired();
  const { project } = await studio.client.createProject({ name: "Resumable Move" });
  const clipA = Buffer.alloc(128 * 1024, 0x41);
  const clipB = Buffer.alloc(128 * 1024, 0x42);
  const fileA = join(studio.root, "clipA.mp4");
  const fileB = join(studio.root, "clipB.mp4");
  await writeFile(fileA, clipA);
  await writeFile(fileB, clipB);
  const now = new Date().toISOString();
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)")
    .run("med_a", project.id, JSON.stringify({ id: "med_a", kind: "video", name: "Clip A", path: fileA, storage: "linked", duration: 2 }), now);
  studio.ctx.db.prepare("INSERT INTO media(id,project_id,status,json,created_at) VALUES(?,?,'ready',?,?)")
    .run("med_b", project.id, JSON.stringify({ id: "med_b", kind: "video", name: "Clip B", path: fileB, storage: "linked", duration: 2 }), now);

  // Drop the destination peer on the second file transfer so the move pauses in `copying` with file 0 already received!
  const laptopNet = [...account.computers.values()].find(c => c.options.hostname === "scarlet-macbook-pro")!;
  const origRequest = studio.links.request.bind(studio.links);
  const putPaths: string[] = [];
  let droppedOnce = false;
  vi.spyOn(studio.links, "request").mockImplementation(async (peerId, path, init) => {
    if (init?.method === "PUT" && path.includes("/file/")) {
      putPaths.push(path);
      if (!droppedOnce && path.endsWith("/file/1")) {
        droppedOnce = true;
        laptopNet.online = false;
        throw new Error("That computer isn’t reachable right now.");
      }
    }
    return origRequest(peerId, path, init);
  });

  const job = studio.links.moves.start(project.id, laptop.links.id);
  await vi.waitFor(() => expect(droppedOnce).toBe(true), { timeout: 10_000 });
  // Wait for the sender loop to unwind after the drop: it stays in `copying` (not failed/discarded).
  await vi.waitFor(() => {
    const row = studio.ctx.db.prepare("SELECT state, worker FROM linked_outgoing WHERE id = ?").get(job.id) as { state: string; worker: number | null };
    expect(row).toEqual({ state: "copying", worker: null });
  }, { timeout: 10_000 });

  // Peer comes back online -> recovery probes `/move/<id>/status`, skips already-received `/file/0`, and finishes `/file/1`!
  laptopNet.online = true;
  (studio.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  studio.links.moves.recover();
  await vi.waitFor(() => expect(studio.links.moves.list().find(m => m.id === job.id)?.state).toBe("done"), { timeout: 15_000 });
  expect(putPaths.filter(p => p.endsWith("/file/0"))).toHaveLength(1);
  expect(putPaths.filter(p => p.endsWith("/file/1")).length).toBeGreaterThanOrEqual(2);
  const imported = laptop.ctx.repos.projects.get(project.id)!;
  expect(imported.media).toHaveLength(2);
  expect(await readFile(join(laptop.ctx.paths.media(project.id), imported.media.find(m => m.id === "med_b")!.path))).toEqual(clipB);
}, 30_000);

// Allow for private library setup through PowerShell on two or three Windows computers.
// The render and automatic save each have their own five-second deadline below.
it.each(["host", "laptop"])("honors a linked export to the %s and keeps the rendered bytes available after release", async destination => {
  const { studio, laptop, account } = await paired();
  const remote = laptop.remote(studio.links);
  const movies = join(studio.root, "Movies");
  studio.ctx.options.env = { ...studio.ctx.options.env, SCARLET_EXPORTS_DIR: movies };
  const folder = join(movies, "Scarlet Exports");
  await mkdir(folder, { recursive: true });
  const { project } = await studio.client.createProject({ name: "Interview" });
  studio.ctx.repos.projects.putMedia(project.id, {
    id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 2, hasAudio: true,
  }, "ready");
  const { version } = storeVersion(studio.ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 2 }]), { parent: null });
  const bytes = await readFile(new URL("../../../web/public/sample.mp4", import.meta.url));
  vi.spyOn(studio.ctx.render, "renderFullCached").mockImplementation(async (_p, _t, _cache, out) => writeFile(out, bytes));

  const owner = crypto.randomUUID(), name = "Final Cut.mp4";
  const onHost = destination === "host", ticket = onHost ? 0 : 42;
  const { render } = await remote.requestRender(project.id, {
    kind: "full", quality: "delivery", version, owner, export: { name, ticket, onHost },
  });
  await vi.waitFor(async () => expect((await remote.render(render.id)).render.state).toBe("done"), { timeout: 5_000 });
  // Wait only for this export. A laptop download never schedules a host save.
  if (onHost) await vi.waitFor(() => {
    expect(studio.ctx.repos.renders.get(render.id)?.export?.savedPath).toBe(join(folder, name));
  }, { timeout: 5_000 });
  expect((await remote.exports()).renders).toMatchObject([{ id: render.id, export: { owner, ticket, onHost, deviceId: laptop.links.id } }]);
  expect((await studio.client.exports()).renders).toEqual([]);
  if (onHost) {
    const path = join(folder, name);
    expect((await readFile(path)).equals(bytes)).toBe(true);
    const saved = await deviceRequest(laptop, "/exports/" + studio.links.id, "POST", { renderId: render.id, owner });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ path, downloadId: owner });
  }
  expect(await readdir(folder)).toEqual(onHost ? [name] : []);

  await remote.releaseRender(render.id, owner);
  expect((await remote.exports()).renders).toEqual([]);
  const download = await fetch(remote.renderFileUrl(render.id));
  expect(download.status).toBe(200);
  expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);

  // The render cache is disposable. Only the peer that requested a host save can still get that export.
  await rm(studio.ctx.paths.renders(project.id), { recursive: true, force: true });
  const resource = `/exports/${owner}/file`;
  const url = remote.fileUrl(resource);
  if (!onHost) {
    expect((await fetch(url)).status).toBe(404);
    return;
  }
  const other = await machine("Other laptop", account);
  await other.links.signIn();
  await linked(other.links, studio.links);
  expect((await fetch(other.remote(studio.links).fileUrl(resource))).status).toBe(404);
  const head = await fetch(url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(bytes.length));
  const file = await fetch(url);
  expect(file.status).toBe(200);
  expect(file.headers.get("content-length")).toBe(String(bytes.length));
  expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
  const range = await fetch(url, { headers: { Range: "bytes=10-29" } });
  expect(range.status).toBe(206);
  expect(range.headers.get("content-range")).toBe(`bytes 10-29/${bytes.length}`);
  expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(10, 30));
  expect((await fetch(url, { headers: { Range: `bytes=${bytes.length}-` } })).status).toBe(416);

  const path = join(folder, name), original = join(folder, "original.mp4");
  await rename(path, original);
  await writeFile(path, Buffer.alloc(bytes.length, 1));
  expect((await fetch(url)).status).toBe(404);
  await rm(path);
  if (process.platform !== "win32") {
    await symlink(original, path);
    expect((await fetch(url)).status).toBe(404);
  }
}, process.platform === "win32" ? 30_000 : 15_000);

it("automatically saves an onHost export on the host machine when its render finishes and keeps saveOnDevice idempotent", async () => {
  const { studio, laptop } = await paired();
  const exportsDir = join(studio.root, "saved-exports");
  const prevEnv = studio.ctx.options.env;
  studio.ctx.options.env = { ...prevEnv, SCARLET_EXPORTS_DIR: exportsDir };
  try {
    const owner = "11111111-1111-4111-8111-111111111111";
    const { project } = await studio.client.createProject({ name: "Auto Host Export" });
    const renderFile = join(studio.ctx.paths.renders(project.id), "rnd_hostauto.mp4");
    await mkdir(studio.ctx.paths.renders(project.id), { recursive: true });
    await writeFile(renderFile, Buffer.from("rendered-mp4-bytes"));
    const render = {
      id: "rnd_hostauto",
      projectId: project.id,
      version: "v1",
      kind: "export" as const,
      quality: "delivery" as const,
      key: "k1",
      range: null,
      state: "done" as const,
      progress: 1,
      path: "rnd_hostauto.mp4",
      export: { owner, name: "Final Cut.mp4", ticket: 0, onHost: true, deviceId: laptop.links.id },
      createdAt: new Date().toISOString(),
    };
    studio.ctx.repos.renders.put(render);
    const { saveOnDevice, wireHostExportCompletion } = await import("./export.js");
    // A blocked destination must not send the host's private filesystem error to the other computer.
    await writeFile(exportsDir, "This is a file, not a folder.");
    const failed = await deviceRequest(laptop, "/exports/" + studio.links.id, "POST", { renderId: render.id, owner });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: {
      code: "export_save_failed", message: "Couldn’t save the video. Check the Scarlet Exports folder on the project computer and try again.",
    } });
    await rm(exportsDir);
    wireHostExportCompletion(studio.ctx);
    await vi.waitFor(() => {
      const saved = studio.ctx.repos.renders.get("rnd_hostauto")?.export?.savedPath;
      expect(saved).toBeTruthy();
    }, { timeout: 5_000 });
    const firstPath = studio.ctx.repos.renders.get("rnd_hostauto")!.export!.savedPath!;
    expect(await readFile(firstPath, "utf8")).toBe("rendered-mp4-bytes");
    expect(studio.logs.filter(line => line.includes("[export]")).join("\n")).not.toContain(exportsDir);

    // Calling saveOnDevice a second time returns the exact same savedPath without writing a second copy.
    const second = await saveOnDevice(studio.ctx, laptop.links.id, { renderId: "rnd_hostauto", owner });
    expect(second.path).toBe(firstPath);
  } finally {
    studio.ctx.options.env = prevEnv;
  }
}, 15_000);

it("lets older senders fall back to a single upload when they probe the retired chunk route", async () => {
  const { laptop, studio } = await paired();
  const { project } = await studio.client.createProject({ name: "Transfer" });
  const id = crypto.randomUUID();
  const path = `/api/projects/${project.id}/media`;
  const probe = await laptop.links.request(studio.links.id, `${path}/chunks/${id}`);
  // The original sender retries as multipart only for a missing route or a 405.
  expect(probe.status).toBe(404);
  expect(await probe.json()).toMatchObject({ error: { message: expect.stringMatching(/^no route/) } });

  const file = join(laptop.root, "picture.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, png);
  const res = await laptop.links.request(studio.links.id, `${path}?importId=${id}`, await fileUpload(file));
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ media: { name: "picture.png", hash: createHash("sha256").update(png).digest("hex") } });
});

it("checks remaining space for each linked send chunk and preserves confirmed bytes on refusal", async () => {
  const { laptop, studio } = await paired();
  const { project } = await studio.client.createProject({ name: "Send" });
  const id = crypto.randomUUID();
  const hash = (data: string) => createHash("sha256").update(data).digest("hex");
  const openSend = () => laptop.links.request(studio.links.id, `/send/${id}/open`,
    jsonRequest({ projectId: project.id, name: "frame.png", size: 6, headHash: hash("abcdef") }));
  const send = (offset: number, data: string) => laptop.links.request(studio.links.id,
    `/send/${id}/chunk?offset=${offset}&hash=${hash(data)}`, { method: "PUT", body: data, headers: { "content-length": String(data.length) } });
  expect((await openSend()).status).toBe(200);
  expect((await send(0, "abc")).status).toBe(200);
  studio.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "9999999999999999";
  expect((await send(3, "def")).status).toBe(507);
  expect(await readFile(studio.links.incomingSends.partPath(id), "utf8")).toBe("abc");
  studio.ctx.options.env!.SCARLET_MIN_FREE_BYTES = "0";
  expect(await (await openSend()).json()).toMatchObject({ offset: 3 });
  // Fail after the first byte of a retry reaches disk. The next attempt must still begin at byte three.
  const incoming = studio.links.incomingSends;
  const url = new URL(`/send/${id}/chunk?offset=3&hash=${hash("def")}`, studio.baseUrl);
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Buffer.from("d")); },
    async pull() {
      expect(await readFile(incoming.partPath(id), "utf8")).toBe("abcd");
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  }, { highWaterMark: 0 });
  const request = new Request(url, { method: "PUT", headers: { "content-length": "3" }, body, duplex: "half" } as RequestInit);
  await expect(incoming.receive(laptop.links.id, url, request)).rejects.toMatchObject({ status: 507 });
  expect(await readFile(incoming.partPath(id), "utf8")).toBe("abc");
  expect((await send(3, "def")).status).toBe(200);
  expect(await readFile(studio.links.incomingSends.partPath(id), "utf8")).toBe("abcdef");
});

it("resumes a transfer from the confirmed byte offset across sender restart, receiver restart, and network drops without re-sending earlier bytes", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Resumable" });

  // Deterministic 5 MiB valid PNG (header + patterned body so corruption or mis-offset is guaranteed to change SHA-256).
  const pngHeader = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const payload = Buffer.alloc(5 * 1024 * 1024);
  pngHeader.copy(payload, 0);
  for (let i = pngHeader.length; i < payload.length; i++) payload[i] = (i * 31 + (i >> 8)) & 0xff;
  const expectedHash = createHash("sha256").update(payload).digest("hex");
  const sourceFile = join(laptop.root, "camera.png");
  await writeFile(sourceFile, payload);

  const stagedDir = join(studio.ctx.paths.root, "device-sends");
  const chunkOffsets: number[] = [];
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let phase: "beforeSenderRestart" | "beforeReceiverRestart" | "normal" = "beforeSenderRestart";
  let resolveSenderInterrupt!: () => void;
  const senderInterrupted = new Promise<void>(r => { resolveSenderInterrupt = r; });
  let firstOffsetAfterSenderRestart = -1;
  let offsetBeforeReceiverRestart = 0;

  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (url.pathname.endsWith("/chunk") && req.method === "PUT") {
      const offset = Number(url.searchParams.get("offset"));
      if (phase === "beforeSenderRestart" && offset > 0) {
        // Chunk 0 (1 MiB) is already committed on destination; interrupt mid-transfer to simulate sender restart.
        phase = "beforeReceiverRestart";
        firstOffsetAfterSenderRestart = offset;
        resolveSenderInterrupt();
        throw new Error("sender disconnected");
      }
      if (phase === "beforeReceiverRestart" && offset > firstOffsetAfterSenderRestart) {
        // Simulate receiver crash/restart after writing partial uncommitted tail bytes to disk.
        phase = "normal";
        offsetBeforeReceiverRestart = offset;
        const importId = url.pathname.split("/")[2]!;
        const partFile = studio.links.incomingSends.partPath(importId);
        await appendFile(partFile, Buffer.alloc(12_345, 0xaa));
        // Clear in-memory running hash as a fresh receiver process would on restart.
        (studio.links.incomingSends as unknown as { runningHashes: Map<string, unknown> }).runningHashes.clear();
        return Response.json({ error: { code: "restarting", message: "Restarting" } }, { status: 503 });
      }
      chunkOffsets.push(offset);
    }
    return origReceive(peer, url, req);
  });

  const [started] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [sourceFile] });
  const sendId = started!.id;

  // Wait until chunk 0 committed and chunk 1 triggered the simulated sender restart.
  await senderInterrupted;
  const job = (laptop.links.sends as unknown as { jobs: Map<string, { controller: AbortController; items: Array<{ importId: string; sent?: number }> }> }).jobs.get(sendId)!;
  const importId = job.items[0]!.importId;
  expect(job.items[0]!.sent).toBe(firstOffsetAfterSenderRestart);
  expect(firstOffsetAfterSenderRestart).toBeGreaterThan(0);

  // Simulate sender Scarlet restarting cleanly.
  job.controller.abort();
  (laptop.links.sends as unknown as { jobs: Map<string, unknown> }).jobs.clear();
  laptop.ctx.db.prepare("UPDATE linked_sends SET worker=NULL").run();

  // Partial file is still intact on the receiving computer.
  expect((await stat(studio.links.incomingSends.partPath(importId))).size).toBe(firstOffsetAfterSenderRestart);

  // Restarted sender engine recovers the send: progress stays at saved offset (never drops to 0).
  laptop.links.sends.recover();
  const afterRestart = (await call("GET"))[0];
  if (afterRestart) expect(afterRestart.sent).toBeGreaterThanOrEqual(firstOffsetAfterSenderRestart);

  // When receiver returns 503 mid-transfer, sender enters waiting while keeping its confirmed progress.
  await vi.waitFor(async () => {
    const [cur] = await call("GET");
    if (!cur) return;
    if (offsetBeforeReceiverRestart > 0) expect(cur.sent).toBeGreaterThanOrEqual(offsetBeforeReceiverRestart);
  }, { timeout: 10_000 });

  // Transfer completes cleanly across both restarts!
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });

  // Offset 0 was ONLY sent once — neither restart re-sent earlier committed chunks.
  expect(chunkOffsets.filter(o => o === 0)).toHaveLength(1);
  expect(new Set(chunkOffsets).size).toBe(chunkOffsets.length);
  expect(chunkOffsets).toEqual([...chunkOffsets].sort((a, b) => a - b));

  // Imported media matches original bytes and SHA-256 bit-for-bit, and staging is cleaned up.
  const { media } = await studio.client.media(project.id);
  expect(media).toHaveLength(1);
  expect(media[0]!.name).toBe("camera.png");
  expect(media[0]!.hash).toBe(expectedHash);
  expect(await readdir(stagedDir).catch(() => [])).toEqual([]);
  expect(studio.ctx.db.prepare("SELECT 1 FROM linked_incoming_sends").all()).toEqual([]);
}, 60_000);

it("cleans up staged partial uploads on cancel (even when receiver is offline), on peer unlink, and when stale or project trashed", async () => {
  const { studio, laptop, account } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "Cleanup" });
  const png = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
    Buffer.alloc(4 * 1024 * 1024, 0x42),
  ]);
  const file = join(laptop.root, "clip.png");
  await writeFile(file, png);
  const stagedFiles = () => readdir(join(studio.ctx.paths.root, "device-sends")).catch(() => []);

  // Let one chunk commit, then pause cleanly.
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let resolveCommitted!: () => void;
  const committed = new Promise<void>(r => { resolveCommitted = r; });
  let holdSecond = true;
  vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (holdSecond && url.pathname.endsWith("/chunk") && Number(url.searchParams.get("offset")) > 0) {
      resolveCommitted();
      await new Promise(r => setTimeout(r, 1500));
    }
    return origReceive(peer, url, req);
  });

  const [send] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [file] });
  await committed;
  await call("PUT", "/" + send!.id, { paused: true });
  holdSecond = false;
  expect((await stagedFiles()).length).toBe(1);

  // Take receiver offline, cancel on sender, then bring receiver back -> deferred discard cleans up the partial file.
  const studioNet = [...account.computers.values()].find(c => c.options.hostname.includes("studio"))!;
  studioNet.online = false;
  await laptop.links.refresh();
  await call("DELETE", "/" + send!.id);
  expect((laptop.ctx.db.prepare("SELECT 1 FROM linked_send_discards").all()).length).toBe(1);
  expect((await stagedFiles()).length).toBe(1);

  studioNet.online = true;
  (laptop.links as unknown as { unreachable: Map<string, number> }).unreachable.clear();
  await laptop.links.refresh();
  laptop.links.sends.recover();
  await vi.waitFor(async () => {
    expect(await stagedFiles()).toEqual([]);
    expect(studio.ctx.db.prepare("SELECT 1 FROM linked_incoming_sends").all()).toEqual([]);
    expect(laptop.ctx.db.prepare("SELECT 1 FROM linked_send_discards").all()).toEqual([]);
  }, { timeout: 10_000 });

  // Stale sweep removes staged transfers untouched past 7 days or belonging to a trashed project.
  const openOne = async (id: string, projectId: string) => {
    const res = await laptop.links.request(studio.links.id, `/send/${id}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, name: "stale.png", size: 1024, headHash: "0".repeat(64) }),
    });
    expect(res.ok).toBe(true);
  };
  const { project: trashed } = await studio.client.createProject({ name: "Trashed" });
  const idExpired = "11111111-1111-4111-8111-111111111111";
  const idTrashed = "22222222-2222-4222-8222-222222222222";
  await openOne(idExpired, project.id);
  await openOne(idTrashed, trashed.id);
  expect((await stagedFiles()).length).toBe(2);

  await studio.client.deleteProject(trashed.id);
  expect(await studio.links.incomingSends.sweepStale(Date.now())).toBe(1);
  expect(await stagedFiles()).toEqual([`${idExpired}.part`]);

  // Still kept at day 6, swept past day 7.
  expect(await studio.links.incomingSends.sweepStale(Date.now() + 6 * 86_400_000)).toBe(0);
  expect(await studio.links.incomingSends.sweepStale(Date.now() + 8 * 86_400_000)).toBe(1);
  expect(await stagedFiles()).toEqual([]);

  // Unlinking a computer drops its staged transfers immediately.
  const idUnlink = "33333333-3333-4333-8333-333333333333";
  await openOne(idUnlink, project.id);
  expect(await stagedFiles()).toEqual([`${idUnlink}.part`]);
  await studio.links.remove(laptop.links.id);
  await vi.waitFor(async () => expect(await stagedFiles()).toEqual([]), { timeout: 5_000 });
}, 60_000);

it("resets on tail mismatch, preserves completed staging if complete is interrupted, and falls back to legacy upload on 403", async () => {
  const { studio, laptop } = await paired();
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await fetch(laptop.baseUrl + "/api/devices/sends" + path, {
      method,
      headers: { authorization: "Bearer " + editorToken(laptop.ctx), "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return (await res.json() as { sends: FileSend[] }).sends;
  };
  const { project } = await studio.client.createProject({ name: "EdgeCases" });
  const pngHeader = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const makePng = (fill: number) => {
    const buf = Buffer.alloc(3 * 1024 * 1024, fill);
    pngHeader.copy(buf, 0);
    return { buf, hash: createHash("sha256").update(buf).digest("hex") };
  };
  const dataA = makePng(0x17), dataB = makePng(0x28), dataC = makePng(0x39);
  const fileA = join(laptop.root, "tail.png");
  const fileB = join(laptop.root, "complete.png");
  const fileC = join(laptop.root, "legacy.png");
  await Promise.all([writeFile(fileA, dataA.buf), writeFile(fileB, dataB.buf), writeFile(fileC, dataC.buf)]);

  // 1. Tail mismatch on destination: sender detects mismatch and cleanly resets to 0 instead of producing corrupt media.
  const origReceive = studio.links.incomingSends.receive.bind(studio.links.incomingSends);
  let corrupted = false;
  let sawReset = false;
  const receiveSpy = vi.spyOn(studio.links.incomingSends, "receive").mockImplementation(async (peer, url, req) => {
    if (url.pathname.endsWith("/open")) {
      const cloned = req.clone();
      const body = await cloned.json().catch(() => ({})) as { reset?: boolean };
      if (body.reset) sawReset = true;
    }
    if (!corrupted && url.pathname.endsWith("/chunk") && Number(url.searchParams.get("offset")) > 0) {
      corrupted = true;
      const importId = url.pathname.split("/")[2]!;
      const partFile = studio.links.incomingSends.partPath(importId);
      const fh = await open(partFile, "r+");
      try { await fh.write(Buffer.from([0xff]), 0, 1, 1024 * 1024 - 16); } finally { await fh.close(); }
      return Response.json({ error: { code: "transient", message: "Dropped" } }, { status: 503 });
    }
    return origReceive(peer, url, req);
  });

  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileA] });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect(sawReset).toBe(true);
  expect((await studio.client.media(project.id)).media.find(m => m.name === "tail.png")?.hash).toBe(dataA.hash);

  // 2. Receiver interrupted during `complete`: staged 100% file is preserved and retry finishes with 0 extra chunks.
  let chunksAfterCompleteFail = 0;
  let completeFailed = false;
  receiveSpy.mockImplementation(async (peer, url, req) => {
    if (completeFailed && url.pathname.endsWith("/chunk")) chunksAfterCompleteFail++;
    if (!completeFailed && url.pathname.endsWith("/complete")) {
      completeFailed = true;
      return Response.json({ error: { code: "restarting", message: "Restarting" } }, { status: 503 });
    }
    return origReceive(peer, url, req);
  });

  const [sendB] = await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileB] });
  const importIdB = (laptop.links.sends as unknown as { jobs: Map<string, { items: Array<{ importId: string }> }> }).jobs.get(sendB!.id)!.items[0]!.importId;
  await vi.waitFor(() => expect(completeFailed).toBe(true), { timeout: 10_000 });
  // Staged file stays at 100% on disk after the interrupted complete.
  expect((await stat(studio.links.incomingSends.partPath(importIdB))).size).toBe(dataB.buf.length);
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect(chunksAfterCompleteFail).toBe(0);
  expect((await studio.client.media(project.id)).media.find(m => m.name === "complete.png")?.hash).toBe(dataB.hash);

  // Re-opening an already-imported transfer returns `{ done: true }` immediately without re-sending.
  const idempotent = await laptop.links.request(studio.links.id, `/send/${importIdB}/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: project.id, name: "complete.png", size: dataB.buf.length, headHash: "0".repeat(64) }),
  });
  expect(await idempotent.json()).toMatchObject({ done: true, media: { name: "complete.png", hash: dataB.hash } });

  // 3. Older destination returning 403 on `/send/:id/open`: falls back transparently to legacy whole-file upload.
  receiveSpy.mockImplementation(async (_peer, url) => {
    if (url.pathname.endsWith("/open")) {
      return Response.json({ error: { code: "forbidden", message: "Do this on Mac Studio." } }, { status: 403 });
    }
    throw new Error("Unexpected /send call during legacy fallback");
  });
  await call("POST", "", { destination: studio.links.id, projectId: project.id, sources: [fileC] });
  await vi.waitFor(async () => expect(await call("GET")).toEqual([]), { timeout: 25_000 });
  expect((await studio.client.media(project.id)).media.find(m => m.name === "legacy.png")?.hash).toBe(dataC.hash);
}, 60_000);

it("returns linked devices immediately without waiting on slow hardware enclosure detection, then persists and broadcasts the detected kind", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-kind-probe-"));
  const { ctx } = createApp({ dataDir, log: () => {}, env: {} });
  clean.push(() => ctx.close());

  let finishProbe!: (kind: ComputerKind | undefined) => void;
  const detectKind = vi.fn(() => new Promise<ComputerKind | undefined>(resolve => { finishProbe = resolve; }));
  const updates: string[] = [];
  ctx.bus.on("ws", ev => { if (ev.type === "devices.updated") updates.push(ev.type); });

  const links = new DeviceLinks(ctx, 1, { name: "DESKTOP-WIN", net: null, detectKind });
  // Neither view() nor identity() waits for a slow OS probe (e.g., Windows PowerShell CIM).
  const initial = await links.view();
  expect(initial.state).toBe("unavailable");
  expect(initial.device.name).toBe("DESKTOP-WIN");
  expect(initial.device.kind).toBeUndefined();
  expect(detectKind).toHaveBeenCalledTimes(1);

  // Once the background probe finishes, it saves the kind and notifies open windows.
  finishProbe("desktop");
  await vi.waitFor(() => expect(updates).toEqual(["devices.updated"]));
  expect((await links.identity()).kind).toBe("desktop");
  expect(ctx.db.prepare("SELECT kind FROM device_link").get()).toEqual({ kind: "desktop" });

  // A later restart immediately knows the saved kind even before its fresh background probe completes.
  const secondProbe = vi.fn(() => new Promise<ComputerKind | undefined>(() => {}));
  const restarted = new DeviceLinks(ctx, 1, { name: "DESKTOP-WIN", net: null, detectKind: secondProbe });
  expect((await restarted.identity()).kind).toBe("desktop");
});

it("returns starting with remembered peers without hanging GET /api/devices when scarlet-net startup is slow", async () => {
  const account = new Account();
  account.approve = true;
  const studio = await machine("Mac Studio", account);
  const win = await machine("Windows PC", account);
  await Promise.all([studio.links.signIn(), win.links.signIn()]);
  await vi.waitFor(async () => expect((await win.links.view()).peers.some(p => p.online)).toBe(true));

  // Simulate a slow cold startup of scarlet-net on the next status check.
  const winNet = (win.links as unknown as { net: { status: () => Promise<NetStatus> } }).net;
  const realStatus = winNet.status.bind(winNet);
  let releaseNet!: () => void;
  const pendingStatus = new Promise<NetStatus>(resolve => {
    releaseNet = () => { void realStatus().then(resolve); };
  });
  winNet.status = () => pendingStatus;
  (win.links as unknown as { last: NetStatus }).last = { state: "NoState", peers: [] };
  (win.links as unknown as { startedAt: number }).startedAt = Date.now();

  const updates: string[] = [];
  win.ctx.bus.on("ws", ev => { if (ev.type === "devices.updated") updates.push(ev.type); });

  // Bounded view (as used by GET /api/devices) returns right away with the remembered peer marked reconnecting.
  const slowView = await win.links.view({ maxWaitMs: 30 });
  expect(slowView.state).toBe("starting");
  expect(slowView.peers).toMatchObject([{ name: "Mac Studio", online: false, status: "reconnecting" }]);

  // Once scarlet-net finishes starting, devices.updated fires and the peer is online.
  winNet.status = realStatus;
  releaseNet();
  await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
  const ready = await win.links.view({ maxWaitMs: 300 });
  expect(ready.state).toBe("on");
  expect(ready.peers).toMatchObject([{ name: "Mac Studio", online: true, status: "online" }]);
});

it("asks before an external transfer, scopes folder access to the destination, and honors revocation", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Interview" });
  const { project: other } = await studio.client.createProject({ name: "Other" });
  publishDesktopSession(laptop.ctx, laptop.links.localPort);
  const { token } = JSON.parse(await readFile(join(laptop.root, "desktop-session.json"), "utf8")) as { token: string };
  const folder = await realpath(laptop.root);
  const file = join(folder, "Notes.txt");
  await writeFile(file, "Fixture notes");
  const request = (path: string, body?: unknown, auth = token, method = body ? "POST" : "GET") =>
    fetch(laptop.baseUrl + "/api" + path, { method, headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const editor = editorToken(laptop.ctx);
  const access = "/media-import-access";
  const state = async () => await (await request(access, undefined, editor)).json() as { pending: { id: string }[]; grants: { id: string }[] };
  const prompt = () => vi.waitFor(async () => {
    const [item] = (await state()).pending;
    expect(item).toBeDefined();
    return item!;
  }, { timeout: 3000, interval: 20 });
  const answer = (id: string, decision: string) => request(access + "/requests/" + id, { decision }, editor);
  const send = (path: string, id = project.id) => request(`/devices/to/${studio.links.id}/api/projects/${id}/attachments`, { path, name: "Alias.txt" });
  const remote = "/devices/to/" + studio.links.id + "/api";
  expect((await request(remote + "/storage/media")).status).toBe(403);
  expect((await request(remote + "/storage/folder-videos/example/frame")).status).toBe(403);
  expect((await request(remote + "/storage/media", undefined, editor)).status).toBe(200);
  expect((await request(remote + "/projects/" + project.id + "/media/import", { folderVideoId: "example" })).status).toBe(403);
  const first = send(file);
  const pending = await prompt();
  expect(pending).toMatchObject({ folder, files: ["Notes.txt"], projectName: "Interview", destination: "Mac Studio" });
  expect((await request(access + "/requests/" + pending.id, { decision: "once" })).status).toBe(403);
  await answer(pending.id, "once");
  expect((await first).status).toBe(201);
  expect((await state()).grants).toEqual([]);

  const batch = request("/devices/sends", { destination: studio.links.id, projectId: project.id,
    sources: [join(folder, "One.mp4"), join(folder, "Two.mp4")] });
  const group = await prompt();
  expect(group).toMatchObject({ files: ["One.mp4", "Two.mp4"] });
  await answer(group.id, "deny");
  expect((await batch).status).toBe(403);
  expect(laptop.links.sends.list()).toEqual([]);

  const grant = send(file);
  await answer((await prompt()).id, "folder");
  expect((await grant).status).toBe(201);
  const [saved] = (await state()).grants;
  expect(saved).toMatchObject({ folder, destination: "Mac Studio", projectId: project.id });
  expect((await send(file)).status).toBe(201);
  for (const separate of [() => send(file, other.id), () => send(join(folder, "sub", "file.txt"))]) {
    const result = separate();
    await answer((await prompt()).id, "deny");
    expect((await result).status).toBe(403);
  }
  await request(access + "/grants/" + saved!.id, undefined, editor, "DELETE");
  const revoked = send(file);
  await answer((await prompt()).id, "deny");
  expect((await revoked).status).toBe(403);
  const media = request(`/devices/to/${studio.links.id}/api/projects/${project.id}/media/import`, { path: join(folder, "Clip.mp4") }, laptop.token);
  await answer((await prompt()).id, "deny");
  expect((await media).status).toBe(403);
}, 30000);

it("rechecks an approved file on queued reads, before completion and after unpairing", async () => {
  const { studio, laptop } = await paired();
  const { project } = await studio.client.createProject({ name: "Review" });
  const file = join(await realpath(laptop.root), "Still.png");
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await writeFile(file, picture);
  const editor = editorToken(laptop.ctx);
  const send = () => fetch(laptop.baseUrl + "/api/devices/sends", {
    method: "POST", headers: { authorization: "Bearer " + laptop.token, "content-type": "application/json" },
    body: JSON.stringify({ destination: studio.links.id, projectId: project.id, sources: [file] }), signal: AbortSignal.timeout(10000),
  });
  const decide = async () => {
    const pending = send();
    const route = laptop.baseUrl + "/api/media-import-access";
    const headers = { authorization: "Bearer " + editor, "content-type": "application/json" };
    const id = await vi.waitFor(async () => {
      const data = await (await fetch(route, { headers })).json() as { pending: {id: string}[] };
      expect(data.pending).toHaveLength(1);
      return data.pending[0]!.id;
    }, { timeout: 3000, interval: 20 });
    const result = await fetch(route + "/requests/" + id, { headers, method: "POST", body: JSON.stringify({ decision: "folder" }) });
    expect(result.status).toBe(200);
    expect((await pending).status).toBe(202);
  };
  const { sends } = laptop.links;
  const request = laptop.links.request.bind(laptop.links);
  let action: "replace" | "revoke" | "allow" = "replace";
  let completed = 0;
  vi.spyOn(laptop.links, "request").mockImplementation(async (id, path, ...args) => {
    const reply = await request(id, path, ...args);
    if (path.endsWith("/open") && action === "replace") {
      await rename(file, file + ".old");
      await writeFile(file, picture);
    }
    if (path.includes("/chunk?") && action === "revoke") {
      laptop.ctx.db.prepare("DELETE FROM transfer_grants").run();
    }
    if (path.endsWith("/complete")) completed++;
    return reply;
  });
  await decide();
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/approved file changed/i), { timeout: 5000 });
  sends.cancel(sends.list()[0]!.id);
  action = "revoke";
  expect((await send()).status).toBe(202);
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/revoked/i), { timeout: 5000 });
  sends.cancel(sends.list()[0]!.id);
  expect(completed).toBe(0);
  expect((await studio.client.media(project.id)).media).toEqual([]);
  action = "allow";
  await decide();
  await vi.waitFor(() => expect(sends.list()).toEqual([]), { timeout: 10000 });
  expect((await studio.client.media(project.id)).media.map(m => m.name)).toEqual(["Still.png"]);
  expect(completed).toBe(1);
  // Jobs from before the permission change carry no record of who chose the file.
  const legacy = { id: crypto.randomUUID(), projectId: project.id, destination: studio.links.id, paused: false,
    items: [{ source: file, importId: crypto.randomUUID(), size: picture.length }] };
  laptop.ctx.db.prepare("INSERT INTO linked_sends(id,job) VALUES(?,?)").run(legacy.id, JSON.stringify(legacy));
  sends.recover();
  await vi.waitFor(() => expect(sends.list()[0]?.error).toMatch(/choose this file again/i));
  expect(sends.itemSource(legacy.id, 0)).toBeUndefined();
  sends.cancel(legacy.id);
  await laptop.links.remove(studio.links.id, true);
  expect(laptop.ctx.db.prepare("SELECT 1 FROM transfer_grants").all()).toEqual([]);
}, 30000);

it("queues a linked folder copy before checking a large private duplicate and sends only the verified bytes", async () => {
  const { laptop, studio } = await paired();
  const { ffmpeg } = await import("../render/ffmpeg.js");
  const folders = await import("../services/videoFolders.js");
  const { project } = await laptop.client.createProject({ name: "Recut" });
  const folder = defaultVideoFolder(studio.ctx);
  await mkdir(folder, { recursive: true });
  const source = join(folder, "Take.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=160x90:d=1", "-c:v", "libx264", "-y", source]);
  const bytes = await readFile(source);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const info = await stat(source);
  folders.writeFolderVideoMeta(studio.ctx, await realpath(source), info.size, info.mtimeMs, { hash, ctimeMs: info.ctimeMs, duration: 1 });
  const listing = await laptop.remote(studio.links).libraryMedia();
  const video = { source: "folder", id: listing.folderVideos![0]!.id, importId: crypto.randomUUID() };
  const copy = join(studio.root, "duplicate.mp4");
  await writeFile(copy, bytes);
  const gate = Promise.withResolvers<void>();
  const resolve = folders.resolveFolderVideo;
  const verification = vi.spyOn(folders, "resolveFolderVideo").mockImplementation(async (...args) => {
    const original = await resolve(...args);
    await gate.promise;
    return original && { ...original, path: copy, ownedByProject: true };
  });
  const reply = deviceRequest(laptop, "/receive", "POST", { source: studio.links.id, projectId: project.id, videos: [video] });
  try {
    await vi.waitFor(() => expect(verification).toHaveBeenCalled(), { timeout: 3000 });
    await vi.waitFor(() => expect(studio.links.sends.list()).toHaveLength(1), { timeout: 1500 });
    expect((await reply).status).toBe(202);
    expect(laptop.ctx.repos.projects.importedMedia(project.id, video.importId)).toBeFalsy();
  } finally { gate.resolve(); await reply; }
  await vi.waitFor(() => expect(laptop.ctx.repos.projects.importedMedia(project.id, video.importId)?.hash).toBe(hash), { timeout: 10_000 });
});
