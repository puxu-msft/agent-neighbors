#!/usr/bin/env bun
// exp/ccr — 第三方 CCR ingress 自举实验:假 ingress 服务器
//
// 角色:扮演 Anthropic 的 CCR(Claude Code Remote)ingress,让一个本地真 `claude`
// 以 remote/bridge 模式连上来,从而逐档验证 connect → ingest → inject(peer/channel)。
//
// 协议事实(逆自 2.1.181 二进制,见 ../findings 与 README):
//   - localhost ingress → child 连 `ws://<host>/v2/session_ingress/ws/<sessionId>`(明文 ws,无 TLS)
//   - 注册(orchestrator 路径)`POST /worker/register` (Bearer<token>) → {worker_epoch:<number>}
//   - work secret = base64url JSON {version:1, session_ingress_token, api_base_url}
//
// 方法:**纯黑盒**——所有未知端点/帧一律 stub + 逐字节落盘,看 child 敲什么、卡哪、再补最小响应。
// 鉴权一律放行(no-op):真实部署里鉴权在 ingress 侧裁决,而 ingress = 我们。
//
// 注入(L3):往持有的 child WS 推一帧。控制面 `POST /__inject`(body 原样转发)或文件 inject/*.json。

const PORT = Number(process.env.CCR_PORT ?? 8787);
const FINDINGS = new URL("./findings/", import.meta.url).pathname;
const WIRE_LOG = FINDINGS + "wire-log.jsonl";

let childSocket = null; // 最近连上的 child WS(L3 注入目标)
let frameSeq = 0;

function ts() {
  // 仅用于人读日志;实验脚本不依赖确定性
  return new Date().toISOString();
}

// Node fs append:每帧追加,不互相覆盖
import { appendFileSync, mkdirSync } from "node:fs";
mkdirSync(FINDINGS, { recursive: true });
function appendWire(obj) {
  const line = JSON.stringify({ t: ts(), ...obj });
  console.error("[ccr] " + line);
  try {
    appendFileSync(WIRE_LOG, line + "\n");
  } catch {}
}

// TLS:CCR_TLS=1 时以 WSS/HTTPS 起(--sdk-url 主机白名单要求 wss://<approved-host>)。
// 证书 SAN = approved host(见 certs/),配合 /etc/hosts 把该 host 指向 127.0.0.1
// + child 侧 NODE_EXTRA_CA_CERTS 信任本自签证书。
import { readFileSync } from "node:fs";
const USE_TLS = process.env.CCR_TLS === "1";
const CERT_DIR = new URL("./certs/", import.meta.url).pathname;
const tls = USE_TLS
  ? { cert: readFileSync(CERT_DIR + "cert.pem"), key: readFileSync(CERT_DIR + "key.pem") }
  : undefined;

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0", // approved host 经 /etc/hosts → 127.0.0.1;放宽绑定以容纳该名连入
  ...(tls ? { tls } : {}),

  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = url.pathname;

    // WebSocket 升级:child 的 session_ingress 通道
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const ok = srv.upgrade(req, { data: { path, query: url.search } });
      if (ok) return; // 升级成功,后续走 websocket handlers
      return new Response("upgrade failed", { status: 400 });
    }

    const bodyText = await req.text().catch(() => "");
    const headers = Object.fromEntries(req.headers.entries());
    appendWire({ dir: "http-in", method: req.method, path, query: url.search, headers, body: bodyText });

    // 控制面:把一帧注入给 child WS(L3 手动推送)
    if (path === "/__inject") {
      if (childSocket) {
        childSocket.send(bodyText);
        appendWire({ dir: "ws-inject", data: bodyText });
        return new Response("injected\n");
      }
      return new Response("no child socket\n", { status: 409 });
    }

    // 注册握手(bridge orchestrator 路径)
    if (path.endsWith("/worker/register")) {
      return Response.json({ worker_epoch: 1 });
    }

    // 其它一律 stub:返回空 JSON,先让 child 走下去,再看它要什么
    return new Response("{}", { headers: { "content-type": "application/json" } });
  },

  websocket: {
    open(ws) {
      childSocket = ws;
      appendWire({ dir: "ws-open", path: ws.data?.path, query: ws.data?.query });
    },
    message(ws, message) {
      const data = typeof message === "string" ? message : Buffer.from(message).toString("base64");
      const kind = typeof message === "string" ? "text" : "binary-b64";
      appendWire({ dir: "ws-in", seq: frameSeq++, kind, data });
    },
    close(ws, code, reason) {
      appendWire({ dir: "ws-close", code, reason: String(reason ?? "") });
      if (childSocket === ws) childSocket = null;
    },
  },
});

appendWire({ dir: "server-up", tls: USE_TLS, url: `${USE_TLS ? "https" : "http"}://127.0.0.1:${PORT}`, ws: `${USE_TLS ? "wss" : "ws"}://<host>:${PORT}/v2/session_ingress/ws/<id>` });
console.error(`[ccr] fake CCR ingress listening on ${USE_TLS ? "https" : "http"}://0.0.0.0:${PORT}  (TLS=${USE_TLS}, Ctrl-C to stop)`);
console.error(`[ccr] wire log → ${WIRE_LOG}`);
