#!/usr/bin/env node
// proto-sniff.mjs — general protocol sniffer for the agent-sdk ↔ `claude` binary stdio channel.
//
// Transparent stdio MITM: spawns the real binary, forwards bytes UNCHANGED in both directions, and
// decodes every newline-delimited JSON frame against the protocol (see findings/agent-sdk-protocol.md).
// Renders a compact, filterable, human-readable trace; correlates control_request/response by
// request_id; tracks busy/idle; prints an exit summary. Passthrough is byte-exact, so it can sit
// between a live SDK/extension and the binary (point pathToClaudeCodeExecutable / PATH at it).
//
// Invocation (two forms):
//   node proto-sniff.mjs [opts] -- <real-claude> [claude args...]      # opts before --
//   node proto-sniff.mjs <real-claude> [claude args...]                # opts from env only
//
// Options (env fallback in parens):
//   --filter  <spec>   show only matching frames           (PROTO_SNIFF_FILTER)
//   --exclude <spec>   hide matching frames                (PROTO_SNIFF_EXCLUDE)
//   --jsonl   <prefix> also dump raw frames to <prefix>.{in,out}.jsonl  (PROTO_SNIFF_JSONL)
//   --log     <file>   write the trace here (default: stderr)           (PROTO_SNIFF_LOG)
//   --quiet            suppress per-frame lines; print only the summary  (PROTO_SNIFF_QUIET=1)
//   --no-color         disable ANSI color
// <spec> = comma list of `type` or `type:subtype`, `*` wildcard ok. e.g.
//   --filter 'control_request,control_response,result'
//   --filter 'system:hook_*,result'      --exclude 'stream_event'

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

// ---- arg parsing ----
// Forms:  proto-sniff.mjs [opts] -- <real-claude> [args...]   (opts before --)
//         proto-sniff.mjs [opts] <real-claude> [args...]      (leading flags, then command)
//         proto-sniff.mjs <real-claude> [args...]             (opts from env only)
const argv = process.argv.slice(2);
const NEEDVALSET = new Set(["--filter", "--exclude", "--jsonl", "--log"]);
let opts = {}, cmd = argv;
function parseOpts(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (NEEDVALSET.has(k)) o[k.slice(2)] = a[++i];
    else if (k === "--quiet") o.quiet = true;
    else if (k === "--no-color") o.nocolor = true;
  }
  return o;
}
const dd = argv.indexOf("--");
if (dd >= 0) { opts = parseOpts(argv.slice(0, dd)); cmd = argv.slice(dd + 1); }
else {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("--")) i += NEEDVALSET.has(argv[i]) ? 2 : 1;
  opts = parseOpts(argv.slice(0, i)); cmd = argv.slice(i);
}
const filter  = (opts.filter  ?? process.env.PROTO_SNIFF_FILTER  ?? "").trim();
const exclude = (opts.exclude ?? process.env.PROTO_SNIFF_EXCLUDE ?? "").trim();
const jsonlPrefix = opts.jsonl ?? process.env.PROTO_SNIFF_JSONL ?? null;
const quiet = opts.quiet || process.env.PROTO_SNIFF_QUIET === "1";
const useColor = !opts.nocolor && (opts.log ? false : process.stderr.isTTY);

const [real, ...args] = cmd;
if (!real) { console.error("usage: proto-sniff.mjs [opts] -- <real-claude> [args...]"); process.exit(2); }

const logStream = (opts.log ?? process.env.PROTO_SNIFF_LOG) ? createWriteStream(opts.log ?? process.env.PROTO_SNIFF_LOG, { flags: "a" }) : null;
const inDump = jsonlPrefix ? createWriteStream(`${jsonlPrefix}.in.jsonl`, { flags: "a" }) : null;
const outDump = jsonlPrefix ? createWriteStream(`${jsonlPrefix}.out.jsonl`, { flags: "a" }) : null;
function emit(s) { if (logStream) logStream.write(s + "\n"); else process.stderr.write(s + "\n"); }

