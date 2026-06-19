// auto-vsc-bridge — a local automation bridge into a single VS Code window.
//
// Why this exists: an external process (a Claude Code session in WSL, an MCP
// server, a script) cannot trigger arbitrary VS Code commands. The CLI
// `--open-url` flag is boolean — a `vscode://` argument falls through as a file
// path — and the only programmatic URI route the Claude extension registers
// (`/open`) opens a panel in the *current* window with unreliable delivery.
//
// Inside an extension host, however, `vscode.commands.executeCommand(...)` has
// the full command surface. This extension runs in every window's extension
// host, opens an authenticated localhost HTTP endpoint, and advertises it via a
// lockfile so any local automation can reach a *specific* window and drive it.
//
// Window identity (the hard part): a Claude session has NO env var binding it to
// a window, and the Claude IDE lockfiles (`~/.claude/ide/<port>.lock`) all carry
// the shared `server-main` pid, so they only disambiguate windows by workspace
// folder (ambiguous when two windows share a folder). The robust key is the
// EXTENSION HOST pid, which is unique per window. This extension's `process.pid`
// IS that pid, and a session can find its own by walking its process ancestry to
// the first `--type=extensionHost` ancestor, then matching `exthostPid` here.

const vscode = require("vscode");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const cp = require("child_process");

const LOCK_DIR = path.join(os.homedir(), ".claude", "auto-vsc-bridge");

let server = null;
let lockPath = null;
let output = null;
let state = null; // { token, windowId, exthostPid, port }

function log(msg) {
  if (output) output.appendLine(`[${new Date().toISOString()}] ${msg}`);
}

