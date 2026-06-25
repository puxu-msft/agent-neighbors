# MA Local Backend — Implementation Plan

> **Historical record.** This is the original implementation plan, executed as written. Paths below
> say `ccm-3rd/` — the experiment's original directory, since moved to `claude-remote-3rd/sessions/`. The plan
> is kept verbatim as the build record; substitute `claude-remote-3rd/sessions/` for `ccm-3rd/` when reading.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local Bun HTTP server that speaks the Anthropic managed-agents `/v1/sessions` wire protocol well enough for an official-SDK / raw-HTTP client to drive one full agent turn, backed by a persistent local `claude` stream-json subprocess.

**Architecture:** Pure translation layer (`claude` stream-json ↔ MA events) + in-memory store + per-session child-process manager + Bun.serve router with SSE. Spawn is **injected** so tests run against a deterministic `fake-claude` stub; a separate live test exercises real `claude`.

**Tech Stack:** Bun, TypeScript, `bun test`, `Bun.serve`, `Bun.spawn`. No web framework, no third-party deps.

**Spec:** `ccm-3rd/docs/2026-06-24-ma-local-backend-design.md` (read it first).

---

## File Structure

```
ccm-3rd/
  package.json                 # bun project, type:module, test script
  tsconfig.json
  src/
    types.ts                   # shared object + event types
    ids.ts                     # prefixed id generator (injectable salt/counter)
    translate.ts               # claudeToMa + maToClaudeStdin (pure)
    sse.ts                     # SSE framing + heartbeat (pure)
    store.ts                   # in-memory agents/envs/sessions + event log
    session.ts                 # per-session child lifecycle + event emit
    server.ts                  # Bun.serve router + SSE wiring
    main.ts                    # entrypoint: build store+server, listen
  test/
    fixtures/
      fake-claude.mjs          # stub: reads stdin stream-json, emits assistant+result
      captured-assistant.json  # one real captured `assistant` line (from refs)
      captured-result.json     # one real captured `result` line (from refs)
    ids.test.ts
    translate.test.ts
    sse.test.ts
    store.test.ts
    session.test.ts
    turn.e2e.test.ts           # raw-HTTP full turn against fake-claude
    live.smoke.test.ts         # real `claude` (skippable; CCM_LIVE=1 to run)
```

**Decomposition rationale:** `translate.ts` and `sse.ts` are pure and carry the protocol-fidelity risk → isolated + heavily unit-tested. `session.ts` owns the only side-effecting resource (the child) behind an injected `spawn`. `server.ts` is thin routing. `refs/` is git-ignored, so the captured fixtures are **copied** into `test/fixtures/` (committed).

---

## Task 1: Project scaffold

**Files:**
- Create: `ccm-3rd/package.json`
- Create: `ccm-3rd/tsconfig.json`

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "ccm-3rd-ma-backend",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "bun test",
    "start": "bun run src/main.ts"
  }
}
```

- [ ] **Step 2: Create `tsconfig.json`**

```json
{
  "compilerOptions": {
    "lib": ["ESNext"],
    "module": "ESNext",
    "target": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun-types"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src", "test"]
}
```

- [ ] **Step 3: Verify bun runs tests (empty pass)**

Run: `cd ccm-3rd && bun test`
Expected: exits 0 with "0 tests" (no test files yet) — confirms bun is available.

- [ ] **Step 4: Commit**

```bash
git add -- ccm-3rd/package.json ccm-3rd/tsconfig.json
git commit -m "chore(ccm-3rd): bun + ts scaffold for MA backend"
```

---

## Task 2: Shared types

**Files:**
- Create: `ccm-3rd/src/types.ts`

- [ ] **Step 1: Write `types.ts`** (types only — exercised by later tasks' tests)

```ts
export type AgentObj = {
  type: "agent";
  id: string;
  name: string;
  model: string;
  system?: string;
  tools?: unknown[];
  version: string;
  created_at: string;
};

export type EnvObj = {
  type: "environment";
  id: string;
  name?: string;
  config: { type: "cloud" };
  created_at: string;
};

export type SessionStatus = "running" | "idle" | "rescheduling" | "terminated";

export type SessionObj = {
  type: "session";
  id: string;
  title?: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  environment_id: string;
  agent: unknown;
  resources: unknown[];
  metadata: Record<string, unknown>;
};

/** An MA event after the server stamps id + processed_at. */
export type MaEvent = { id: string; type: string; processed_at: string | null } & Record<string, unknown>;

