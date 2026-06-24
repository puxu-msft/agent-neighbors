#!/usr/bin/env bun
// fake-ide.mjs — a permissive stand-in for the VSCode extension's IDE WebSocket server.
//
// Claude Code's IDE integration: the editor runs a WS server, advertises it in
// ~/.claude/ide/<PORT>.lock ({workspaceFolders, authToken, transport:"ws", ...}), and the CLI
// discovers it (lockfile cwd-match and/or $CLAUDE_CODE_SSE_PORT) and connects as an MCP client.
//
// This script plays that server: it accepts ANY upgrade (no auth validation), answers the minimal
// MCP handshake so the CLI stays connected, and LOGS EVERY FRAME the CLI sends. Purpose: see
// empirically what flows on the IDE channel (and whether session.status_* appears here vs only on
// the panel's agent stream).
//
// Usage: bun fake-ide.mjs <workspaceDir> [logFile]
// Prints the chosen port; writes ~/.claude/ide/<port>.lock; logs frames to logFile (default stdout).

import { writeFileSync, mkdirSync, appendFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const workspace = process.argv[2] || process.cwd();
const logFile = process.argv[3] || null;
const token = randomUUID();

function log(obj) {
  const line = JSON.stringify({ t: new Date().toISOString().slice(11, 23), ...obj });
  if (logFile) appendFileSync(logFile, line + "\n");
  else console.log(line);
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req, srv) {
    const auth = req.headers.get("x-claude-code-ide-authorization") || req.headers.get("authorization");
    if (srv.upgrade(req, { data: { auth } })) return;
    return new Response("fake-ide", { status: 200 });
  },
  websocket: {
    open(ws) { log({ dir: "open", auth: ws.data?.auth ?? null }); },
    close(ws, code) { log({ dir: "close", code }); },
    message(ws, raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch { log({ dir: "in_raw", raw: String(raw).slice(0, 400) }); return; }
      log({ dir: "in", method: msg.method, id: msg.id, msg });
      // minimal MCP server behavior so the client completes its handshake and keeps talking
      if (msg.method === "initialize") {
        const reply = {
          jsonrpc: "2.0", id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} },
            serverInfo: { name: "fake-ide", version: "0.0.1" },
          },
        };
        ws.send(JSON.stringify(reply)); log({ dir: "out", id: reply.id, msg: reply });
      } else if (msg.method === "tools/list") {
        const reply = { jsonrpc: "2.0", id: msg.id, result: { tools: [] } };
        ws.send(JSON.stringify(reply)); log({ dir: "out", id: reply.id, msg: reply });
      } else if (msg.id !== undefined && msg.method) {
        // any other request -> empty ok, so the client isn't left hanging
        const reply = { jsonrpc: "2.0", id: msg.id, result: {} };
        ws.send(JSON.stringify(reply)); log({ dir: "out", id: reply.id, msg: reply });
      }
    },
  },
});

const lockDir = `${homedir()}/.claude/ide`;
mkdirSync(lockDir, { recursive: true });
const lockPath = `${lockDir}/${server.port}.lock`;
writeFileSync(lockPath, JSON.stringify({
  pid: process.pid,
  workspaceFolders: [workspace],
  ideName: "fake-ide-poc",
  transport: "ws",
  runningInWindows: false,
  authToken: token,
}));

log({ dir: "ready", port: server.port, lock: lockPath, token, workspace });
console.error(`[fake-ide] listening ws://127.0.0.1:${server.port}  lock=${lockPath}  token=${token}`);
console.error(`[fake-ide] export CLAUDE_CODE_SSE_PORT=${server.port}`);

function cleanup() { try { rmSync(lockPath); } catch {} process.exit(0); }
process.on("SIGINT", cleanup); process.on("SIGTERM", cleanup);