function workspaceFolders() {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

// Remove lockfiles whose owning extension host is gone (crash / stale).
function sweepStaleLocks() {
  try {
    for (const name of fs.readdirSync(LOCK_DIR)) {
      if (!name.endsWith(".lock")) continue;
      const p = path.join(LOCK_DIR, name);
      try {
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        if (typeof data.exthostPid === "number") {
          try {
            process.kill(data.exthostPid, 0); // throws if dead
          } catch (e) {
            if (e && e.code === "ESRCH") fs.unlinkSync(p);
          }
        }
      } catch {
        /* ignore unreadable lock */
      }
    }
  } catch {
    /* dir may not exist yet */
  }
}

function writeLock() {
  if (!state) return;
  try {
    fs.mkdirSync(LOCK_DIR, { recursive: true, mode: 0o700 });
    lockPath = path.join(LOCK_DIR, `${state.port}.lock`);
    const payload = {
      port: state.port,
      token: state.token,
      windowId: state.windowId,
      exthostPid: state.exthostPid,
      workspaceFolders: workspaceFolders(),
      ideName: vscode.env.appName,
      remoteName: vscode.env.remoteName || null,
      focused: vscode.window.state.focused,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${lockPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, lockPath); // atomic
  } catch (e) {
    log(`writeLock error: ${e && e.stack ? e.stack : e}`);
  }
}

function cleanup() {
  try {
    if (lockPath && fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {
    /* ignore */
  }
  try {
    if (server) server.close();
  } catch {
    /* ignore */
  }
  unpatchSpawn(); // restore child_process.spawn (X13 lifecycle)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > 8 * 1024 * 1024) {
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}

function jsonSafe(v) {
  try {
    JSON.stringify(v);
    return v;
  } catch {
    return String(v);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- Fine-grained send via direct stdin injection -------------------------
// The Claude extension spawns each session as `claude --input-format stream-json`
// through a call-time child_process.spawn whose stdin is a pipe. We run in the
// SAME Node process, so we monkey-patch spawn — DEFENSIVELY: always passthrough,
// only *observe* the claude session subprocess — to grab that stdin and write the
// exact stream-json user message the webview itself would send. The native UI
// reflects it because the subprocess runs with --replay-user-messages.
const capturedSessions = []; // { child, pid, cwd, spawnedAt, exited, hasReplay, argv }
const MAX_CAPTURED = 200;
let spawnPatched = false;
let origSpawn = null;
let installedWrapper = null;

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function patchSpawn() {
  if (spawnPatched) return;
  try {
    origSpawn = cp.spawn;
    if (origSpawn && origSpawn.__avbPatched) {
      spawnPatched = true; // already wrapped (avoid double-wrap on reload)
      return;
    }
    const wrapper = function (command, args) {
      const child = origSpawn.apply(this, arguments);
      try {
        const cmd = String(command || "");
        const argStr = Array.isArray(args) ? args.join(" ") : "";
        if (cmd.includes("native-binary/claude") && argStr.includes("--input-format")) {
          const opts = (arguments.length > 2 && arguments[2]) || {};
          const rec = {
            child,
            pid: child.pid,
            cwd: opts.cwd ? realpathSafe(opts.cwd) : null,
            spawnedAt: Date.now(),
            exited: false,
            hasReplay: argStr.includes("--replay-user-messages"),
            argv: argStr,
          };
          capturedSessions.push(rec);
          while (capturedSessions.length > MAX_CAPTURED) capturedSessions.shift();
          child.once("exit", () => {
            rec.exited = true;
            rec.child = null; // release the subprocess handle for GC
          });
          log(`captured claude pid=${child.pid} cwd=${rec.cwd} replay=${rec.hasReplay}`);
        }
      } catch {
        /* never break spawn for any extension in this host */
      }
      return child;
    };
    wrapper.__avbPatched = true;
    installedWrapper = wrapper;
    cp.spawn = wrapper;
    spawnPatched = true;
    log("child_process.spawn patched for session capture");
  } catch (e) {
    log(`patchSpawn error: ${e && e.message ? e.message : e}`);
  }
}

function unpatchSpawn() {
  try {
    // Only restore if WE are still the current spawn — never clobber a foreign
    // wrapper that was installed on top of ours.
    if (cp.spawn === installedWrapper && origSpawn) cp.spawn = origSpawn;
  } catch {
    /* ignore */
  }
  spawnPatched = false;
}

// Is our spawn-capture patch actually installed in this host? (capability probe)
function captureCapable() {
  return !!(spawnPatched && cp.spawn && cp.spawn.__avbPatched === true);
}

// Serialize spawn+capture critical sections so two concurrent spawns never share
// a capture window and cross-inject.
let spawnChain = Promise.resolve();
function serializeSpawn(fn) {
  const run = spawnChain.then(fn, fn);
  spawnChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

// Find THE claude subprocess our editor.open just triggered: spawned at/after
// `sinceMs`, with cwd matching this window. FAILS LOUDLY on ambiguity (>1
// candidate) rather than guessing — guessing could inject into a human's live
// session. Requires the single candidate to remain stable across two consecutive
// polls (a settle window) so a same-cwd spawn arriving a beat later is caught.
async function waitForCapture(sinceMs, cwd, timeoutMs) {
  const target = cwd ? realpathSafe(cwd) : null;
  const start = Date.now();
  let stable = null;
  let stableCount = 0;
  const candidates = () =>
    capturedSessions.filter(
      (r) =>
        r.spawnedAt >= sinceMs &&
        !r.exited &&
        (!target ? false : r.cwd === target), // cwd must match (fail-closed)
    );
  while (Date.now() - start < timeoutMs) {
    const cands = candidates();
    if (cands.length > 1) return { error: "capture_ambiguous", count: cands.length };
    if (cands.length === 1) {
      if (stable === cands[0]) {
        if (++stableCount >= 2) return { rec: cands[0] }; // settled
      } else {
        stable = cands[0];
        stableCount = 1;
      }
    } else {
      stable = null;
      stableCount = 0;
    }
    await sleep(150);
  }
  return { error: "capture_timeout" };
}

// Write the exact stream-json user message to the session subprocess stdin.
// (The Claude SDK re-stamps its own uuid in the transcript, so we don't rely on
// the injected uuid for confirmation — the oracle scopes by cwd + content.)
function injectUserMessage(rec, text) {
  const msg = {
    type: "user",
    uuid: crypto.randomUUID(),
    session_id: "",
    parent_tool_use_id: null,
    message: { role: "user", content: text },
  };
  const line = JSON.stringify(msg) + "\n";
  return new Promise((resolve, reject) => {
    try {
      if (!rec.child || !rec.child.stdin || rec.child.stdin.destroyed)
        return reject(new Error("subprocess stdin unavailable"));
      rec.child.stdin.write(line, (err) => (err ? reject(err) : resolve(true)));
    } catch (e) {
      reject(e);
    }
  });
}

// The Claude native tab only PRE-FILLS an injected prompt (its webview calls
// setInputText, never submit). To actually send, we synthesize an Enter into the
// foreground window. The VS Code UI renderer is a Windows Electron process, so we
// reach it via `powershell.exe` SendKeys. Requires: the target VS Code window is
// the foreground OS window AND the Claude input has focus (claude-vscode.focus).
function pressEnter() {
  return new Promise((resolve) => {
    const ps =
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')";
    cp.execFile(
      "powershell.exe",
      ["-NoProfile", "-Command", ps],
      { timeout: 5000 },
      (err) => {
        if (err) log(`pressEnter error: ${err && err.message ? err.message : err}`);
        resolve(!err);
      },
    );
  });
}

// Event-driven readiness: resolve when a Claude webview tab exists (or already
// does), instead of a blind sleep. Returns true if seen, false on timeout.
function waitForClaudeTab(timeoutMs) {
  const isClaude = (tab) => {
    const i = tab && tab.input;
    return !!(i && i.viewType && String(i.viewType).includes("claudeVSCodePanel"));
  };
  const anyClaude = () =>
    vscode.window.tabGroups.all.flatMap((g) => g.tabs).some(isClaude);
  if (anyClaude()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { sub.dispose(); } catch { /* ignore */ }
      clearTimeout(timer);
      resolve(v);
    };
    const sub = vscode.window.tabGroups.onDidChangeTabs((e) => {
      const opened = (e.opened || []).some(isClaude);
      const changed = (e.changed || []).some(isClaude);
      if (opened || changed || anyClaude()) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

// Session transcripts (one jsonl per session) are written under
// ~/.claude/projects/<encoded-cwd>/. A session's jsonl is created when its first
// message is sent — so it doubles as the send-confirmation oracle.
function recentSessionFiles(sinceMs) {
  const base = path.join(os.homedir(), ".claude", "projects");
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch { return out; }
  for (const d of dirs) {
    const pd = path.join(base, d);
    let files = [];
    try { files = fs.readdirSync(pd); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const fp = path.join(pd, f);
      try {
        if (fs.statSync(fp).mtimeMs >= sinceMs)
          out.push({ file: fp, sessionId: f.replace(/\.jsonl$/, "") });
      } catch { /* race */ }
    }
  }
  return out;
}

// Confirm the send landed: a session transcript written since `sinceMs` that
// contains the marker AND whose own recorded `cwd` field matches this window.
// Scoping by the transcript's cwd (not a project-dir-name guess, and not the
// injected uuid which the SDK re-stamps) avoids cross-session false positives.
async function findSentSession(marker, cwd, sinceMs, timeoutMs) {
  const cwdNeedles = cwd
    ? Array.from(new Set([`"cwd":"${cwd}"`, `"cwd":"${realpathSafe(cwd)}"`]))
    : null;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const s of recentSessionFiles(sinceMs)) {
      try {
        const c = fs.readFileSync(s.file, "utf8");
        if (!c.includes(marker)) continue;
        if (cwdNeedles && !cwdNeedles.some((n) => c.includes(n))) continue;
        return s;
      } catch { /* race */ }
    }
    await sleep(200);
  }
  return null;
}

// Current window cwd (= the session cwd the Claude ext will use).
function currentCwd() {
  const wf = workspaceFolders();
  return wf.length ? realpathSafe(wf[0]) : realpathSafe(os.homedir());
}

// Read a promptFile, CONFINED to the window's workspace roots — never an
// arbitrary file read as the user (that would be a new exfil primitive).
function readConfinedPromptFile(p) {
  const roots = workspaceFolders().map(realpathSafe);
  const real = realpathSafe(path.resolve(p));
  const ok = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!ok) throw new Error("promptFile must be inside the window's workspace");
  return fs.readFileSync(real, "utf8");
}

function resolvePrompt(body) {
  if (body.promptFile) return readConfinedPromptFile(body.promptFile);
  return body.prompt;
}

// Keyboard (SendKeys) delivery loop, verified via the transcript oracle. Used by
// /spawnSession and as the /spawnInject fallback. `uuid` is null here (keyboard
// path has no injected uuid; the cwd-scoped marker is the oracle key).
async function keyboardSend(marker, cwd, t0, maxAttempts) {
  await waitForClaudeTab(8000);
  let sent = false;
  let notFocused = false;
  let sessionId = null;
  let attempts = 0;
  for (attempts = 1; attempts <= maxAttempts; attempts++) {
    if (!vscode.window.state.focused) {
      notFocused = true;
      log("autoSend aborted: window not focused");
      break;
    }
    try {
      await vscode.commands.executeCommand("claude-vscode.focus");
    } catch {
      /* ignore */
    }
    await sleep(150);
    await pressEnter();
    const hit = await findSentSession(marker, cwd, t0, 1500);
    if (hit) {
      sent = true;
      sessionId = hit.sessionId;
      break;
    }
  }
  return { sent, notFocused, sessionId, attempts };
}

async function handle(req, res) {
  const send = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url, "http://127.0.0.1");

    // Auth: constant-time compare of the per-window token.
    const provided = String(req.headers["x-bridge-token"] || "");
    const expected = state.token;
    const ok =
      provided.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!ok) return send(401, { ok: false, error: "unauthorized", code: "unauthorized" });

    // GET /whoami — identity of THIS window.
    if (req.method === "GET" && url.pathname === "/whoami") {
      return send(200, {
        windowId: state.windowId,
        exthostPid: state.exthostPid,
        workspaceFolders: workspaceFolders(),
        ideName: vscode.env.appName,
        remoteName: vscode.env.remoteName || null,
        focused: vscode.window.state.focused,
        captureCapable: captureCapable(),
      });
    }

    // POST /exec {command, args?} — generic escape hatch over the command surface.
    if (req.method === "POST" && url.pathname === "/exec") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!body.command) return send(400, { error: "command required" });
      const args = Array.isArray(body.args) ? body.args : [];
      log(`/exec ${body.command} args=${JSON.stringify(args)}`);
      const result = await vscode.commands.executeCommand(body.command, ...args);
      return send(200, { ok: true, result: jsonSafe(result) });
    }

    // POST /pressEnter — synthesize an Enter into the foreground window (test hook
    // for the auto-send mechanism). Optionally focus the Claude input first.
    // Guarded: only fires when THIS window is focused, so the keystroke can't leak
    // into a different (e.g. your main) window.
    if (req.method === "POST" && url.pathname === "/pressEnter") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (!vscode.window.state.focused)
        return send(200, { ok: true, sent: false, notFocused: true });
      if (body.focus) {
        try {
          await vscode.commands.executeCommand("claude-vscode.focus");
        } catch {
          /* ignore */
        }
        await sleep(150);
      }
      const sent = await pressEnter();
      return send(200, { ok: true, sent });
    }

    // POST /spawnSession {prompt|promptFile, sessionId?, newWindow?, autoSend?}
    // Keyboard (SendKeys) delivery — fallback path. Opens a native Claude tab,
    // pre-fills, focus+Enter, verifies via transcript.
    if (req.method === "POST" && url.pathname === "/spawnSession") {
      const body = JSON.parse((await readBody(req)) || "{}");
      let prompt;
      try {
        prompt = resolvePrompt(body);
      } catch (e) {
        return send(400, { ok: false, error: String(e && e.message ? e.message : e), code: "bad_params" });
      }
      if (typeof prompt !== "string" || prompt.length === 0)
        return send(400, { ok: false, error: "prompt or promptFile required", code: "bad_params" });
      const cwd = currentCwd();
      const marker =
        (typeof body.verifyMarker === "string" && body.verifyMarker.trim()) ||
        prompt.replace(/["\\\n\r\t]+/g, " ").trim().slice(0, 40);
      log(`/spawnSession promptLen=${prompt.length} newWindow=${!!body.newWindow} autoSend=${!!body.autoSend}`);
      const t0 = Date.now();
      await vscode.commands.executeCommand(
        "claude-vscode.editor.open",
        body.sessionId || undefined,
        prompt,
      );
      if (body.newWindow)
        await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
      let r = { sent: false, notFocused: false, sessionId: null, attempts: 0 };
      if (body.autoSend) {
        const maxAttempts =
          typeof body.maxSendAttempts === "number" ? body.maxSendAttempts : 6;
        r = await keyboardSend(marker, cwd, t0, maxAttempts);
      }
      return send(200, {
        ok: true,
        status: !body.autoSend
          ? "prefilled"
          : r.sent
            ? "delivered"
            : r.notFocused
              ? "not_focused"
              : "send_failed",
        promptLen: prompt.length,
        sessionId: r.sessionId,
        attempts: r.attempts,
      });
    }

    // POST /spawnInject {prompt|promptFile, sessionId?, newWindow?}
    // Primary keyboardless delivery: open an empty Claude tab, deterministically
    // capture its session subprocess (by cwd, serialized, fail-on-ambiguity), and
    // write the prompt as stream-json to stdin. Confirmed via the cwd-scoped
    // transcript oracle. Falls back to the keyboard path if capture is unavailable.
    if (req.method === "POST" && url.pathname === "/spawnInject") {
      const body = JSON.parse((await readBody(req)) || "{}");
      let prompt;
      try {
        prompt = resolvePrompt(body);
      } catch (e) {
        return send(400, { ok: false, error: String(e && e.message ? e.message : e), code: "bad_params" });
      }
      if (typeof prompt !== "string" || prompt.length === 0)
        return send(400, { ok: false, error: "prompt or promptFile required", code: "bad_params" });
      const cwd = currentCwd();
      const marker =
        (typeof body.verifyMarker === "string" && body.verifyMarker.trim()) ||
        prompt.replace(/["\\\n\r\t]+/g, " ").trim().slice(0, 40);

      // Fallback: if the spawn-capture patch isn't active, deliver via the keyboard
      // path (pre-fill + focus + Enter) instead of failing.
      if (!captureCapable()) {
        log("/spawnInject: capture unavailable — falling back to keyboard delivery");
        const r = await serializeSpawn(async () => {
          const t0 = Date.now();
          await vscode.commands.executeCommand(
            "claude-vscode.editor.open",
            body.sessionId || undefined,
            prompt,
          );
          if (body.newWindow)
            await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
          return keyboardSend(
            marker,
            cwd,
            t0,
            typeof body.maxSendAttempts === "number" ? body.maxSendAttempts : 6,
          );
        });
        return send(200, {
          ok: true,
          via: "keyboard",
          status: r.sent ? "delivered" : r.notFocused ? "not_focused" : "send_failed",
          delivered: r.sent,
          sessionId: r.sessionId,
        });
      }

      log(`/spawnInject promptLen=${prompt.length} newWindow=${!!body.newWindow} cwd=${cwd}`);
      const result = await serializeSpawn(async () => {
        const t0 = Date.now();
        await vscode.commands.executeCommand(
          "claude-vscode.editor.open",
          body.sessionId || undefined,
          undefined, // empty tab — deliver via stdin, not pre-fill
        );
        if (body.newWindow)
          await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
        const cap = await waitForCapture(t0, cwd, 15000);
        if (cap.error)
          return { ok: true, status: cap.error, delivered: false, capturedCount: capturedSessions.length };
        const rec = cap.rec;
        // Without --replay-user-messages the message is processed but invisible in
        // the UI — refuse rather than silently deliver something the human can't see.
        if (!rec.hasReplay)
          return { ok: true, status: "replay_unavailable", delivered: false, capturedPid: rec.pid };
        await sleep(typeof body.preWriteDelayMs === "number" ? body.preWriteDelayMs : 600);
        let injectError = null;
        try {
          await injectUserMessage(rec, prompt);
        } catch (e) {
          injectError = String(e && e.message ? e.message : e);
        }
        const hit = injectError ? null : await findSentSession(marker, cwd, t0, 5000);
        return {
          ok: true,
          via: "inject",
          status: injectError ? "inject_error" : hit ? "delivered" : "sent_unverified",
          delivered: !!hit,
          injectError,
          sessionId: hit ? hit.sessionId : null,
          capturedPid: rec.pid,
          cwd: rec.cwd,
          replay: rec.hasReplay,
        };
      });
      return send(200, result);
    }

    return send(404, { error: "not found" });
  } catch (e) {
    log(`handler error: ${e && e.stack ? e.stack : e}`);
    try {
      send(500, { ok: false, error: "internal error", code: "internal" });
    } catch {
      /* ignore */
    }
  }
}

function activate(context) {
  output = vscode.window.createOutputChannel("Auto VSC Bridge");
  patchSpawn();
  sweepStaleLocks();

  state = {
    token: crypto.randomUUID(),
    windowId: crypto.randomUUID(),
    exthostPid: process.pid, // == a session's first `--type=extensionHost` ancestor
    port: 0,
  };

  server = http.createServer(handle);
  server.requestTimeout = 30000; // reap slow/slowloris requests
  server.headersTimeout = 30000;
  server.on("error", (e) => log(`server error: ${e && e.stack ? e.stack : e}`));
  server.listen(0, "127.0.0.1", () => {
    state.port = server.address().port;
    writeLock();
    log(
      `listening 127.0.0.1:${state.port} exthostPid=${state.exthostPid} windowId=${state.windowId} workspace=${JSON.stringify(workspaceFolders())}`,
    );
  });

  // Keep the lock fresh on focus change so clients can disambiguate by `focused`.
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(() => writeLock()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeLock()),
    vscode.commands.registerCommand("auto-vsc-bridge.showStatus", () => {
      vscode.window.showInformationMessage(
        `Auto VSC Bridge: 127.0.0.1:${state.port} · window ${state.windowId.slice(0, 8)} · exthost ${state.exthostPid}`,
      );
      output.show();
    }),
    { dispose: cleanup },
  );
}

function deactivate() {
  cleanup();
}

module.exports = { activate, deactivate };