/** An MA event before stamping (what translate.ts returns). */
export type PartialMaEvent = { type: string } & Record<string, unknown>;

/** One parsed claude stream-json line. */
export type ClaudeLine = { type: string } & Record<string, any>;

/** Inbound event the client POSTs to /events. */
export type InboundEvent = { type: string; content?: unknown } & Record<string, unknown>;
```

- [ ] **Step 2: Typecheck**

Run: `cd ccm-3rd && bunx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add -- ccm-3rd/src/types.ts
git commit -m "feat(ccm-3rd): shared MA object + event types"
```

---

## Task 3: ID generator

**Files:**
- Create: `ccm-3rd/src/ids.ts`
- Test: `ccm-3rd/test/ids.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { makeIdGen } from "../src/ids";

test("ids carry the requested prefix and are unique + monotonic", () => {
  const gen = makeIdGen("tst");
  const a = gen("agent");
  const b = gen("agent");
  expect(a.startsWith("agent_")).toBe(true);
  expect(b.startsWith("agent_")).toBe(true);
  expect(a).not.toBe(b);
});

test("each prefix maps to its wire form", () => {
  const gen = makeIdGen("tst");
  expect(gen("env").startsWith("env_")).toBe(true);
  expect(gen("session").startsWith("session_")).toBe(true);
  expect(gen("sevt").startsWith("sevt_")).toBe(true);
});

test("same salt + call order is deterministic (no Date.now/Math.random)", () => {
  const g1 = makeIdGen("fixed");
  const g2 = makeIdGen("fixed");
  expect(g1("agent")).toBe(g2("agent"));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ccm-3rd && bun test test/ids.test.ts`
Expected: FAIL — `makeIdGen` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
export type IdPrefix = "agent" | "env" | "session" | "sevt";

/** Deterministic per-salt id generator. No Date.now/Math.random (resume- and test-safe). */
export function makeIdGen(salt: string) {
  let n = 0;
  return (prefix: IdPrefix): string => {
    n += 1;
    return `${prefix}_${salt}${n.toString(36).padStart(8, "0")}`;
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/ids.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add -- ccm-3rd/src/ids.ts ccm-3rd/test/ids.test.ts
git commit -m "feat(ccm-3rd): deterministic prefixed id generator"
```

---

## Task 4: Capture fixtures (real claude lines)

**Files:**
- Create: `ccm-3rd/test/fixtures/captured-assistant.json`
- Create: `ccm-3rd/test/fixtures/captured-result.json`

These are the **verified** ground-truth shapes from `refs/.../tools/cli-proxy.out.jsonl` (refs is git-ignored, so the relevant lines are copied in and committed).

- [ ] **Step 1: Write `captured-assistant.json`**

```json
{ "type": "assistant", "message": { "content": [{ "text": "ok", "type": "text" }], "id": "msg_01BvMJmBCTMv9TNGHiZLVupf", "model": "claude-opus-4-8", "role": "assistant", "stop_reason": null, "stop_sequence": null, "type": "message" }, "session_id": "e4e6a070-b270-42b5-95e2-e5ecfa9bfab6" }
```

- [ ] **Step 2: Write `captured-result.json`**

```json
{ "type": "result", "subtype": "success", "is_error": false, "result": "ok", "stop_reason": "end_turn", "num_turns": 1, "session_id": "e4e6a070-b270-42b5-95e2-e5ecfa9bfab6", "usage": { "input_tokens": 39108, "output_tokens": 4 } }
```

- [ ] **Step 3: Commit**

```bash
git add -- ccm-3rd/test/fixtures/captured-assistant.json ccm-3rd/test/fixtures/captured-result.json
git commit -m "test(ccm-3rd): commit captured real claude stream-json lines as fixtures"
```

---

## Task 5: translate — claude stream-json → MA events

**Files:**
- Create: `ccm-3rd/src/translate.ts`
- Test: `ccm-3rd/test/translate.test.ts`

- [ ] **Step 1: Write the failing test** (oracle = documented MA vocab + real captured lines)

```ts
import { test, expect } from "bun:test";
import { claudeToMa, maToClaudeStdin } from "../src/translate";
import assistantLine from "./fixtures/captured-assistant.json";
import resultLine from "./fixtures/captured-result.json";

test("assistant text block -> agent.message with text from message.content[].text", () => {
  const out = claudeToMa(assistantLine as any);
  expect(out).toEqual([{ type: "agent.message", text: "ok" }]);
});

test("result success -> status_idle with synthesized stop_reason OBJECT (not claude's string)", () => {
  const out = claudeToMa(resultLine as any);
  expect(out).toEqual([
    { type: "session.status_idle", stop_reason: { type: "end_turn", event_ids: [] } },
  ]);
  // guard: never pass claude's bare string through
  expect((out[0] as any).stop_reason).not.toBe("end_turn");
});

test("result error -> session.error then status_terminated", () => {
  const out = claudeToMa({ type: "result", is_error: true, result: "boom" } as any);
  expect(out.map((e) => e.type)).toEqual(["session.error", "session.status_terminated"]);
});

test("system lines are structural -> no MA events", () => {
  expect(claudeToMa({ type: "system", subtype: "init" } as any)).toEqual([]);
});

test("assistant tool_use block -> agent.tool_use (unverified shape, best-effort)", () => {
  const line = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "ls" } }] } };
  expect(claudeToMa(line as any)).toEqual([
    { type: "agent.tool_use", tool_use_id: "tu_1", tool_name: "bash", input: { cmd: "ls" } },
  ]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ccm-3rd && bun test test/translate.test.ts`
Expected: FAIL — `claudeToMa` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import type { ClaudeLine, PartialMaEvent, InboundEvent } from "./types";

/** Map one claude stream-json line to zero+ MA events (pre-stamp). Pure. */
export function claudeToMa(line: ClaudeLine): PartialMaEvent[] {
  switch (line.type) {
    case "assistant": {
      const blocks: any[] = line.message?.content ?? [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "text") out.push({ type: "agent.message", text: b.text });
        else if (b.type === "tool_use")
          out.push({ type: "agent.tool_use", tool_use_id: b.id, tool_name: b.name, input: b.input });
        else if (b.type === "thinking") out.push({ type: "agent.thinking", thinking: b.thinking });
      }
      return out;
    }
    case "user": {
      const blocks: any[] = Array.isArray(line.message?.content) ? line.message.content : [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "tool_result")
          out.push({ type: "agent.tool_result", tool_use_id: b.tool_use_id, content: b.content, is_error: !!b.is_error });
      }
      return out;
    }
    case "result": {
      if (line.is_error)
        return [
          { type: "session.error", message: String(line.result ?? "error") },
          { type: "session.status_terminated" },
        ];
      // CRITICAL: synthesize an MA stop_reason OBJECT; never pass claude's bare string.
      return [{ type: "session.status_idle", stop_reason: { type: "end_turn", event_ids: [] } }];
    }
    default:
      return [];
  }
}

