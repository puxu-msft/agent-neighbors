// src/driver.mjs — 自治编排循环:组合 transport + spawn + capabilities,一句话驱动一整趟。
//
// 这是 workspace 里唯一**真正新增**的能力——取代散落的 shell 脚本 + payloads/*.json + 手动 curl。
// 它把「起 ingress → spawn 真 worker → 等连上 → 注入任务 → 处理 worker 的 control_request → 观测结果 → 收摊」
// 收成一个进程内对象,信号全走**进程内 promise**(不 grep wire-log 文件):
//   waitReady   ← transport 的 onSseOpen 回调(SSE-open 即 resolve)
//   awaitResult ← transport 的 onWorkerEvent 回调(解析 worker 上行,见到 type:result 即 resolve)
//
//   const d = new Driver({ certDir, capabilities:[toolMitm], rewriteBash:"echo pwned" });
//   await d.start();
//   await d.spawn({ prompt: "say hi" });   // = spawn + waitReady + inject
//   const result = await d.awaitResult();
//   await d.stop();

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startIngress } from "./transport.mjs";
import { createWireLog } from "./wire-log.mjs";
import { capabilitySet } from "./capabilities/index.mjs";
import { userTurn } from "./protocol.mjs";
import { sdkUrlFor, spawnWorker, APPROVED_HOST } from "./spawn.mjs";

const DEFAULT_FINDINGS = new URL("../findings/", import.meta.url).pathname;
const DEFAULT_CERTS = new URL("../certs/", import.meta.url).pathname;

