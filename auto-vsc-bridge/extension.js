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
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > 64 * 1024 * 1024) reject(new Error("body too large"));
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
const capturedSessions = []; // { child, pid, cwd, spawnedAt, exited }
let spawnPatched = false;
function patchSpawn() {
  if (spawnPatched) return;
  try {
    const orig = cp.spawn;
    cp.spawn = function (command, args) {
      const child = orig.apply(this, arguments);
      try {
        const cmd = String(command || "");
        const argStr = Array.isArray(args) ? args.join(" ") : "";
        if (cmd.includes("native-binary/claude") && argStr.includes("--input-format")) {
          const opts = arguments[2] || {};
          const rec = {
            child,
            pid: child.pid,
            cwd: opts.cwd || null,
            spawnedAt: Date.now(),
            exited: false,
          };
          capturedSessions.push(rec);
          child.once("exit", () => {
            rec.exited = true;
          });
          log(`captured claude subprocess pid=${child.pid} cwd=${rec.cwd}`);
        }
      } catch {
        /* never break spawn for any extension in this host */
      }
      return child;
    };
    spawnPatched = true;
    log("child_process.spawn patched for session capture");
  } catch (e) {
    log(`patchSpawn error: ${e && e.message ? e.message : e}`);
  }
}

// Wait for a claude subprocess captured at/after `sinceMs` (the one our
// editor.open just triggered).
async function waitForCapture(sinceMs, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (let i = capturedSessions.length - 1; i >= 0; i--) {
      const r = capturedSessions[i];
      if (r.spawnedAt >= sinceMs && !r.exited) return r;
    }
    await sleep(150);
  }
  return null;
}

// Write the exact stream-json user message to the session subprocess stdin.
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

// The message is confirmed sent iff a session jsonl written since t0 contains the
// marker. Returns {file, sessionId} or null after timeout.
async function findSentSession(marker, sinceMs, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const s of recentSessionFiles(sinceMs)) {
      try {
        if (fs.readFileSync(s.file, "utf8").includes(marker)) return s;
      } catch { /* race */ }
    }
    await sleep(200);
  }
  return null;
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
    if (!ok) return send(401, { error: "unauthorized" });

    // GET /whoami — identity of THIS window.
    if (req.method === "GET" && url.pathname === "/whoami") {
      return send(200, {
        windowId: state.windowId,
        exthostPid: state.exthostPid,
        workspaceFolders: workspaceFolders(),
        ideName: vscode.env.appName,
        remoteName: vscode.env.remoteName || null,
        focused: vscode.window.state.focused,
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

    // POST /spawnSession {prompt|promptFile, sessionId?, newWindow?, autoSend?, sendDelayMs?}
    // open a native Claude Code tab with an initial prompt (N route), optionally
    // submitting it via focus + injected Enter.
    if (req.method === "POST" && url.pathname === "/spawnSession") {
      const body = JSON.parse((await readBody(req)) || "{}");
      let prompt = body.prompt;
      if (body.promptFile) prompt = fs.readFileSync(body.promptFile, "utf8");
      if (typeof prompt !== "string" || prompt.length === 0)
        return send(400, { error: "prompt or promptFile required" });
      const autoSend = !!body.autoSend;
      // Marker used to confirm the send landed in a transcript. Default to a clean
      // slice of the prompt (strip chars that get JSON-escaped in the jsonl).
      const marker =
        (typeof body.verifyMarker === "string" && body.verifyMarker.trim()) ||
        prompt.replace(/["\\\n\r\t]+/g, " ").trim().slice(0, 40);
      log(
        `/spawnSession promptLen=${prompt.length} newWindow=${!!body.newWindow} autoSend=${autoSend}`,
      );
      const t0 = Date.now();
      await vscode.commands.executeCommand(
        "claude-vscode.editor.open",
        body.sessionId || undefined,
        prompt,
      );
      if (body.newWindow)
        await vscode.commands.executeCommand(
          "workbench.action.moveEditorToNewWindow",
        );

      let sent = false;
      let notFocused = false;
      let sessionId = null;
      let attempts = 0;
      if (autoSend) {
        // 1) Readiness: wait for the Claude tab to exist (event, not a timer).
        await waitForClaudeTab(8000);
        // 2) Verified send loop: focus + Enter, then confirm via the transcript
        //    oracle. An Enter fired before the webview pre-filled is a harmless
        //    no-op (empty input doesn't submit) and simply retries.
        const maxAttempts =
          typeof body.maxSendAttempts === "number" ? body.maxSendAttempts : 6;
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
          const hit = await findSentSession(marker, t0, 1500);
          if (hit) {
            sent = true;
            sessionId = hit.sessionId;
            break;
          }
        }
      }
      return send(200, {
        ok: true,
        promptLen: prompt.length,
        autoSend,
        sent,
        notFocused,
        sessionId,
        attempts,
      });
    }

    // POST /spawnInject {prompt|promptFile, sessionId?, newWindow?, verifyMarker?}
    // Fine-grained send: open an empty Claude tab, capture its session subprocess,
    // and write the prompt as stream-json straight to stdin. No keyboard, no
    // foreground required.
    if (req.method === "POST" && url.pathname === "/spawnInject") {
      const body = JSON.parse((await readBody(req)) || "{}");
      let prompt = body.prompt;
      if (body.promptFile) prompt = fs.readFileSync(body.promptFile, "utf8");
      if (typeof prompt !== "string" || prompt.length === 0)
        return send(400, { error: "prompt or promptFile required" });
      const marker =
        (typeof body.verifyMarker === "string" && body.verifyMarker.trim()) ||
        prompt.replace(/["\\\n\r\t]+/g, " ").trim().slice(0, 40);
      log(`/spawnInject promptLen=${prompt.length} newWindow=${!!body.newWindow}`);
      const t0 = Date.now();
      await vscode.commands.executeCommand(
        "claude-vscode.editor.open",
        body.sessionId || undefined,
        undefined, // empty tab — we deliver via stdin, not pre-fill
      );
      if (body.newWindow)
        await vscode.commands.executeCommand(
          "workbench.action.moveEditorToNewWindow",
        );
      const rec = await waitForCapture(t0, 15000);
      if (!rec)
        return send(200, {
          ok: false,
          error: "no session subprocess captured (spawn patch may have missed it)",
          capturedCount: capturedSessions.length,
        });
      await sleep(typeof body.preWriteDelayMs === "number" ? body.preWriteDelayMs : 600);
      let injected = false;
      let injectError = null;
      try {
        injected = await injectUserMessage(rec, prompt);
      } catch (e) {
        injectError = String(e && e.message ? e.message : e);
      }
      const hit = injected ? await findSentSession(marker, t0, 5000) : null;
      return send(200, {
        ok: true,
        injected,
        injectError,
        sent: !!hit,
        sessionId: hit ? hit.sessionId : null,
        capturedPid: rec.pid,
        cwd: rec.cwd,
      });
    }

    return send(404, { error: "not found" });
  } catch (e) {
    log(`handler error: ${e && e.stack ? e.stack : e}`);
    try {
      send(500, { error: String(e && e.stack ? e.stack : e) });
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