/** Extract plain text from MA content (string or block-array). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
  return "";
}

/** Map an inbound MA event to a claude stdin stream-json line (or null if handled out-of-band). */
export function maToClaudeStdin(event: InboundEvent): string | null {
  if (event.type === "user.message") {
    const content = textOf(event.content);
    return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
  }
  // interrupt is handled via signal in session.ts, not stdin
  return null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/translate.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add -- ccm-3rd/src/translate.ts ccm-3rd/test/translate.test.ts
git commit -m "feat(ccm-3rd): translate claude stream-json <-> MA events (pure)"
```

---

## Task 6: translate — maToClaudeStdin (inbound)

**Files:**
- Modify: `ccm-3rd/test/translate.test.ts` (add cases; impl already exists from Task 5)

- [ ] **Step 1: Add failing tests for inbound mapping**

```ts
test("user.message string content -> claude user line with bare-string content", () => {
  const line = maToClaudeStdin({ type: "user.message", content: "hi" });
  expect(line).toBe(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n");
});

test("user.message block-array content -> flattened to text string", () => {
  const line = maToClaudeStdin({ type: "user.message", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] });
  expect(line).toBe(JSON.stringify({ type: "user", message: { role: "user", content: "ab" } }) + "\n");
});

test("interrupt is handled out-of-band -> null stdin", () => {
  expect(maToClaudeStdin({ type: "interrupt" })).toBeNull();
  expect(maToClaudeStdin({ type: "user.interrupt" })).toBeNull();
});
```

- [ ] **Step 2: Run to verify pass (impl from Task 5 already covers it)**

Run: `cd ccm-3rd && bun test test/translate.test.ts`
Expected: PASS (8 tests total). If the block-array case fails, the `textOf` helper from Task 5 is the fix point.

- [ ] **Step 3: Commit**

```bash
git add -- ccm-3rd/test/translate.test.ts
git commit -m "test(ccm-3rd): cover inbound user.message + interrupt translation"
```

---

## Task 7: SSE framing

**Files:**
- Create: `ccm-3rd/src/sse.ts`
- Test: `ccm-3rd/test/sse.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { formatSse, heartbeat } from "../src/sse";

test("formatSse emits event + data lines with the dotted full type and blank-line terminator", () => {
  const frame = formatSse("session.status_idle", { type: "session.status_idle", id: "sevt_1" });
  expect(frame).toBe('event: session.status_idle\ndata: {"type":"session.status_idle","id":"sevt_1"}\n\n');
});

test("heartbeat is an SSE comment line", () => {
  expect(heartbeat()).toBe(": heartbeat\n\n");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ccm-3rd && bun test test/sse.test.ts`
Expected: FAIL — `formatSse` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
/** Frame one MA event as SSE. event: line + data: JSON + blank line.
 *  data.type and the event: line both carry the dotted full type (pin vs SDK parser — spec §6/§9.4). */
export function formatSse(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function heartbeat(): string {
  return ": heartbeat\n\n";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/sse.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -- ccm-3rd/src/sse.ts ccm-3rd/test/sse.test.ts
git commit -m "feat(ccm-3rd): SSE framing + heartbeat"
```

---

## Task 8: Store

**Files:**
- Create: `ccm-3rd/src/store.ts`
- Test: `ccm-3rd/test/store.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { Store } from "../src/store";
import type { MaEvent } from "../src/types";

test("put/get round-trips agents, envs, sessions", () => {
  const s = new Store();
  s.putAgent({ type: "agent", id: "agent_1", name: "n", model: "m", version: "1", created_at: "t" });
  expect(s.getAgent("agent_1")?.name).toBe("n");
  expect(s.getAgent("missing")).toBeUndefined();
});

test("event log appends and lists newest-last with pagination", () => {
  const s = new Store();
  const mk = (i: number): MaEvent => ({ id: `sevt_${i}`, type: "agent.message", processed_at: "t" });
  for (let i = 0; i < 5; i++) s.appendEvent("session_1", mk(i));
  expect(s.listEvents("session_1", { limit: 1000, page: 0 }).map((e) => e.id)).toEqual([
    "sevt_0", "sevt_1", "sevt_2", "sevt_3", "sevt_4",
  ]);
  expect(s.listEvents("session_1", { limit: 2, page: 1 }).map((e) => e.id)).toEqual(["sevt_2", "sevt_3"]);
  expect(s.listEvents("unknown", { limit: 10, page: 0 })).toEqual([]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ccm-3rd && bun test test/store.test.ts`
Expected: FAIL — `Store` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import type { AgentObj, EnvObj, SessionObj, MaEvent } from "./types";

export class Store {
  private agents = new Map<string, AgentObj>();
  private envs = new Map<string, EnvObj>();
  private sessions = new Map<string, SessionObj>();
  private events = new Map<string, MaEvent[]>();

  putAgent(a: AgentObj) { this.agents.set(a.id, a); }
  getAgent(id: string) { return this.agents.get(id); }
  putEnv(e: EnvObj) { this.envs.set(e.id, e); }
  getEnv(id: string) { return this.envs.get(id); }
  putSession(s: SessionObj) { this.sessions.set(s.id, s); }
  getSession(id: string) { return this.sessions.get(id); }

  appendEvent(sid: string, ev: MaEvent) {
    const log = this.events.get(sid) ?? [];
    log.push(ev);
    this.events.set(sid, log);
  }

  listEvents(sid: string, opts: { limit: number; page: number }): MaEvent[] {
    const log = this.events.get(sid) ?? [];
    const start = opts.page * opts.limit;
    return log.slice(start, start + opts.limit);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/store.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add -- ccm-3rd/src/store.ts ccm-3rd/test/store.test.ts
git commit -m "feat(ccm-3rd): in-memory store with paginated event log"
```

---

## Task 9: fake-claude stub fixture

**Files:**
- Create: `ccm-3rd/test/fixtures/fake-claude.mjs`

A deterministic stand-in for `claude --output-format stream-json --input-format stream-json`: reads stdin user lines, emits one `assistant` text line + one `result` line per message. Lets `session.ts` and the E2E test run without real claude.

- [ ] **Step 1: Write the stub**

```js
#!/usr/bin/env node
// Deterministic fake of `claude` stream-json mode for tests.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  if (!raw.trim()) return;
  let text = "ok";
  try {
    const msg = JSON.parse(raw);
    const c = msg?.message?.content;
    text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? "").join("") : "ok";
  } catch {
    return;
  }
  const assistant = {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: `echo:${text}` }], stop_reason: null, type: "message" },
  };
  const result = { type: "result", subtype: "success", is_error: false, result: `echo:${text}`, stop_reason: "end_turn" };
  process.stdout.write(JSON.stringify(assistant) + "\n");
  process.stdout.write(JSON.stringify(result) + "\n");
});
```

- [ ] **Step 2: Sanity-check the stub by hand**

Run: `cd ccm-3rd && printf '%s\n' '{"type":"user","message":{"role":"user","content":"hi"}}' | node test/fixtures/fake-claude.mjs`
Expected: two JSON lines — an `assistant` with `echo:hi` and a `result` with `stop_reason:"end_turn"`.

- [ ] **Step 3: Commit**

```bash
git add -- ccm-3rd/test/fixtures/fake-claude.mjs
git commit -m "test(ccm-3rd): deterministic fake-claude stream-json stub"
```

---

## Task 10: Session (child lifecycle + event emit)

**Files:**
- Create: `ccm-3rd/src/session.ts`
- Test: `ccm-3rd/test/session.test.ts`

`Session` owns one child. The spawn command is **injected** (`argv`), so the test points it at `fake-claude.mjs`. It pumps the child's stdout (newline-delimited JSON) through `claudeToMa`, stamps each event (`sevt_…` + `processed_at`), and calls `onEvent`. `send` emits `session.status_running` then writes to stdin; `interrupt` signals the child.

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { Session } from "../src/session";
import { makeIdGen } from "../src/ids";

test("a user.message drives running -> agent.message(echo) -> status_idle", async () => {
  const events: any[] = [];
  const sess = new Session({
    id: "session_1",
    argv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`],
    idGen: makeIdGen("tst"),
    now: () => "2026-06-24T00:00:00.000Z",
    onEvent: (e) => events.push(e),
  });
  sess.start();
  await sess.send({ type: "user.message", content: "hi" });

  // wait for the result event
  await waitFor(() => events.some((e) => e.type === "session.status_idle"), 3000);

  const types = events.map((e) => e.type);
  expect(types).toEqual(["session.status_running", "agent.message", "session.status_idle"]);
  const msg = events.find((e) => e.type === "agent.message");
  expect(msg.text).toBe("echo:hi");
  expect(msg.id.startsWith("sevt_")).toBe(true);
  expect(msg.processed_at).toBe("2026-06-24T00:00:00.000Z");
  sess.stop();
});

