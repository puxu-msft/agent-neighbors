// scripts/lib/paths.mjs
import { mkdirSync, existsSync, realpathSync } from "node:fs";
import { join, relative, sep, dirname } from "node:path";
import { execFileSync } from "node:child_process";

// scripts/lib/config.mjs
function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? "").trim().toLowerCase() === "repo" ? "repo" : "worktree";
}

// scripts/lib/paths.mjs
var ALIAS_RE = /^[a-z0-9-]+$/;
var SID_RE = /^[A-Za-z0-9_-]+$/;
function assertAlias(alias2) {
  if (typeof alias2 !== "string" || !ALIAS_RE.test(alias2)) throw new Error(`\u975E\u6CD5\u522B\u540D\uFF08\u4EC5\u5141\u8BB8\u5C0F\u5199\u5B57\u6BCD\u6570\u5B57\u4E0E\u8FDE\u5B57\u7B26\uFF09\uFF1A${alias2}`);
  return alias2;
}
function assertSid(sid2) {
  if (typeof sid2 !== "string" || !SID_RE.test(sid2)) throw new Error(`\u975E\u6CD5 session_id\uFF1A${sid2}`);
  return sid2;
}
function envStartDir() {
  return process.env.NEIGHBORS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
function gitRoot(dir) {
  try {
    return execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim() || null;
  } catch {
    return null;
  }
}
function gitCommonRoot(dir) {
  try {
    const cd = execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    return cd ? realpathSync(dirname(cd)) : null;
  } catch {
    return null;
  }
}
function firstClaudeAlong(root, end) {
  const rel = relative(root, end);
  if (rel.startsWith("..")) return null;
  let dir = root;
  const chain = [root];
  if (rel) for (const p of rel.split(sep)) {
    dir = join(dir, p);
    chain.push(dir);
  }
  for (const d of chain) if (existsSync(join(d, ".claude"))) return d;
  return null;
}
function neighborsDirFor(startDir) {
  if (neighborsScope() === "repo") {
    const root2 = gitCommonRoot(startDir);
    if (root2) return join(root2, ".claude", "neighbors");
  }
  const root = gitRoot(startDir);
  if (root) return join(firstClaudeAlong(root, startDir) || root, ".claude", "neighbors");
  return join(startDir, ".claude", "neighbors");
}
var _cache = /* @__PURE__ */ new Map();
function neighborsDir() {
  if (process.env.NEIGHBORS_DIR) return process.env.NEIGHBORS_DIR;
  const start = envStartDir();
  const key = `${neighborsScope()}|${start}`;
  if (!_cache.has(key)) _cache.set(key, neighborsDirFor(start));
  return _cache.get(key);
}
function broadcastDir() {
  return join(neighborsDir(), "broadcast");
}
function inboxDir(alias2) {
  return join(neighborsDir(), "inbox", assertAlias(alias2));
}
function inboxCur(alias2) {
  return join(inboxDir(alias2), "cur");
}
function statusFile(alias2) {
  return join(neighborsDir(), "status", `${assertAlias(alias2)}.json`);
}
function selfFile(sid2) {
  return join(neighborsDir(), ".self", `${assertSid(sid2)}.json`);
}
function cursorFile(sid2) {
  return join(neighborsDir(), ".cursors", `${assertSid(sid2)}.json`);
}
function contFile(sid2) {
  return join(neighborsDir(), ".cursors", `${assertSid(sid2)}.cont.json`);
}

// scripts/lib/store.mjs
import { writeFileSync, renameSync, readFileSync, readdirSync, mkdirSync as mkdirSync2 } from "node:fs";
import { join as join2, dirname as dirname2 } from "node:path";
function atomicWriteJson(file, obj) {
  mkdirSync2(dirname2(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj));
  renameSync(tmp, file);
}
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
function maxId(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let m = null;
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const id = n.slice(0, -5);
    if (m === null || id > m) m = id;
  }
  return m;
}

// scripts/lib/cursor.mjs
function readCursor(sid2) {
  const c = readJson(cursorFile(sid2));
  return { broadcast: c?.broadcast ?? null };
}
function writeCursor(sid2, cursor) {
  atomicWriteJson(cursorFile(sid2), { broadcast: cursor.broadcast ?? null });
}

