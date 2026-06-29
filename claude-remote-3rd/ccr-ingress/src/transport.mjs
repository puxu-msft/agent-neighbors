// src/transport.mjs — 传输层:把 protocol + capabilities 接到 Bun.serve TLS HTTP/SSE 上。
//
// 协议事实(逆自 2.1.181,findings/02):CCR 数据面是 **HTTP REST + SSE**(路径含 /ws/ 是误导)。
//   下行 SSE  `GET …/<id>/worker/events/stream`(注入口,长连)
//   上行状态  `PUT …/<id>/worker` / 读 `GET …/<id>/worker` / 注册 `POST …/worker/register`→{worker_epoch}
//   上行事件  `POST …/worker/{events,internal-events,events/delivery}`(worker 的 stream-json 输出 + control_request)
//
// **两段式路由(plan C1,行为等价关键)**:原 server.mjs 的 fetch 有不成文顺序——
//   早段(不读 body):/__inject、GET …/worker/events/stream(SSE 无 body 长连,不能先 await text)
//   读 body:const rawText = await req.text()
//   晚段(读 body 后):能力 onWorkerPost → 骨架路由(fake-inference / register / worker / catch-all)
// 顺序打乱会破坏 SSE 长连或 worker 注册,故此处显式保两段。
//
// 鉴权一律放行(no-op):真实部署里鉴权在 ingress 侧裁决,而 ingress = 我们。

import { readFileSync } from "node:fs";
import { createPush } from "./protocol.mjs";

// 起一个 ingress。
//   opts = { port, useTls, certDir, capabilities, appendWire, onSseOpen?, onWorkerEvent? }
//     capabilities = { cfg, onConnect[], onWorkerPost[], fakeInference }(见 capabilities/index.mjs)
//     onSseOpen()           —— SSE-open 时回调(driver 的 waitReady 信号;被动 ingress 不传)。
//     onWorkerEvent(parsed) —— 每个 worker POST(读 body 后)的解析体回调(driver 的 awaitResult 信号;被动 ingress 不传)。
// 返回 { server, sseClients, push, state, stop() }。
export function startIngress({ port, host = "127.0.0.1", useTls = false, certDir, capabilities, appendWire, onSseOpen, onWorkerEvent }) {
  const sseClients = new Set(); // 打开着的 events/stream 控制器(下推目标)
  const push = createPush({ sseClients, appendWire }); // C3:单一闭包,私有 eventSeq,全能力共享
  const state = {}; // C2:per-ingress 进程级可变状态容器(如 stopHook 计数)
  const { cfg, onConnect = [], onWorkerPost = [], fakeInference = false } = capabilities;

  const tls = useTls
    ? { cert: readFileSync(certDir + "cert.pem"), key: readFileSync(certDir + "key.pem") }
    : undefined;

  const server = Bun.serve({
    port,
    hostname: host, // default 127.0.0.1: the approved host resolves to loopback via /etc/hosts, so
                    // loopback binding suffices. Set host explicitly (CCR_BIND) only to accept a
                    // worker on another machine — the unauthenticated /__inject channel must not be
                    // network-exposed by default (Role-4 perimeter = bind + limits, not auth).
    idleTimeout: 0,      // 别让 Bun 掐断长连 SSE
    ...(tls ? { tls } : {}),

    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const headers = Object.fromEntries(req.headers.entries());

      // ── 早段(不读 body)──────────────────────────────────────────────

      // 控制面:把一条 stream-json 消息(body)包成 client_event 下推(L2/L3 注入)
      if (path === "/__inject") {
        const bodyText = await req.text().catch(() => "");
        let payload;
        try {
          payload = JSON.parse(bodyText);
        } catch {
          return Response.json({ error: "body must be JSON payload" }, { status: 400 });
        }
        const n = push(payload);
        return Response.json({ pushed_to: n });
      }

      // 下行 SSE:events/stream —— 保持打开,注册控制器供下推
      if (req.method === "GET" && path.endsWith("/worker/events/stream")) {
        appendWire({ dir: "sse-open", path, query: url.search, headers });
        let ref;
        const stream = new ReadableStream({
          start(controller) {
            ref = controller;
            sseClients.add(controller);
            controller.enqueue(new TextEncoder().encode(": connected\n\n")); // SSE 注释,保活
            // 能力 onConnect(源码顺序:register → stop):SSE-open 即下推(如注册 host-side hook)。
            for (const cap of onConnect) cap.onConnect?.({ push, appendWire, cfg, state });
            if (onSseOpen) onSseOpen(); // driver 的 waitReady 信号
          },
          cancel() {
            sseClients.delete(ref);
            appendWire({ dir: "sse-close", path });
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
        });
      }

      // ── 读 body ──────────────────────────────────────────────────────
      const rawText = await req.text().catch(() => "");
      appendWire({ dir: "http-in", method: req.method, path, query: url.search, headers, body: rawText });
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {}

      // driver 观测钩子(只读,不改字节;被动 ingress 不传 → 零影响)。
      if (onWorkerEvent && parsed) {
        try {
          onWorkerEvent(parsed, { path });
        } catch {}
      }

      // ── 晚段:能力 onWorkerPost(源码顺序:mcp → stop → register → tool-mitm)──
      for (const cap of onWorkerPost) cap.onWorkerPost?.(parsed, { push, appendWire, cfg, state, rawText });

      // ── 骨架路由(必经端点,位于能力之后)────────────────────────────
      // 廉价推理桩:仅 fakeInference 时启用——worker 的 ANTHROPIC_BASE_URL 指向我们时 /v1/messages 快速报错。
      if (fakeInference && path.endsWith("/v1/messages")) {
        return Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "ccr-poc: inference stubbed" } },
          { status: 400 },
        );
      }
      // 注册握手
      if (path.endsWith("/worker/register")) {
        return Response.json({ worker_epoch: 1 });
      }
      // worker 状态:GET 取 / PUT 报。先回最小可用对象
      if (path.endsWith("/worker")) {
        return Response.json({ worker_status: "idle", worker_epoch: 1, external_metadata: {} });
      }
      // 其它一律 stub:空 JSON
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  });

  return {
    server,
    sseClients,
    push,
    state,
    stop: () => server.stop(true),
  };
}