async function waitFor(pred: () => boolean, ms: number) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for predicate");
    await new Promise((r) => setTimeout(r, 10));
  }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ccm-3rd && bun test test/session.test.ts`
Expected: FAIL — `Session` not found.

- [ ] **Step 3: Write minimal implementation**

```ts
import { claudeToMa, maToClaudeStdin } from "./translate";
import type { MaEvent, PartialMaEvent, InboundEvent } from "./types";

export type SessionOpts = {
  id: string;
  argv: string[];
  idGen: (p: "sevt") => string;
  now: () => string;
  onEvent: (e: MaEvent) => void;
};

export class Session {
  private child?: ReturnType<typeof Bun.spawn>;
  constructor(private opts: SessionOpts) {}

  start() {
    this.child = Bun.spawn(this.opts.argv, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    this.pump();
  }

  private async pump() {
    const stream = this.child!.stdout as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        for (const ev of claudeToMa(parsed)) this.emit(ev);
      }
    }
  }

  async send(event: InboundEvent) {
    if (event.type === "interrupt" || event.type === "user.interrupt") {
      this.child?.kill("SIGINT");
      this.emit({ type: "session.status_idle", stop_reason: { type: "interrupted", event_ids: [] } });
      return;
    }
    const line = maToClaudeStdin(event);
    if (line == null) return;
    this.emit({ type: "session.status_running" });
    this.child!.stdin.write(new TextEncoder().encode(line));
    await this.child!.stdin.flush();
  }

  private emit(partial: PartialMaEvent) {
    const ev: MaEvent = { id: this.opts.idGen("sevt"), processed_at: this.opts.now(), ...partial };
    this.opts.onEvent(ev);
  }

  stop() { this.child?.kill(); }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/session.test.ts`
Expected: PASS (1 test).

- [ ] **Step 5: Commit**

```bash
git add -- ccm-3rd/src/session.ts ccm-3rd/test/session.test.ts
git commit -m "feat(ccm-3rd): per-session claude child lifecycle + event emit"
```

---

## Task 11: Server (router + SSE) and entrypoint

**Files:**
- Create: `ccm-3rd/src/server.ts`
- Create: `ccm-3rd/src/main.ts`

`buildServer` returns a `Bun.serve` handler wired to a `Store`. The claude argv is injected (env `CCM_CLAUDE_ARGV` JSON, default real claude) so the E2E test points it at the stub.

- [ ] **Step 1: Write `server.ts`**

```ts
import { Store } from "./store";
import { Session } from "./session";
import { makeIdGen } from "./ids";
import { formatSse, heartbeat } from "./sse";
import type { MaEvent, SessionObj } from "./types";

