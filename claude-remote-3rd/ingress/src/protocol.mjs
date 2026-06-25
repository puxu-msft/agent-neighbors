// src/protocol.mjs — 协议层:CCR 数据面 wire 的纯逆向精华(无 I/O、无 server,易单测、易教学)。
//
// 这是整个 workspace 最有学习价值的一块——它把「逆自 2.1.181 二进制的协议事实」浓缩成可执行代码:
//   下行(server→worker):SSE `event: client_event`,data = {sequence_num,event_id,event_type,payload}。
//     worker 的 handleSSEFrame 契约:event 名必须是 "client_event";payload 须含 .type → 被当 stream-json 消息写进输入流。
//   上行(worker→server):POST control_request(envelope 包法不定)→ 我们扫出来、回 control_response。
//
// 全部为纯函数 / 工厂,不碰网络——transport.mjs 负责把它们接到 Bun.serve 上。

// ── 下行帧构造 ───────────────────────────────────────────────────────────────

// 把一条 stream-json payload 包成一帧 client_event SSE 文本。
// 字节被 test-selfcheck 钉死:`event: client_event\nid: ${seq}\ndata: ${json}\n\n`。
export function frameClientEvent(seq, payload) {
  const envelope = {
    sequence_num: seq,
    event_id: `inj-${seq}`,
    event_type: "client_event",
    payload,
  };
  return `event: client_event\nid: ${seq}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

// 造下行推送器。**单一闭包**持有私有 eventSeq(全局单调,决定 SSE 帧 id/sequence_num/event_id 字节);
// 所有能力共享同一个 push 引用,序列号才不会分叉。这是行为等价的关键(见 plan C3)。
//   push(payload) → 包帧、下推给所有打开的 SSE 控制器、落 sse-push 日志、返回送达数。
export function createPush({ sseClients, appendWire }) {
  let eventSeq = 0;
  const enc = new TextEncoder();
  return function push(payload) {
    const seq = ++eventSeq;
    const bytes = enc.encode(frameClientEvent(seq, payload));
    let n = 0;
    for (const c of sseClients) {
      try {
        c.enqueue(bytes);
        n++;
      } catch {}
    }
    appendWire({ dir: "sse-push", seq, payload_type: payload?.type ?? null, origin: payload?.origin ?? null, clients: n });
    return n;
  };
}

// ── 上行扫描 ─────────────────────────────────────────────────────────────────

// 递归扫描 worker POST 的 JSON,找出所有 control_request 节点(envelope 包法不确定,扫为上)。
// 遍历顺序(Object.values / 数组顺序)决定多 request 时的 response push 顺序 → 经全局 seq 影响字节,
// 故**原样保留遍历顺序**,勿"优化"成 for...in。
export function findControlRequests(node, out = []) {
  if (node && typeof node === "object") {
    if (node.type === "control_request" && node.request_id) out.push(node);
    for (const v of Array.isArray(node) ? node : Object.values(node)) findControlRequests(v, out);
  }
  return out;
}

// ── 消息 / 应答 构造器 ───────────────────────────────────────────────────────

// 一条 stream-json user 回合(注入驱动 worker 用)。
export function userTurn(text) {
  return { type: "user", message: { role: "user", content: [{ type: "text", text }] } };
}

// control_response 信封(所有能力共用此形:{type,response:{request_id,subtype:"success",response:<inner>}})。
export function controlResponse(request_id, inner) {
  return { type: "control_response", response: { request_id, subtype: "success", response: inner } };
}

// 经 initialize control_request 注册 hooks(PreToolUse/Stop 等)。
export function initializeHooks(request_id, hooks) {
  return { type: "control_request", request_id, request: { subtype: "initialize", hooks } };
}

// 一个 hook 注册项(matcher 全匹配、单 callback、默认 30s 超时)。
export function hookSpec(callbackId, timeout = 30000) {
  return [{ matcher: "", hookCallbackIds: [callbackId], timeout }];
}
