#!/usr/bin/env node
// cli-proxy.mjs — a transparent stdio MITM that wraps the `claude` binary.
//
// The VSCode extension's bundled `@anthropic-ai/claude-agent-sdk` runs LOCAL sessions by SPAWNING
// the claude executable (options.pathToClaudeCodeExecutable) with
//   --output-format stream-json --input-format stream-json --verbose
// and exchanging newline-delimited JSON over the child's stdio. To intercept that channel you set
// pathToClaudeCodeExecutable (or shim PATH) to THIS wrapper: it execs the real binary, tees both
// directions to logs, and derives busy/idle from the stream-json events.
//
// stream-json vocabulary (verified): {type:"system"|"assistant"|"result"|"user", ...}. There is no
// `session.status_*` on this wire — those are the CLOUD managed-agents API (/v1/sessions/.../events),
// not local. Local busy/idle is derived here: a turn becomes BUSY on user input / first assistant
// activity and IDLE on the `result` event.
//
// Usage: node cli-proxy.mjs /path/to/real/claude [args...]
//   logs: cli-proxy.in.jsonl (SDK->claude), cli-proxy.out.jsonl (claude->SDK), cli-proxy.state.log

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

const [real, ...args] = process.argv.slice(2);
if (!real) { console.error("usage: cli-proxy.mjs <real-claude> [args...]"); process.exit(2); }

const inLog = createWriteStream("cli-proxy.in.jsonl", { flags: "a" });
const outLog = createWriteStream("cli-proxy.out.jsonl", { flags: "a" });
const stateLog = createWriteStream("cli-proxy.state.log", { flags: "a" });
const stamp = () => new Date().toISOString().slice(11, 23);
function setState(s, why) { stateLog.write(`${stamp()} ${s}\t${why}\n`); process.stderr.write(`[proxy] ${s} (${why})\n`); }

const child = spawn(real, args, { stdio: ["pipe", "pipe", "inherit"], env: process.env });

// SDK stdin -> child stdin (tee)
process.stdin.on("data", (d) => { inLog.write(d); child.stdin.write(d); });
process.stdin.on("end", () => child.stdin.end());

// child stdout -> SDK stdout (tee + parse stream-json, derive busy/idle)
let buf = "";
let state = "IDLE";
child.stdout.on("data", (d) => {
  process.stdout.write(d);  // pass through untouched
  outLog.write(d);
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const t = o.type || o.event;
    if (t === "assistant" || (t === "system" && o.subtype !== "init")) {
      if (state !== "BUSY") { state = "BUSY"; setState("BUSY", `${t}${o.subtype ? ":" + o.subtype : ""}`); }
    } else if (t === "result") {
      state = "IDLE"; setState("IDLE", `result:${o.subtype ?? ""} ${o.duration_ms ?? "?"}ms`);
    }
  }
});

child.on("exit", (code, sig) => { setState("EXIT", `code=${code} sig=${sig}`); process.exit(code ?? (sig ? 1 : 0)); });
process.stdin.on("data", () => { if (state === "IDLE") { state = "BUSY"; setState("BUSY", "user-input"); } });