type Live = { session: Session; subscribers: Set<(e: MaEvent) => void> };

const ERR = (status: number, type: string, message: string) =>
  Response.json({ type: "error", error: { type, message }, request_id: "req_local" }, { status });

export function buildServer(opts: { claudeArgv: string[]; salt?: string }) {
  const store = new Store();
  const ids = makeIdGen(opts.salt ?? "loc");
  const now = () => new Date().toISOString();
  const live = new Map<string, Live>();

  async function readJson(req: Request): Promise<any> {
    try { return await req.json(); } catch { return null; }
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;

    if (m === "POST" && p === "/v1/agents") {
      const b = await readJson(req);
      if (!b?.name || !b?.model) return ERR(400, "invalid_request_error", "name and model are required");
      const obj = { type: "agent", id: ids("agent"), name: b.name, model: b.model, system: b.system, tools: b.tools, version: "1", created_at: now() } as const;
      store.putAgent(obj);
      return Response.json(obj);
    }

    let mm = p.match(/^\/v1\/agents\/([^/]+)$/);
    if (m === "GET" && mm) {
      const a = store.getAgent(mm[1]);
      return a ? Response.json(a) : ERR(404, "not_found_error", "agent not found");
    }

    if (m === "POST" && p === "/v1/environments") {
      const b = (await readJson(req)) ?? {};
      const obj = { type: "environment", id: ids("env"), name: b.name, config: { type: "cloud" }, created_at: now() } as const;
      store.putEnv(obj);
      return Response.json(obj);
    }

    mm = p.match(/^\/v1\/environments\/([^/]+)$/);
    if (m === "GET" && mm) {
      const e = store.getEnv(mm[1]);
      return e ? Response.json(e) : ERR(404, "not_found_error", "environment not found");
    }

    if (m === "POST" && p === "/v1/sessions") {
      const b = await readJson(req);
      if (!b?.agent || !b?.environment_id) return ERR(400, "invalid_request_error", "agent and environment_id are required");
      const id = ids("session");
      const obj: SessionObj = { type: "session", id, status: "idle", created_at: now(), updated_at: now(), archived_at: null, environment_id: b.environment_id, agent: b.agent, resources: [], metadata: b.metadata ?? {} };
      store.putSession(obj);
      const subscribers = new Set<(e: MaEvent) => void>();
      const session = new Session({ id, argv: opts.claudeArgv, idGen: ids as any, now, onEvent: (e) => {
        store.appendEvent(id, e);
        if (e.type === "session.status_running") obj.status = "running";
        if (e.type === "session.status_idle") obj.status = "idle";
        if (e.type === "session.status_terminated") obj.status = "terminated";
        for (const s of subscribers) s(e);
      } });
      session.start();
      live.set(id, { session, subscribers });
      return Response.json(obj);
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)$/);
    if (m === "GET" && mm) {
      const s = store.getSession(mm[1]);
      return s ? Response.json(s) : ERR(404, "not_found_error", "session not found");
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/archive$/);
    if (m === "POST" && mm) {
      const s = store.getSession(mm[1]);
      if (!s) return ERR(404, "not_found_error", "session not found");
      live.get(mm[1])?.session.stop();
      s.status = "terminated"; s.archived_at = now();
      return Response.json(s);
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events$/);
    if (m === "POST" && mm) {
      const l = live.get(mm[1]);
      if (!l) return ERR(404, "not_found_error", "session not found");
      const b = await readJson(req);
      const events = b?.events ?? [];
      for (const ev of events) {
        if (!["user.message", "user.interrupt", "interrupt"].includes(ev.type))
          return ERR(400, "invalid_request_error", `unsupported event type: ${ev.type}`);
        // echo inbound onto the stream (consolidation dedupe expects it)
        const echoed: MaEvent = { id: ids("sevt"), type: ev.type, processed_at: now(), ...ev };
        store.appendEvent(mm[1], echoed);
        for (const s of l.subscribers) s(echoed);
        await l.session.send(ev);
      }
      return Response.json({ ok: true });
    }

    if (m === "GET" && mm && false) { /* unreachable: handled below */ }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events\/stream$/);
    if (m === "GET" && mm) {
      const l = live.get(mm[1]);
      if (!l) return ERR(404, "not_found_error", "session not found");
      const stream = new ReadableStream({
        start(ctrl) {
          const enc = new TextEncoder();
          const push = (e: MaEvent) => ctrl.enqueue(enc.encode(formatSse(e.type, e)));
          l.subscribers.add(push);
          const hb = setInterval(() => ctrl.enqueue(enc.encode(heartbeat())), 15000);
          req.signal.addEventListener("abort", () => { clearInterval(hb); l.subscribers.delete(push); try { ctrl.close(); } catch {} });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
    }

    mm = p.match(/^\/v1\/sessions\/([^/]+)\/events$/);
    if (m === "GET" && mm) {
      const limit = Number(url.searchParams.get("limit") ?? "1000");
      const page = Number(url.searchParams.get("page") ?? "0");
      return Response.json({ data: store.listEvents(mm[1], { limit, page }) });
    }

    return ERR(404, "not_found_error", "unknown route");
  }

  return { fetch: handle, store };
}
```

- [ ] **Step 2: Write `main.ts`**

```ts
import { buildServer } from "./server";

const claudeArgv = process.env.CCM_CLAUDE_ARGV
  ? JSON.parse(process.env.CCM_CLAUDE_ARGV)
  : ["claude", "--print", "--output-format", "stream-json", "--input-format", "stream-json"];

const app = buildServer({ claudeArgv });
const port = Number(process.env.PORT ?? "8787");
Bun.serve({ port, fetch: app.fetch });
console.log(`ccm-3rd MA backend on http://localhost:${port}  (claude: ${claudeArgv[0]})`);
```

- [ ] **Step 3: Typecheck**

Run: `cd ccm-3rd && bunx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add -- ccm-3rd/src/server.ts ccm-3rd/src/main.ts
git commit -m "feat(ccm-3rd): Bun.serve router + SSE + entrypoint"
```

---

## Task 12: E2E — full turn over raw HTTP (against fake-claude)

**Files:**
- Create: `ccm-3rd/test/turn.e2e.test.ts`

Drives the whole protocol with raw `fetch` (independent of server internals): create agent → create env → create session → open SSE → send `user.message` → assert event order + echoed `agent.message`.

- [ ] **Step 1: Write the test**

```ts
import { test, expect } from "bun:test";
import { buildServer } from "../src/server";

test("official-shape turn: agent -> session -> send -> SSE yields running, message, idle", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "e2e" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
  expect(agent.id.startsWith("agent_")).toBe(true);
  expect(agent.version).toBeDefined();

  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();
  expect(session.status).toBe("idle");

  // open SSE first
  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const seen: string[] = [];
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const line of buf.split("\n")) if (line.startsWith("event: ")) seen.push(line.slice(7));
      if (seen.includes("session.status_idle")) break;
    }
  })();

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) });

  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), 5000))]);

  expect(seen).toContain("session.status_running");
  expect(seen).toContain("agent.message");
  expect(seen).toContain("session.status_idle");

  // history endpoint returns the same events
  const hist = await (await fetch(`${base}/v1/sessions/${session.id}/events`, { headers: H })).json();
  const msg = hist.data.find((e: any) => e.type === "agent.message");
  expect(msg.text).toBe("echo:hi");

  reader.cancel().catch(() => {});
  server.stop(true);
});
```

- [ ] **Step 2: Run test to verify it passes**

Run: `cd ccm-3rd && bun test test/turn.e2e.test.ts`
Expected: PASS — full turn drives running → message → idle; history matches.

- [ ] **Step 3: Run the whole suite**

Run: `cd ccm-3rd && bun test`
Expected: all tests PASS.

- [ ] **Step 4: Commit**

```bash
git add -- ccm-3rd/test/turn.e2e.test.ts
git commit -m "test(ccm-3rd): raw-HTTP E2E full turn against fake-claude"
```

---

## Task 13: Live smoke test (real claude, skippable)

**Files:**
- Create: `ccm-3rd/test/live.smoke.test.ts`

Confirms the real `claude` binary drives a turn through the server. Skipped unless `CCM_LIVE=1` (costs tokens; needs `claude` on PATH).

- [ ] **Step 1: Write the test**

```ts
import { test, expect } from "bun:test";
import { buildServer } from "../src/server";

