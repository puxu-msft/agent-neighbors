import type { ServerWebSocket } from "bun";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import type { Config } from "../config.ts";
import { authorize, authHeadersOf } from "./auth.ts";
import { createWsAdapter, type WsAdapter } from "./ws-adapter.ts";
import { primeSseHeaders, SSE_IDLE_TIMEOUT_SECONDS } from "./sse-prime.ts";

/**
 * The ONE Bun-runtime-bound file (with ws-adapter.ts): binds `Bun.serve`, checks
 * auth at the entry BEFORE the SDK, and routes each request to the SDK `AcpServer` —
 * a WebSocket upgrade (accepted in `websocket.open`, the only point Bun delivers the
 * socket — plan §11 M1) or a streamable-HTTP `handleRequest` (Fetch-standard). This
 * is a subprocess-only I/O shell (coverage-excluded); its logic is the SDK's + the
 * unit-tested auth/ws-adapter, and it is validated end-to-end by the WS integration
 * test through a real `Bun.serve`.
 */

/** Per-WS-connection data carried from the `fetch` upgrade to `websocket.open`. */
interface WsData {
  prepared: ReturnType<AcpServer["prepareWebSocketUpgrade"]>;
  adapter?: WsAdapter;
}

export interface ServerHandle {
  readonly port: number;
  readonly hostname: string;
  stop(): Promise<void>;
}

export function serve(cfg: Config, acpServer: AcpServer): ServerHandle {
  const server = Bun.serve<WsData>({
    hostname: cfg.host,
    port: cfg.port ?? 0,
    // Streamable HTTP holds a long-lived SSE GET open for server→client push. Bun's
    // DEFAULT idleTimeout (10s) is shorter than the SDK's keep-alive interval, so it
    // reaps a quiet-but-live stream before the keep-alive can reset the timer — see
    // sse-prime.ts fact (2). Ship a value ABOVE the keep-alive; the invariant is guarded
    // by test/server-sse-prime.test.ts, the reap behaviour is documented from probes there.
    idleTimeout: SSE_IDLE_TIMEOUT_SECONDS,
    async fetch(req, srv: Bun.Server<WsData>): Promise<Response | undefined> {
      // Auth at the entry — before any SDK handling / upgrade (design §6).
      const decision = authorize(authHeadersOf(req), cfg);
      if (!decision.ok) {
        return new Response(decision.reason, { status: decision.status });
      }
      if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        const prepared = acpServer.prepareWebSocketUpgrade();
        const upgraded = srv.upgrade(req, {
          data: { prepared },
          headers: { "Acp-Connection-Id": prepared.connectionId },
        });
        if (!upgraded) {
          prepared.reject();
          return new Response("websocket upgrade failed", { status: 400 });
        }
        return undefined; // Bun sends the 101; the socket arrives in websocket.open.
      }
      // Streamable HTTP (POST client messages + SSE GET streams) — Fetch-standard.
      // primeSseHeaders forces Bun to flush the SSE headers at once (see sse-prime.ts).
      return primeSseHeaders(await acpServer.handleRequest(req));
    },
    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        const adapter = createWsAdapter(ws);
        ws.data.adapter = adapter;
        // Now that the socket exists, hand it to the SDK connection prepared at upgrade.
        ws.data.prepared.accept(adapter.socket);
      },
      message(ws: ServerWebSocket<WsData>, message: string | Buffer) {
        const data = typeof message === "string" ? message : message.toString("utf8");
        ws.data.adapter?.emit("message", { data });
      },
      close(ws: ServerWebSocket<WsData>, code: number, reason: string) {
        ws.data.adapter?.emit("close", { code, reason });
      },
    },
  });

  return {
    port: server.port ?? cfg.port ?? 0,
    hostname: server.hostname ?? cfg.host,
    stop: () => server.stop(true),
  };
}