// scripts/lib/identity.mjs
import { randomInt } from "node:crypto";

// scripts/lib/aliases.mjs
var ADJECTIVES = ["amber", "jade", "crimson", "azure", "silver", "golden", "violet", "coral", "ivory", "cobalt", "olive", "scarlet", "teal", "maroon", "indigo", "hazel"];
var ANIMALS = ["fox", "owl", "wolf", "hawk", "lynx", "otter", "raven", "bear", "heron", "puma", "crane", "mole", "finch", "stoat", "ibis", "vole"];

// scripts/lib/identity.mjs
function generateAlias(existing) {
  const used = new Set(existing);
  for (let i = 0; i < 64; i++) {
    const base = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${ANIMALS[randomInt(ANIMALS.length)]}`;
    if (!used.has(base)) return base;
    for (let n = 2; n < 100; n++) {
      const c = `${base}-${n}`;
      if (!used.has(c)) return c;
    }
  }
  return `${ADJECTIVES[0]}-${ANIMALS[randomInt(ANIMALS.length)]}-${randomInt(1e5)}`;
}
function writeSelf(sid2, alias2) {
  atomicWriteJson(selfFile(sid2), { alias: alias2, session_id: sid2, ts: (/* @__PURE__ */ new Date()).toISOString() });
}
function readSelf(sid2) {
  return readJson(selfFile(sid2));
}

// scripts/lib/sessions.mjs
import { readdirSync as readdirSync2, readFileSync as readFileSync2 } from "node:fs";
import { join as join3 } from "node:path";
import { homedir } from "node:os";
function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join3(homedir(), ".claude");
}
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
function scanRegistry() {
  const dir = join3(claudeConfigDir(), "sessions");
  let names;
  try {
    names = readdirSync2(dir);
  } catch {
    return { active: [], jsonFiles: 0, shaped: 0 };
  }
  const active = [];
  let jsonFiles = 0;
  let shaped = 0;
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    jsonFiles++;
    let rec;
    try {
      rec = JSON.parse(readFileSync2(join3(dir, n), "utf8"));
    } catch {
      continue;
    }
    if (!rec || !rec.sessionId || typeof rec.pid !== "number") continue;
    shaped++;
    if (!isAlive(rec.pid)) continue;
    active.push({ pid: rec.pid, sessionId: rec.sessionId, cwd: rec.cwd });
  }
  return { active, jsonFiles, shaped };
}
function activeSessions() {
  return scanRegistry().active;
}
function onlineAliases() {
  const ours = neighborsDir();
  const out = [];
  for (const s of activeSessions()) {
    if (!s.cwd) continue;
    let nd;
    try {
      nd = neighborsDirFor(s.cwd);
    } catch {
      continue;
    }
    if (nd !== ours) continue;
    const self = readJson(selfFile(s.sessionId));
    if (self?.alias) out.push({ alias: self.alias, sid: s.sessionId, joinedAt: self.ts });
  }
  return out;
}

// scripts/lib/stdin.mjs
function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (c) => {
      data += c;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

// scripts/lib/gc.mjs
import { readdirSync as readdirSync3, unlinkSync, statSync, rmSync } from "node:fs";
import { join as join4 } from "node:path";
var CUR_RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
var DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1e3;
function gcBroadcast() {
  const actives = onlineAliases();
  if (actives.length === 0) return;
  let watermark = null;
  for (const a of actives) {
    const c = readCursor(a.sid).broadcast;
    if (c === null) return;
    if (watermark === null || c < watermark) watermark = c;
  }
  if (watermark === null) return;
  let names;
  try {
    names = readdirSync3(broadcastDir());
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    if (n.slice(0, -5) <= watermark) {
      try {
        unlinkSync(join4(broadcastDir(), n));
      } catch {
      }
    }
  }
}
function gcInboxCur(now = Date.now(), retentionMs = CUR_RETENTION_MS) {
  let aliases;
  try {
    aliases = readdirSync3(join4(neighborsDir(), "inbox"));
  } catch {
    return;
  }
  for (const alias2 of aliases) {
    let dir;
    try {
      dir = inboxCur(alias2);
    } catch {
      continue;
    }
    let files;
    try {
      files = readdirSync3(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const p = join4(dir, f);
      try {
        if (now - statSync(p).mtimeMs > retentionMs) unlinkSync(p);
      } catch {
      }
    }
  }
}
function gcDeadSessions(now = Date.now(), retentionMs = DEAD_SESSION_RETENTION_MS, currentSid = null) {
  const active = activeSessions();
  if (active.length === 0) return;
  const activeSids = new Set(active.map((s) => s.sessionId));
  const activeAliases = new Set(onlineAliases().map((o) => o.alias));
  let names;
  try {
    names = readdirSync3(join4(neighborsDir(), ".self"));
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const sid2 = n.slice(0, -5);
    if (sid2 === currentSid) continue;
    if (activeSids.has(sid2)) continue;
    let sf, st;
    try {
      sf = selfFile(sid2);
      st = statSync(sf);
    } catch {
      continue;
    }
    if (now - st.mtimeMs <= retentionMs) continue;
    const alias2 = readJson(sf)?.alias;
    for (const f of [sf, cursorFile(sid2), contFile(sid2)]) {
      try {
        unlinkSync(f);
      } catch {
      }
    }
    if (alias2 && !activeAliases.has(alias2)) {
      try {
        unlinkSync(statusFile(alias2));
      } catch {
      }
      try {
        rmSync(inboxDir(alias2), { recursive: true, force: true });
      } catch {
      }
    }
  }
}
function gc(now = Date.now(), currentSid = null) {
  try {
    gcDeadSessions(now, void 0, currentSid);
  } catch {
  }
  try {
    gcBroadcast();
  } catch {
  }
  try {
    gcInboxCur(now);
  } catch {
  }
}

// scripts/on-session-start.mjs
var input = JSON.parse(await readStdin() || "{}");
var sid = input.session_id;
if (!sid) process.exit(0);
var alias = readSelf(sid)?.alias;
if (!alias) {
  alias = generateAlias(onlineAliases().map((o) => o.alias));
  const maxB = maxId(broadcastDir());
  if (maxB !== null) writeCursor(sid, { broadcast: maxB });
}
writeSelf(sid, alias);
try {
  gc(Date.now(), sid);
} catch {
}
var ctx = `\u4F60\u662F\u90BB\u5C45 **${alias}**\uFF08\u540C\u9879\u76EE\u8DE8\u4F1A\u8BDD\u6D88\u606F\uFF09\u3002\u53EF\u7528 MCP \u5DE5\u5177\uFF1A\`list\` \u67E5\u770B\u5728\u7EBF\u90BB\u5C45\u53CA\u5176\u5F53\u524D\u4EFB\u52A1\uFF1B\`send\` \u53D1\u9001\u6D88\u606F\uFF08\`to\` \u586B "broadcast" \u6216\u67D0\u90BB\u5C45\u522B\u540D\uFF0C\`from\` \u5FC5\u987B\u586B "${alias}"\uFF09\uFF1B\`status\` \u66F4\u65B0\u4F60\u6B63\u5728\u505A\u4EC0\u4E48\u2014\u2014\u4EFB\u52A1\u8F6C\u5411\u3001\u5B8C\u6210\u3001\u4EA4\u63A5\u6216\u4E0B\u7EBF\u65F6\u8BF7\u8BDA\u5B9E\u6539\u5B83\uFF0C\u522B\u7ED9\u90BB\u5C45\u7559\u8FC7\u65F6\u7684"\u8FDB\u884C\u4E2D"\u3002\u6536\u5230\u7684\u90BB\u5C45\u6D88\u606F\u4F1A\u5728\u4F60\u5DE5\u4F5C\u8FC7\u7A0B\u4E2D\u81EA\u52A8\u6CE8\u5165\u3002\u6CE8\u610F\uFF1A\u4EC5\u5728\u6D88\u606F\u786E\u5B9E\u9700\u8981\u4F60\u884C\u52A8\u6216\u56DE\u5E94\u65F6\u624D\u56DE\u590D\uFF1B\u65E0\u9700\u5904\u7406\u7684\u6D88\u606F\u4E0D\u8981\u56DE\u4FE1\uFF0C\u4EE5\u514D\u65E0\u610F\u4E49\u5F80\u8FD4\u3002`;
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }));
