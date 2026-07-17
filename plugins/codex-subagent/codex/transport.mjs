// ==VENDORED from claude-remote-3rd/codex-broker/src/codex/transport.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * Codex app-server JSONL transport — vendored from the OpenAI codex plugin's
 * `scripts/lib/app-server.mjs` (AppServerClientBase + SpawnedCodexAppServerClient),
 * with three deliberate changes for continuous bidirectional driving:
 *
 *   1. initialize with experimentalApi:true + optOutNotificationMethods:[]
 *      (the plugin default opts out all delta streams — we must keep them).
 *   2. server->client requests are DELEGATED to a handler instead of being
 *      blanket-rejected with -32601 (the plugin never answers them).
 *   3. only the direct-spawn transport is kept (this broker owns its own codex
 *      process; the plugin's socket-broker multiplexer is intentionally dropped).
 *
 * Vendored rather than imported because (a) we must override server-request
 * handling, and (b) the plugin source lives outside this repo's dependency
 * graph and is upgrade-fragile. See docs/decisions ADR (Phase 4).
 */
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";

import {
  METHOD,
  initializeParams,
  isServerRequestMethod
} from "./protocol.mjs";

const JSONRPC_METHOD_NOT_FOUND = -32601;
// close(): SIGTERM immediately (graceful); if still alive after CLOSE_KILL_ESCALATE_MS,
// SIGKILL. The wait for process exit is capped so a wedged app-server can't hang shutdown forever.
const CLOSE_KILL_ESCALATE_MS = 2_000;
const CLOSE_MAX_WAIT_MS = 5_000;
// Bound the initialize handshake so a spawned-but-wedged app-server can't hang boot.
const DEFAULT_INIT_TIMEOUT_MS = 30_000;

function protocolError(message, data) {
  const error = new Error(message);
  error.data = data;
  if (data?.code !== undefined) error.rpcCode = data.code;
  return error;
}

/**
 * A JSON-RPC 2.0 client over a spawned `codex app-server` stdio pipe.
 *
 * Consumers set:
 *   - setNotificationHandler(fn(message))   for server notifications
 *   - setServerRequestHandler(async fn(message) -> result)  to answer
 *     server->client requests; if it throws or returns undefined the request
 *     is rejected with an RPC error.
 */
export class CodexAppServerClient {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    this.exitResolved = false;
    this.notificationHandler = null;
    this.serverRequestHandler = null;
    this.proc = null;
    this.readline = null;
    this.detached = false; // set in initialize() from options.detached (review P1)

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  setServerRequestHandler(handler) {
    this.serverRequestHandler = handler;
  }

  /** The spawned codex app-server process id (for pidfile / reaping). */
  get pid() {
    return this.proc?.pid ?? null;
  }

  request(method, params) {
    if (this.closed) {
      return Promise.reject(new Error("codex app-server client is closed."));
    }
    const id = this.nextId;
    this.nextId += 1;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.sendMessage({ id, method, params });
    });
    // Internal cancellation identity. JSON-RPC has no wire cancellation guarantee,
    // but callers with a local deadline must be able to remove their abandoned
    // resolver so a late response cannot retain memory or settle stale work.
    Object.defineProperty(promise, "requestId", { value: id });
    return promise;
  }

  /**
   * Cancel only this client's local pending resolver. This does NOT claim to stop
   * app-server work already accepted on the wire; connection-level routing/lifecycle
   * policy must make any late notification harmless.
   */
  cancelRequest(requestOrId, reason = new Error("codex app-server request cancelled.")) {
    const id = typeof requestOrId === "number" ? requestOrId : requestOrId?.requestId;
    const pending = id == null ? null : this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    pending.reject(reason);
    return true;
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.sendMessage({ method, params });
  }

  async initialize() {
    // The spawn command is injectable (default: `codex app-server`) so tests
    // can drive the REAL initialize() timeout/close path against a stub that
    // never answers — without a stub, a test would have to re-implement the
    // logic under test (an anti-pattern).
    const cmd = this.options.spawnCommand ?? "codex";
    const args = this.options.spawnArgs ?? ["app-server"];
    // detached (opt-in, review P1): put the app-server in its OWN process group so
    // close() can signal the whole GROUP (kill(-pid)) — reaping any grandchildren it
    // spawned (tool shell/exec) that would otherwise outlive a SIGKILL of just the
    // app-server. Default OFF, so the broker daemon / MA keep their current in-group
    // behavior; the MCP face opts in (it spawns one app-server per session).
    this.detached = this.options.detached === true;
    this.proc = spawn(cmd, args, {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: this.detached
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.proc.on("error", (error) => this.handleExit(error));
    this.proc.on("exit", (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : protocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${
                stderr ? `\n${stderr}` : ""
              }`
            );
      this.handleExit(detail);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => this.handleLine(line));

    // Bound the initialize handshake: a spawned-but-wedged app-server (wrong
    // version, auth prompt, hung) must not hang boot forever with a live child.
    // On timeout/failure, close() the proc (SIGTERM→SIGKILL) before rethrowing
    // so the caller never leaks the process.
    const initTimeoutMs = this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    try {
      await Promise.race([
        this.request(METHOD.INITIALIZE, initializeParams(this.options)),
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error(`codex app-server initialize timed out after ${initTimeoutMs}ms`)), initTimeoutMs);
          t.unref?.();
        }),
      ]);
    } catch (error) {
      try { await this.close(); } catch { /* best-effort — the child is being killed */ }
      throw error;
    }
    this.notify("initialized", {});
    return this;
  }

  handleLine(line) {
    if (!line.trim()) return;

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(protocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    // server -> client request (has both id and method)
    if (message.id !== undefined && message.method) {
      this.dispatchServerRequest(message);
      return;
    }

    // response to one of our requests
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(protocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    // server notification (no id)
    if (message.method && this.notificationHandler) {
      this.notificationHandler(message);
    }
  }

  async dispatchServerRequest(message) {
    // Only answer known server-request methods with a handler; anything else
    // (or the absence of a handler) is rejected the way the plugin does.
    if (this.serverRequestHandler && isServerRequestMethod(message.method)) {
      try {
        const result = await this.serverRequestHandler(message);
        if (result === undefined) {
          this.replyError(message.id, JSONRPC_METHOD_NOT_FOUND, `Unhandled server request: ${message.method}`);
          return;
        }
        this.sendMessage({ id: message.id, result });
      } catch (error) {
        this.replyError(message.id, JSONRPC_METHOD_NOT_FOUND, `Server request handler failed: ${error.message}`);
      }
      return;
    }
    this.replyError(message.id, JSONRPC_METHOD_NOT_FOUND, `Unsupported server request: ${message.method}`);
  }

  replyError(id, code, message) {
    this.sendMessage({ id, error: { code, message } });
  }

  handleExit(error) {
    if (this.exitResolved) return;
    this.exitResolved = true;
    this.exitError = error ?? null;
    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(message) {
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Signal the app-server (review P1). When spawned `detached` (its own process
   * group), signal the whole GROUP via `process.kill(-pid, sig)` so grandchildren
   * it spawned (tool shell/exec) are reaped too; fall back to a direct
   * `proc.kill(sig)` if the group is already gone or the proc wasn't a group leader
   * (e.g. non-detached). Best-effort.
   */
  _signal(sig) {
    const proc = this.proc;
    if (!proc) return;
    if (this.detached && proc.pid != null) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        /* group gone / not a leader — fall back to a direct signal */
      }
    }
    try {
      proc.kill(sig);
    } catch {
      /* best-effort */
    }
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.closed = true;
    if (this.readline) this.readline.close();
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.end(); } catch { /* best-effort — stdin may be gone */ }
      // SIGTERM immediately (graceful), then wait a bounded grace for a clean
      // exit; if the process ignores SIGTERM and is still alive, SIGKILL it
      // synchronously on the close path — a wedged app-server must not become an
      // orphan or hang shutdown forever. _signal() group-kills when detached (P1).
      // Both signals gate on exitCode===null (the real liveness test — `killed` is
      // set merely by SENDING a signal) so a group-kill never fires at a
      // reaped/recycled pid (e.g. the dead-connection reset path).
      if (this.proc.exitCode === null) this._signal("SIGTERM");
      await Promise.race([
        this.exitPromise,
        new Promise((resolve) => setTimeout(resolve, CLOSE_KILL_ESCALATE_MS)),
      ]);
      // Still running? (exitCode===null is the real liveness test — `killed` is
      // set to true merely by SENDING SIGTERM above, so it can't gate this.)
      if (this.proc && this.proc.exitCode === null) {
        this._signal("SIGKILL");
        await Promise.race([
          this.exitPromise,
          new Promise((resolve) => setTimeout(resolve, CLOSE_MAX_WAIT_MS)),
        ]);
      }
    } else {
      await Promise.race([
        this.exitPromise,
        new Promise((resolve) => setTimeout(resolve, CLOSE_MAX_WAIT_MS)),
      ]);
    }
  }
}

/** Connect a fresh spawned client (initialize handshake completed). */
export async function connectCodex(cwd, options = {}) {
  const client = new CodexAppServerClient(cwd, options);
  await client.initialize();
  return client;
}
