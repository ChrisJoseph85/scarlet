import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { LIVE_DICTATION_PATH, WsClientMessage, type ResourcePressure, type WsEvent } from "@scarlet/shared";
import { bearerToken, isEditorSession, resolveToken } from "./auth.js";
import type { Ctx } from "./context.js";
import { PEER_HEADER, peerMediaValue } from "./devices/origin.js";
import { throttledLog } from "./logText.js";
import { keepGraphicsReady } from "./services/graphicArchive.js";
import { localDictationSocket } from "./transcribe/liveDictation.js";

interface Client {
  ws: WebSocket;
  projects: Set<string>;
  alive: boolean;
  peer: boolean;
  editor: boolean;
}

// Events owned exclusively by the local desktop session (not forwarded to linked peer sockets).
// `host.updated` is intentionally allowed for peers: linked computers already read `GET /api/hosts`
// to pick models on remote projects and need live updates when the remote host finishes starting up
// or changes model availability.
const LOCAL_ONLY_WS_EVENTS = new Set<WsEvent["type"]>([
  "devices.updated",
  "host.quota_refresh",
  "render.settings.updated",
  "watched_folders.updated",
]);

/**
 * Attach the realtime channel at `/ws?token=`. An embedding server that shares
 * this listener can pass an owner for other upgrade paths.
 */
export function attachWebSocket(server: Server, ctx: Ctx, otherUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<Client>();
  const dictation = localDictationSocket(ctx);

  // A flood of refused connections is one line a minute, with a count.
  const refused = throttledLog(line => ctx.log(line));

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === LIVE_DICTATION_PATH) return dictation.upgrade(req, socket, head, url);
    if (url.pathname !== "/ws") {
      if (otherUpgrade) otherUpgrade(req, socket, head);
      else socket.destroy();
      return;
    }
    const token = url.searchParams.get("token") ?? bearerToken(req.headers.authorization);
    if (!token || !resolveToken(ctx, token)) {
      refused("token", "[ws] refused a connection: missing or invalid token");
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const peer = req.headers[PEER_HEADER] === "1";
    const editor = !peer && isEditorSession(ctx, token);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = { ws, projects: new Set(), alive: true, peer, editor };
      const sendResources = (projectId: string, resources: ResourcePressure) => {
        ws.send(JSON.stringify({ type: "project.resources", projectId, resources } satisfies WsEvent));
      };
      const onResources = (resources: ResourcePressure) => {
        if (ws.readyState === ws.OPEN) for (const id of client.projects) sendResources(id, resources);
      };
      clients.add(client);
      ctx.log(`[ws] a client connected (${clients.size} open)`);
      ws.on("message", (data) => {
        // A read that throws here would otherwise stop the engine: an uncaught exception ends the process.
        try {
          let msg: unknown;
          try {
            msg = JSON.parse(data.toString());
          } catch {
            refused("unreadable", "[ws] ignored a client message that isn’t JSON");
            return;
          }
          const parsed = WsClientMessage.safeParse(msg);
          // A window and engine from different builds can disagree on a message: subscribing would silently stop.
          if (!parsed.success) {
            const type = (msg as { type?: unknown } | null)?.type;
            refused(`unknown:${typeof type === "string" ? type.slice(0, 40) : "?"}`,
              `[ws] ignored a client message the engine doesn’t understand: type=${typeof type === "string" && /^[a-z.]{1,40}$/i.test(type) ? type : "unknown"}`);
            return;
          }
          const m = parsed.data;
          if (m.type === "subscribe") {
            const found = !!ctx.repos.projects.header(m.projectId);
            ctx.log(`[ws] a client ${found ? "follows" : "asked to follow an unknown project,"} ${m.projectId}`);
            if (found) {
              keepGraphicsReady(ctx, m.projectId);
              const resources = ctx.renders.resourceSnapshot();
              if (!client.projects.size) ctx.bus.on("resources.changed", onResources);
              client.projects.add(m.projectId);
              ws.send(JSON.stringify({ type: "media.speakerProgress", projectId: m.projectId, active: ctx.speakers.progressFor(m.projectId) } satisfies WsEvent));
              sendResources(m.projectId, resources);
            } else ws.send(JSON.stringify({ type: "error", message: `no project ${m.projectId}` }));
            ws.send(JSON.stringify({ type: "project.subscribed", projectId: m.projectId, found } satisfies WsEvent));
          } else if (m.type === "unsubscribe") {
            client.projects.delete(m.projectId);
            if (!client.projects.size) ctx.bus.off("resources.changed", onResources);
          } else if (m.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
        } catch (error) {
          ctx.log(`[ws] couldn’t handle a client’s message: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      ws.on("pong", () => (client.alive = true));
      ws.on("close", (code) => {
        ctx.bus.off("resources.changed", onResources);
        if (clients.delete(client)) ctx.log(`[ws] a client disconnected with code ${code} (${clients.size} open)`);
      });
      ws.on("error", (error) => {
        ctx.bus.off("resources.changed", onResources);
        if (clients.delete(client)) ctx.log(`[ws] a client’s connection failed: ${error.message} (${clients.size} open)`);
      });
    });
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Nothing catches a throw from this listener, so one would stop the engine. `GET //` is an address URL can't read.
    try {
      upgrade(req, socket, head);
    } catch (error) {
      refused("dropped", `[ws] dropped a connection: ${(error as Error).message}`);
      socket.destroy();
    }
  });

  const onEvent = (event: WsEvent) => {
    const editorOnly = event.type === "media_import_access.updated" || event.type.startsWith("youtube.") || (event.type === "activity.added" && event.entry.type === "youtube.published");
    const payload = JSON.stringify(event);
    let remote: string | undefined;
    for (const client of clients) {
      if (client.ws.readyState !== client.ws.OPEN || (editorOnly && !client.editor)) continue;
      if (client.peer) {
        if (LOCAL_ONLY_WS_EVENTS.has(event.type)) continue;
        if ((event.type === "notification" || event.type === "activity.added") && (!event.projectId || !client.projects.has(event.projectId))) continue;
      }
      const message = client.peer && (event.type === "media.updated" || event.type === "project.updated")
        ? (remote ??= JSON.stringify(event, peerMediaValue)) : payload;
      if (event.type !== "notification" && "projectId" in event && event.projectId !== null) {
        if (client.projects.has(event.projectId)) client.ws.send(message);
      } else {
        client.ws.send(message);
      }
    }
  };
  ctx.bus.on("ws", onEvent);

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate();
        if (clients.delete(client)) ctx.log(`[ws] a client stopped answering and was dropped (${clients.size} open)`);
        continue;
      }
      for (const project of client.projects) keepGraphicsReady(ctx, project);
      client.alive = false;
      client.ws.ping();
    }
  }, 30_000);
  heartbeat.unref();

  wss.on("close", () => {
    dictation.close();
    clearInterval(heartbeat);
    ctx.bus.off("ws", onEvent);
  });
  return wss;
}