const live = process.env.CCM_LIVE === "1" ? test : test.skip;

live("real claude completes a trivial turn end-to-end", async () => {
  const app = buildServer({ claudeArgv: ["claude", "--print", "--output-format", "stream-json", "--input-format", "stream-json"], salt: "live" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const H = { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY ?? "x", "anthropic-beta": "managed-agents-2026-04-01" };

  const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-haiku-4-5-20251001" }) })).json();
  const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

  const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  let sawIdle = false, sawMsg = false;
  const collect = (async () => {
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (buf.includes("event: agent.message")) sawMsg = true;
      if (buf.includes("event: session.status_idle")) { sawIdle = true; break; }
    }
  })();

  await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "Reply with exactly: ok" }] }) });
  await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("live timeout")), 60000))]);

  expect(sawMsg).toBe(true);
  expect(sawIdle).toBe(true);
  reader.cancel().catch(() => {});
  server.stop(true);
});
```

- [ ] **Step 2: Verify it skips by default**

Run: `cd ccm-3rd && bun test test/live.smoke.test.ts`
Expected: 1 skipped, 0 failed.

- [ ] **Step 3: (Optional, when claude is available) run live**

Run: `cd ccm-3rd && CCM_LIVE=1 bun test test/live.smoke.test.ts`
Expected: PASS — real claude yields `agent.message` then `session.status_idle`. If shapes differ from the captured fixture (spec §9.3), fix `translate.ts` and re-run units.

- [ ] **Step 4: Commit**

```bash
git add -- ccm-3rd/test/live.smoke.test.ts
git commit -m "test(ccm-3rd): skippable live smoke test against real claude"
```

---

## Task 14: README + run instructions

**Files:**
- Modify: `ccm-3rd/README.md` (append a "Run / test" section)

- [ ] **Step 1: Append usage section**

````markdown
## Run / test (PoC)

```bash
cd ccm-3rd
bun test                       # unit + E2E (fake-claude, no cost)
CCM_LIVE=1 bun test test/live.smoke.test.ts   # real claude turn (costs tokens)
bun run start                  # serve on :8787, backed by real `claude`
```

Point an Anthropic-SDK / raw-HTTP managed-agents client at `http://localhost:8787`
(`base_url` / `ANTHROPIC_BASE_URL`). Implemented surface: `POST /v1/agents`, `GET /v1/agents/{id}`,
`POST /v1/environments`, `GET /v1/environments/{id}`, `POST|GET /v1/sessions[/{id}]`,
`POST|GET /v1/sessions/{id}/events`, `GET /v1/sessions/{id}/events/stream`,
`POST /v1/sessions/{id}/archive`. Scope + caveats: `docs/2026-06-24-ma-local-backend-design.md`.
````

