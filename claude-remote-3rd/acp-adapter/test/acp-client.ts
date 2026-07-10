// A reusable, dependency-light ACP client for tests. Promoted from the PoC
// (claude-remote-3rd/acp-adapter/poc/acp-client.mjs) and typed.
//
// It is intentionally a HAND-ROLLED JSON-RPC/NDJSON speaker rather than the
// @agentclientprotocol/sdk client, so it is an INDEPENDENT ORACLE of the stdio
// wire: a test using the SDK on both ends would only prove the SDK is
// self-consistent. This client parses the bytes the agent actually writes to
// stdout and flags any line that is not valid JSON-RPC (stdout pollution — the
// classic way a stray console.log breaks an ACP agent).
//
// Later stages reuse it to drive real prompts and collect session/update +
// _claude/sdkMessage notifications and to answer session/request_permission.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

/** A captured `session/update` notification (the `update` payload + its discriminant). */
export interface SessionUpdateRecord {
  sessionUpdate: string;
  params: Record<string, unknown>;
}

/** Decision returned to an agent-initiated `session/request_permission` request. */
export type PermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface TestAcpClientOptions {
  /** Executable to spawn (e.g. `process.execPath`). */
  command: string;
  /** Arguments (e.g. `["src/index.ts"]`). */
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /**
   * How to answer an agent `session/request_permission`. Default: select the
   * first offered option (auto-allow), mirroring the PoC.
   */
  onPermission?: (params: Record<string, unknown>) => PermissionDecision;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

const DEFAULT_PERMISSION: NonNullable<TestAcpClientOptions["onPermission"]> = (params) => {
  const options = (params.options as Array<{ optionId?: string }> | undefined) ?? [];
  const optionId = options[0]?.optionId ?? "allow";
  return { outcome: "selected", optionId };
};

export class TestAcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRequest>();
  private stdoutBuf = "";
  private readonly onPermission: NonNullable<TestAcpClientOptions["onPermission"]>;
  private readonly options: TestAcpClientOptions;

  /** Every captured `session/update` notification, in order. */
  readonly updates: SessionUpdateRecord[] = [];
  /** Every `_claude/sdkMessage` ext-notification payload, in order. */
  readonly rawSdkMessages: unknown[] = [];
  /**
   * Every agent-initiated request (e.g. `session/request_permission`) and the
   * response this client returned. Captures the ACP-level control plane that
   * `updates` (notifications only) cannot.
   */
  readonly agentRequests: Array<{ method: string; params: unknown; response: unknown }> = [];
  /** Accumulated stderr text from the agent. */
  stderr = "";
  /** Any stdout line that failed to parse as JSON — i.e. stdout pollution. */
  readonly malformedStdoutLines: string[] = [];

  constructor(options: TestAcpClientOptions) {
    this.options = options;
    this.onPermission = options.onPermission ?? DEFAULT_PERMISSION;
  }

  /** Spawn the agent subprocess and begin reading its stdio. */
  start(): void {
    if (this.child) {
      throw new Error("TestAcpClient already started");
    }
    const child = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, nl);
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line.trim()) {
        continue;
      }
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        this.malformedStdoutLines.push(line);
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    const isResponse =
      msg.id !== undefined &&
      msg.method === undefined &&
      (msg.result !== undefined || msg.error !== undefined);
    if (isResponse) {
      const p = this.pending.get(msg.id!);
      this.pending.delete(msg.id!);
      if (p) {
        if (msg.error !== undefined) {
          p.reject(msg.error);
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method === undefined) {
      return;
    }

    // Notifications from the agent.
    if (msg.id === undefined) {
      if (msg.method === "session/update") {
        const update =
          (msg.params?.update as Record<string, unknown> | undefined) ?? msg.params ?? {};
        this.updates.push({
          sessionUpdate: String(update.sessionUpdate ?? "?"),
          params: update,
        });
      } else if (msg.method === "_claude/sdkMessage") {
        this.rawSdkMessages.push(msg.params?.message ?? msg.params);
      }
      return;
    }

    // Requests from the agent — respond so the turn does not stall.
    this.respondToAgentRequest(msg);
  }

  private respondToAgentRequest(msg: JsonRpcMessage): void {
    let result: unknown = {};
    if (msg.method === "session/request_permission") {
      result = { outcome: this.onPermission(msg.params ?? {}) };
    } else if (msg.method === "fs/read_text_file") {
      // A genuinely fs-capable client: serve the file from disk (the editor's filesystem).
      try {
        result = { content: readFileSync(String((msg.params ?? {}).path), "utf8") };
      } catch (e) {
        this.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: e instanceof Error ? e.message : String(e) },
        });
        return;
      }
    } else if (msg.method === "fs/write_text_file") {
      try {
        const p = msg.params ?? {};
        writeFileSync(String(p.path), String(p.content));
        result = {};
      } catch (e) {
        this.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: e instanceof Error ? e.message : String(e) },
        });
        return;
      }
    }
    this.agentRequests.push({
      method: msg.method ?? "?",
      params: msg.params ?? null,
      response: result,
    });
    this.send({ jsonrpc: "2.0", id: msg.id, result });
  }

  private send(msg: JsonRpcMessage): void {
    if (!this.child) {
      throw new Error("TestAcpClient not started");
    }
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  /** Send a JSON-RPC request and await its result. */
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    });
    this.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  /** Send a JSON-RPC notification (no response expected). */
  notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  initialize(params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      ...params,
    });
  }

  newSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("session/new", { mcpServers: [], ...params });
  }

  prompt(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("session/prompt", params);
  }

  /** Has the subprocess exited? */
  get exited(): boolean {
    return this.child?.exitCode !== null && this.child?.exitCode !== undefined;
  }

  /** Close stdin and terminate the subprocess; resolves once it has exited. */
  async close(): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }
    child.stdin.end();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      // Escalate SIGTERM -> SIGKILL so a child that traps SIGTERM (later stages
      // spawn the real `claude` binary) can't hang close() until the test
      // timeout.
      const sigterm = setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
      }, 500);
      const sigkill = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 2000);
      child.on("exit", () => {
        clearTimeout(sigterm);
        clearTimeout(sigkill);
        resolve();
      });
    });
  }
}