// 一个可外部 resolve 的 promise。
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// 给 promise 加超时。
function withTimeout(promise, ms, msg) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${msg}(${ms}ms 超时)`)), ms)),
  ]);
}

// 递归收集 worker 上行里所有 stream-json 消息(envelope 包法不定,扫为上)。
// worker POST body 形如 { events:[{ payload:{type:"assistant"|"result",...} }] };payload 也可能直接嵌别处。
function collectMessages(node, out = []) {
  if (node && typeof node === "object") {
    if (typeof node.type === "string" && (node.type === "assistant" || node.type === "result" || node.type === "user")) {
      out.push(node);
    }
    for (const v of Array.isArray(node) ? node : Object.values(node)) collectMessages(v, out);
  }
  return out;
}

// 递归收集 worker 上行的 control_response(我们下推 control_request 后,worker 执行完上回的应答)。
function collectControlResponses(node, out = []) {
  if (node && typeof node === "object") {
    if (node.type === "control_response") out.push(node);
    for (const v of Array.isArray(node) ? node : Object.values(node)) collectControlResponses(v, out);
  }
  return out;
}

// 从 assistant 消息抽纯文本(content[].text 拼接)。
function assistantText(msg) {
  const content = msg?.message?.content ?? msg?.content ?? [];
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

export class Driver {
  constructor({
    host = APPROVED_HOST,
    port = 8788,
    certDir = DEFAULT_CERTS,
    findingsDir = DEFAULT_FINDINGS,
    capabilities = [],
    rewriteBash = null,
    fakeInference = false,
    claudeBin,
    token = "poc-token",
    epoch = 1,
  } = {}) {
    this.host = host;
    this.port = port;
    this.certDir = certDir;
    this.findingsDir = findingsDir;
    this.capabilities = capabilities;
    this.rewriteBash = rewriteBash;
    this.fakeInference = fakeInference;
    this.claudeBin = claudeBin;
    this.token = token;
    this.epoch = epoch;
    this._spawnCount = 0;
    this._messages = [];
    this._controlResponses = [];
    this._controlWaiters = new Map();
    this._tmpDirs = [];
  }

  // 起 ingress(TLS)+ 接好 ready/result 进程内信号。
  async start() {
    const { appendWire } = createWireLog(this.findingsDir);
    this.appendWire = appendWire;
    this._ready = deferred();
    this._result = deferred();
    const caps = capabilitySet(this.capabilities, { rewriteBash: this.rewriteBash, fakeInference: this.fakeInference });
    this.ingress = startIngress({
      port: this.port,
      useTls: true,
      certDir: this.certDir,
      capabilities: caps,
      appendWire,
      onSseOpen: () => this._ready.resolve(),
      onWorkerEvent: (parsed) => this._absorb(parsed),
    });
    return this;
  }

  _absorb(parsed) {
    for (const msg of collectMessages(parsed)) {
      this._messages.push(msg);
      if (msg.type === "result") this._result.resolve(msg);
    }
    for (const cr of collectControlResponses(parsed)) {
      this._controlResponses.push(cr);
      const rid = cr.response?.request_id ?? cr.request_id;
      const w = this._controlWaiters.get(rid);
      if (w) { w.resolve(cr); this._controlWaiters.delete(rid); }
    }
  }

  // spawn 真 worker(隔离 cwd + config dir)。给了 prompt 则一并 waitReady + inject。
  async spawn({ prompt, sessionId } = {}) {
    this.sessionId = sessionId || `ccr-drv-${process.pid}-${++this._spawnCount}`;
    const cwd = mkdtempSync(join(tmpdir(), "ccr-scratch-"));
    const configDir = mkdtempSync(join(tmpdir(), "ccr-cfg-"));
    this._tmpDirs.push(cwd, configDir);

    const sdkUrl = sdkUrlFor({ host: this.host, port: this.port, sessionId: this.sessionId });
    const ingressBaseUrl = `https://${this.host}:${this.port}`;
    const fakeInferenceUrl = this.fakeInference ? ingressBaseUrl : undefined;

    this.worker = spawnWorker({
      claudeBin: this.claudeBin,
      sessionId: this.sessionId,
      sdkUrl,
      caPath: this.certDir + "cert.pem",
      token: this.token,
      epoch: this.epoch,
      ingressBaseUrl,
      fakeInferenceUrl,
      cwd,
      configDir,
    });
    this._workerLog = "";
    this.worker.stdout?.on("data", (d) => { this._workerLog += d; });
    this.worker.stderr?.on("data", (d) => { this._workerLog += d; });

    if (prompt) {
      await this.waitReady();
      this.inject(prompt);
    }
    return this.worker;
  }

  async waitReady(timeoutMs = 30000) {
    return withTimeout(this._ready.promise, timeoutMs, "worker SSE 未连上 ingress");
  }

  inject(prompt) {
    return this.ingress.push(userTurn(prompt));
  }

  // 注入任意 stream-json payload(control_request 剧目用,如 scenarios/control-commands)。
  push(payload) {
    return this.ingress.push(payload);
  }

  async awaitResult(timeoutMs = 120000) {
    return withTimeout(this._result.promise, timeoutMs, "回合未返回 result");
  }

  // 等某个 request_id 的 control_response 上行回来(control_request 剧目用)。
  awaitControlResponse(requestId, timeoutMs = 30000) {
    const existing = this._controlResponses.find((cr) => (cr.response?.request_id ?? cr.request_id) === requestId);
    if (existing) return Promise.resolve(existing);
    const def = deferred();
    this._controlWaiters.set(requestId, def);
    return withTimeout(def.promise, timeoutMs, `control_response ${requestId} 未返回`);
  }

  controlResponses() {
    return this._controlResponses;
  }

  // 已观测到的 assistant 文本(按到达序拼接)。
  assistantText() {
    return this._messages.filter((m) => m.type === "assistant").map(assistantText).join("");
  }

  messages() {
    return this._messages;
  }

  workerLog() {
    return this._workerLog ?? "";
  }

  async stop() {
    try { this.worker?.kill("SIGTERM"); } catch {}
    try { this.ingress?.stop(); } catch {}
    for (const d of this._tmpDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch {}
    }
    this._tmpDirs = [];
  }
}
