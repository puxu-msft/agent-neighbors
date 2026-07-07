import { describe, expect, it } from "bun:test";
import { createWsAdapter } from "../src/server/ws-adapter.ts";

// The Bun ServerWebSocket → WebSocketLike shim. The SDK's onWebSocket probes
// `socket.on` FIRST (ws-utils.js), so the shim must expose ONLY addEventListener —
// these tests pin that surface + the server-level→per-socket demux.

function fakeBunWs() {
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  return {
    ws: {
      send: (s: string) => sent.push(s),
      close: (code?: number, reason?: string) => closed.push({ code, reason }),
    },
    sent,
    closed,
  };
}

describe("createWsAdapter", () => {
  it("exposes addEventListener/removeEventListener but NOT `on` (SDK probe order)", () => {
    const { ws } = fakeBunWs();
    const { socket } = createWsAdapter(ws);
    expect(typeof socket.addEventListener).toBe("function");
    expect(typeof socket.removeEventListener).toBe("function");
    // `on` MUST be absent or the SDK takes the EventEmitter (data, isBinary) branch.
    expect((socket as { on?: unknown }).on).toBeUndefined();
  });

  it("forwards send/close to the underlying Bun socket", () => {
    const { ws, sent, closed } = fakeBunWs();
    const { socket } = createWsAdapter(ws);
    socket.send!("hello");
    socket.close!(1000, "bye");
    expect(sent).toEqual(["hello"]);
    expect(closed).toEqual([{ code: 1000, reason: "bye" }]);
  });

  it("demuxes a server-level message to the registered listener as { data }", () => {
    const { ws } = fakeBunWs();
    const adapter = createWsAdapter(ws);
    const got: unknown[] = [];
    adapter.socket.addEventListener!("message", (e) => got.push(e));
    adapter.emit("message", { data: "frame-1" });
    expect(got).toEqual([{ data: "frame-1" }]);
  });

  it("stops delivering after removeEventListener", () => {
    const { ws } = fakeBunWs();
    const adapter = createWsAdapter(ws);
    const got: unknown[] = [];
    const listener = (e: unknown) => got.push(e);
    adapter.socket.addEventListener!("close", listener);
    adapter.socket.removeEventListener!("close", listener);
    adapter.emit("close", { code: 1006 });
    expect(got).toEqual([]);
  });

  it("tolerates a listener that removes itself mid-dispatch (copy-before-iterate)", () => {
    const { ws } = fakeBunWs();
    const adapter = createWsAdapter(ws);
    let calls = 0;
    const self = () => {
      calls++;
      adapter.socket.removeEventListener!("message", self);
    };
    adapter.socket.addEventListener!("message", self);
    adapter.emit("message", { data: "x" });
    adapter.emit("message", { data: "y" }); // self already removed → no second call
    expect(calls).toBe(1);
  });

  it("emit with no listeners is a no-op", () => {
    const { ws } = fakeBunWs();
    const adapter = createWsAdapter(ws);
    expect(() => adapter.emit("error", new Error("x"))).not.toThrow();
  });
});
