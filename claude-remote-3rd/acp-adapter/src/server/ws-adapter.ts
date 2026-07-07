import type { WebSocketLike } from "@agentclientprotocol/sdk/experimental/ws-client";

/**
 * Bun `ServerWebSocket` → SDK `WebSocketLike` shim (plan §11 M1/L1). The SDK drives
 * a socket via `onWebSocket`, which probes `socket.on` FIRST then `addEventListener`
 * (ws-utils.js) — so this shim exposes ONLY `addEventListener`/`removeEventListener`
 * (never `on`) and delivers events in the `{ data }` shape the SDK's addEventListener
 * branch expects. Bun's WS handlers (`message`/`close`/`error`) are SERVER-level
 * callbacks keyed by the socket, not per-socket listeners, so the listener table
 * lives here and `listen.ts` demuxes each server-level callback to the right adapter
 * (stored on `ws.data`) via {@link WsAdapter.emit}. The socket does not exist at
 * upgrade time (Bun delivers it to `websocket.open`), so the adapter is built there.
 */

/** The minimal Bun `ServerWebSocket` surface the shim uses. */
export interface BunWsLike {
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
}

export interface WsAdapter {
  /** The `WebSocketLike` handed to `AcpServer.prepareWebSocketUpgrade().accept()`. */
  readonly socket: WebSocketLike;
  /** Deliver a Bun server-level event to this socket's registered listeners. */
  emit(type: "message" | "close" | "error", event: unknown): void;
}

export function createWsAdapter(ws: BunWsLike): WsAdapter {
  const listeners = new Map<string, Set<(event: unknown) => void>>();

  const socket: WebSocketLike = {
    send: (data: string) => {
      ws.send(data);
    },
    close: (code?: number, reason?: string) => {
      ws.close(code, reason);
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    socket,
    emit: (type, event) => {
      // Copy before iterating: a listener may remove itself (SDK cleanup) mid-dispatch.
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
  };
}