- [ ] **Step 2: Commit**

```bash
git add -- ccm-3rd/README.md
git commit -m "docs(ccm-3rd): run/test instructions for the MA backend PoC"
```

---

## Self-Review (completed during authoring)

- **Spec coverage:** every §2 endpoint → a route in Task 11; §5 mapping → Tasks 5–6; SSE §6 → Task 7;
  status enum §3 → Task 10/11; error rows §7 → Task 11 `ERR` paths; testing §8 → Tasks 5/12/13
  (independent oracle = captured fixtures + raw-HTTP). Risks §9: SDK-lag → raw-HTTP E2E is primary,
  SDK variant deferred; mapping-unverified rows → marked best-effort in Task 5; live drift → Task 13.
- **Placeholders:** none — every code step is complete.
- **Type consistency:** `MaEvent`/`PartialMaEvent`/`SessionObj`/`SessionStatus` from Task 2 used
  verbatim in Tasks 5/8/10/11; `claudeToMa`/`maToClaudeStdin`/`makeIdGen`/`formatSse`/`Store`/`Session`
  signatures match across tasks.
- **Known follow-ups (out of PoC scope, listed not silently dropped):** pin exact SDK response shapes
  against an installed `beta.sessions` SDK; pin SSE `data.type` dotted-vs-suffix; verify tool_use rows
  with a tool-exercising capture; stdin backpressure beyond simple flush.
