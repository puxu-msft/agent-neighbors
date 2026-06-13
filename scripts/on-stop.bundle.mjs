// scripts/lib/paths.mjs
import { mkdirSync, existsSync, realpathSync } from "node:fs";
import { join, relative, sep, dirname } from "node:path";
import { execFileSync } from "node:child_process";

// scripts/lib/config.mjs
function continuationCap() {
  const n = parseInt(process.env.CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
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
function inboxNew(alias2) {
  return join(inboxDir(alias2), "new");
}
function inboxCur(alias2) {
  return join(inboxDir(alias2), "cur");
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
function listMessages(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names.filter((x) => x.endsWith(".json")).sort()) {
    try {
      out.push(JSON.parse(readFileSync(join2(dir, n), "utf8")));
    } catch {
    }
  }
  return out;
}
function moveMessage(fromDir, toDir, id) {
  const name = `${id}.json`;
  try {
    mkdirSync2(toDir, { recursive: true });
    renameSync(join2(fromDir, name), join2(toDir, name));
    return true;
  } catch {
    return false;
  }
}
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
function shortRef(id) {
  return typeof id === "string" && id.length > 6 ? id.slice(-6) : id ?? "";
}

// scripts/lib/identity.mjs
function readSelf(sid2) {
  return readJson(selfFile(sid2));
}
function aliasForSession(sid2) {
  return readSelf(sid2)?.alias ?? null;
}

// scripts/lib/cursor.mjs
function readCursor(sid2) {
  const c = readJson(cursorFile(sid2));
  return { broadcast: c?.broadcast ?? null };
}
function writeCursor(sid2, cursor) {
  atomicWriteJson(cursorFile(sid2), { broadcast: cursor.broadcast ?? null });
}

// scripts/lib/deliver.mjs
var REMINDER = "\uFF08\u4EC5\u5728\u6D88\u606F\u786E\u5B9E\u9700\u8981\u4F60\u884C\u52A8\u6216\u56DE\u5E94\u65F6\u624D\u5904\u7406/\u56DE\u590D\uFF1B\u65E0\u9700\u5904\u7406\u5219\u7EE7\u7EED\u624B\u5934\u5DE5\u4F5C\uFF0C\u4E0D\u8981\u4E3A\u4E86\u56DE\u590D\u800C\u56DE\u590D\u3002\uFF09";
function collectUnread(sid2, alias2) {
  const cur = readCursor(sid2);
  const bMsgs = [];
  let maxB = cur.broadcast;
  for (const m of listMessages(broadcastDir())) {
    if (!m.id) continue;
    if (maxB === null || m.id > maxB) maxB = m.id;
    if ((cur.broadcast === null || m.id > cur.broadcast) && m.from !== alias2) bMsgs.push(m);
  }
  const iMsgs = [];
  const inboxIds = [];
  for (const m of listMessages(inboxNew(alias2))) {
    if (!m.id || m.from === alias2) continue;
    iMsgs.push(m);
    inboxIds.push(m.id);
  }
  const messages2 = [...bMsgs, ...iMsgs].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  function commit2() {
    const persisted = readCursor(sid2).broadcast;
    const broadcast = persisted === null || maxB !== null && maxB > persisted ? maxB : persisted;
    writeCursor(sid2, { broadcast });
    for (const id of inboxIds) moveMessage(inboxNew(alias2), inboxCur(alias2), id);
  }
  return { messages: messages2, commit: commit2 };
}
function formatMessages(messages2) {
  const lines = messages2.map((m) => {
    const reply = m.reply_to ? ` \u21A9#${shortRef(m.reply_to)}` : "";
    return `[#${shortRef(m.id)} ${m.from}\u2192${m.to === "broadcast" ? "\u5E7F\u64AD" : "\u4F60"}${reply}] ${m.body}`;
  });
  return `\u{1F4E8} \u6765\u81EA\u90BB\u5C45\u7684\u65B0\u6D88\u606F\uFF1A
${lines.join("\n")}
${REMINDER}`;
}

// scripts/lib/contchain.mjs
function readChain(sid2) {
  return readJson(contFile(sid2))?.chain ?? 0;
}
function bumpChain(sid2) {
  atomicWriteJson(contFile(sid2), { chain: readChain(sid2) + 1 });
}
function resetChain(sid2) {
  atomicWriteJson(contFile(sid2), { chain: 0 });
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

// scripts/on-stop.mjs
var input = JSON.parse(await readStdin() || "{}");
var sid = input.session_id;
if (!sid) process.exit(0);
var alias = aliasForSession(sid);
if (!alias) process.exit(0);
var { messages, commit } = collectUnread(sid, alias);
if (messages.length === 0) {
  resetChain(sid);
  process.exit(0);
}
var cap = continuationCap();
if (cap > 0 && readChain(sid) >= cap) {
  resetChain(sid);
  process.exit(0);
}
commit();
bumpChain(sid);
var reason = `${formatMessages(messages)}
\u4EE5\u4E0A\u90BB\u5C45\u6D88\u606F\u9700\u8981\u4F60\u5173\u6CE8\uFF1B\u82E5\u786E\u5B9E\u9700\u8981\u884C\u52A8\u6216\u56DE\u5E94\u5219\u5904\u7406\uFF0C\u82E5\u65E0\u9700\u56DE\u5E94\u5219\u53EF\u76F4\u63A5\u7ED3\u675F\uFF0C\u4E0D\u8981\u4E3A\u4E86\u56DE\u590D\u800C\u56DE\u590D\u3002`;
process.stdout.write(JSON.stringify({ decision: "block", reason }));
