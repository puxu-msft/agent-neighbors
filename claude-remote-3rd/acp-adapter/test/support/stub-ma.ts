// A minimal in-process Managed-Agents backend stub for driver unit tests. Kept dependency-free (no
// import of managed-agents-api) so acp-adapter stays self-contained and tsc-clean; the real 3-deep
// integration against the actual backend lives in test/ma-e2e.test.ts (Gate B — free fake-claude
// full-stack stage + RC_E2E_BILL=1 real-claude tail).

type Emit = (event: Record<string, unknown> & { type: string }) => void;
/** Called for each inbound event the driver POSTs; use `emit` to push SSE events back. */
export type OnInbound = (ev: any, emit: Emit, sid: string) => void;

export interface StubMa {
  base: string;
  stop(): void;
}

export function makeStubMa(onInbound: OnInbound): StubMa {
  const controllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();
  let n = 0;
  const nextId = (p: string) => `${p}_${++n}`;

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const m = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/events(\/stream)?$/);
      if (req.method === "POST" && url.pathname === "/v1/agents")
        return Response.json({ id: nextId("agent") });
      if (req.method === "POST" && url.pathname === "/v1/environments")
        return Response.json({ id: nextId("env") });
      if (req.method === "POST" && url.pathname === "/v1/sessions")
        return Response.json({ id: nextId("session"), status: "idle" });

      if (req.method === "GET" && m && m[2]) {
        const sid = m[1]!;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.set(sid, controller);
            controller.enqueue(enc.encode(": ready\n\n")); // heartbeat: makes the GET resolve once subscribed
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }

      if (req.method === "POST" && m && !m[2]) {
        const sid = m[1]!;
        const body = (await req.json()) as { events?: any[] };
        const ctrl = controllers.get(sid);
        const emit: Emit = (event) =>
          ctrl?.enqueue(enc.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        for (const ev of body.events ?? []) onInbound(ev, emit, sid);
        return Response.json({ data: body.events ?? [] });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return { base: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}