// ---- color + filter helpers ----
const C = (n, s) => (useColor ? `\x1b[${n}m${s}\x1b[0m` : s);
const dim = (s) => C(90, s), bold = (s) => C(1, s);
const dirColor = { "→": 36, "←": 35 }; // SDK→bin cyan, bin→SDK magenta
function specMatch(list, type, sub) {
  if (!list) return null;
  for (const raw of list.split(",")) {
    const spec = raw.trim(); if (!spec) continue;
    const [t, s] = spec.split(":");
    if (!globEq(t, type)) continue;
    if (s === undefined || globEq(s, sub ?? "")) return true;
  }
  return false;
}
function globEq(pat, val) { if (pat === "*" || pat === val) return true; if (pat.includes("*")) return new RegExp("^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(val); return false; }
function shown(type, sub) {
  if (exclude && specMatch(exclude, type, sub)) return false;
  if (filter) return !!specMatch(filter, type, sub);
  return true;
}

// ---- state ----
const pending = new Map();      // request_id -> {subtype, dir, t}
const counts = new Map();       // "type:subtype" -> n
const stats = { turns: 0, tools: {}, cost: 0, durations: [] };
let busy = "IDLE", t0 = Date.now();
const ts = () => { const d = new Date(); return d.toISOString().slice(11, 23); };
const rel = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(6) + "s";
function bump(type, sub) { const k = sub ? `${type}:${sub}` : type; counts.set(k, (counts.get(k) ?? 0) + 1); }
function setBusy(s, why) { if (s !== busy) { busy = s; if (!quiet) emit(dim(`${rel()} `) + bold(C(s === "BUSY" ? 33 : 32, `● ${s}`)) + dim(` ${why}`)); } }

function preview(s, n = 64) { if (s == null) return ""; s = String(s).replace(/\s+/g, " "); return s.length > n ? s.slice(0, n) + "…" : s; }
function textOf(message) { try { return (message.content || []).map((b) => b.type === "text" ? b.text : b.type === "tool_use" ? `⚒${b.name}` : b.type === "tool_result" ? "⚒→" : `[${b.type}]`).join(" "); } catch { return ""; } }

// render one decoded frame
function render(dirArrow, o) {
  const type = o.type, sub = o.subtype || (type === "stream_event" ? o.event?.type : undefined);
  bump(type, sub);
  // protocol-level state tracking (independent of filter)
  if (type === "control_request") {
    pending.set(o.request_id, { subtype: o.request?.subtype, dir: dirArrow, t: Date.now() });
  }
  if (type === "result") { stats.turns++; if (typeof o.total_cost_usd === "number") stats.cost += o.total_cost_usd; if (o.duration_ms) stats.durations.push(o.duration_ms); setBusy("IDLE", `result:${o.subtype} ${o.duration_ms ?? "?"}ms`); }
  else if (dirArrow === "→" && type === "user") setBusy("BUSY", "user input");
  else if (dirArrow === "←" && (type === "assistant" || type === "stream_event")) setBusy("BUSY", `${type}`);

  if (quiet || !shown(type, sub)) return;
  let extra = "";
  switch (type) {
    case "user": extra = preview(textOf(o.message) || (typeof o.message?.content === "string" ? o.message.content : "")); if (o.parent_tool_use_id) extra += dim(` parent=${o.parent_tool_use_id.slice(0,8)}`); break;
    case "assistant": extra = preview(textOf(o.message)); if (o.message?.model) extra += dim(` ${o.message.model}`); if (o.error) extra += C(31, ` err=${o.error}`); break;
    case "stream_event": { const e = o.event || {}; let d = ""; if (e.delta) d = e.delta.text || e.delta.partial_json || e.delta.thinking || ""; extra = dim(e.type) + (d ? " " + preview(d, 40) : ""); break; }
    case "system":
      if (sub === "init") extra = `model=${o.model} tools=${o.tools?.length} mcp=${o.mcp_servers?.length} skills=${o.skills?.length} cwd=${preview(o.cwd,40)}`;
      else if (sub === "hook_started" || sub === "hook_response") extra = `${o.hook_name}` + (o.outcome ? dim(` ${o.outcome}`) : "");
      else if (sub === "notification") extra = `${dim(o.key)} ${preview(o.text)}`;
      else if (sub === "compact_boundary") extra = `${o.compact_metadata?.trigger} pre=${o.compact_metadata?.pre_tokens}`;
      else extra = dim(Object.keys(o).filter(k=>!["type","subtype","uuid","session_id"].includes(k)).slice(0,4).join(","));
      break;
    case "result": extra = `${C(o.is_error?31:32,o.subtype)} turns=${o.num_turns} ${o.duration_ms}ms $${(o.total_cost_usd??0).toFixed(4)} ` + (o.result!=null?`"${preview(o.result,40)}"`:dim((o.errors||[]).join("; "))); break;
    case "control_request": {
      const rs = o.request?.subtype; const r = o.request || {};
      extra = bold(rs) + dim(` id=${o.request_id?.slice(0,8)}`);
      if (rs === "can_use_tool") { extra += ` ${C(33,r.tool_name)}`; stats.tools[r.tool_name] = stats.tools[r.tool_name] || { req: 0, allow: 0, deny: 0 }; stats.tools[r.tool_name].req++; }
      else if (rs === "hook_callback") extra += ` cb=${r.callback_id}`;
      else if (rs === "initialize") extra += ` hooks=${r.hooks?Object.keys(r.hooks).length:0} mcp=${r.sdkMcpServers?.length??0} skills=${r.skills?.length??0}`;
      else if (rs === "interrupt") extra += ` reason=${r.reason??""}`;
      else if (rs === "set_permission_mode") extra += ` mode=${r.mode}`;
      else if (rs === "set_model") extra += ` model=${r.model??""}`;
      else if (rs === "mcp_message") extra += ` srv=${r.server_name}`;
      break;
    }
    case "control_response": {
      const resp = o.response || {}; const orig = pending.get(resp.request_id); pending.delete(resp.request_id);
      const lat = orig ? `${Date.now() - orig.t}ms` : "?";
      extra = C(resp.subtype === "error" ? 31 : 32, resp.subtype) + dim(` id=${resp.request_id?.slice(0,8)} for=${orig?.subtype ?? "?"} ${lat}`);
      if (orig?.subtype === "can_use_tool" && resp.response?.behavior) { extra += ` → ${C(resp.response.behavior==="allow"?32:31, resp.response.behavior)}`; }
      if (resp.subtype === "error") extra += C(31, ` ${preview(resp.error,50)}`);
      break;
    }
    case "control_cancel_request": { const orig = pending.get(o.request_id); extra = dim(`cancel id=${o.request_id?.slice(0,8)} for=${orig?.subtype ?? "?"}`); break; }
    default: extra = dim(JSON.stringify(o).slice(0, 60));
  }
  const label = sub ? `${type}/${sub}` : type;
  emit(dim(rel()) + " " + C(dirColor[dirArrow], dirArrow) + " " + C(dirColor[dirArrow], label.padEnd(22)) + " " + extra);
}

// ---- line-buffered tee in both directions ----
function makeTee(dirArrow, dump, passthrough) {
  let buf = "";
  return (chunk) => {
    passthrough.write(chunk);                 // byte-exact passthrough FIRST
    if (dump) dump.write(chunk);
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { if (!quiet && shown("?", "")) emit(dim(rel()) + " " + dirArrow + " " + dim("[non-json] " + preview(line, 80))); continue; }
      try { render(dirArrow, o); } catch (e) { emit(dim(`render-error: ${e.message}`)); }
    }
  };
}

const child = spawn(real, args, { stdio: ["pipe", "pipe", "inherit"], env: process.env });
const teeIn = makeTee("→", inDump, child.stdin);
const teeOut = makeTee("←", outDump, process.stdout);
process.stdin.on("data", teeIn);
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", teeOut);

function summary() {
  emit(""); emit(bold("── proto-sniff summary ──"));
  emit(`elapsed ${((Date.now()-t0)/1000).toFixed(1)}s  turns ${stats.turns}  cost $${stats.cost.toFixed(4)}` +
       (stats.durations.length ? `  avg turn ${Math.round(stats.durations.reduce((a,b)=>a+b,0)/stats.durations.length)}ms` : ""));
  const tools = Object.entries(stats.tools);
  if (tools.length) emit("tools: " + tools.map(([n,s]) => `${n}×${s.req}`).join("  "));
  emit("frames by type:");
  [...counts.entries()].sort((a,b)=>b[1]-a[1]).forEach(([k,n]) => emit(`  ${String(n).padStart(5)}  ${k}`));
}
child.on("exit", (code, sig) => { summary(); process.exit(code ?? (sig ? 1 : 0)); });
process.on("SIGINT", () => { try { child.kill("SIGINT"); } catch {} });
