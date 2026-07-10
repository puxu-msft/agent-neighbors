# codex→Claude 主动发声 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 main Claude 会话内联直驱的 codex worker 能主动、实时地对 Claude 发声——codex 每句 assistant 正文 mid-turn 经 channel push 送达、可按 `push_filter` 过滤、并复用 codex 原生 `request_user_input` 做结构化问答。

**Architecture:** 全部落在 codex-subagent 的 per-session MCP 面(零 Redis)。P1 把现有 push nudge 触发点从「仅 gate/turn-completed」下沉到每条 `EVENT.MESSAGE` 完成,并让 push 携带正文(`PUSH_BODY`)+ 修正 push/poll 对同一 inline 消费者的双投(pushedFullSeqs 游标)。P2 加 `push_filter`(all/tagged/gated-only)谓词 + sentinel `⟦to-claude⟧` 约定。P3 经 `codex_start` config 透传 `features.default_mode_request_user_input=true` 零牺牲解锁 execute 模式问答(无需改代码逻辑,仅契约测试 + 文档)。channel push 是可靠主通道(ADR-0001),不加「怕丢」护栏。

**Tech Stack:** Node + Bun 双 runtime;`@modelcontextprotocol/sdk` + `zod`;测试 = `scenarios/*.mjs` 契约脚本(`bun scenarios/<name>.mjs`),独立 oracle = 真 McpServer + 捕获帧 fake transport(仿 `push-nudge-contract.mjs`)。

## Global Constraints

- **源在 `claude-remote-3rd/codex-broker/src/`**;`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝。**改 src 后必须从仓库根跑 `bun plugins/codex-subagent/scripts/sync-core.mjs` 再生成**(脚本靠 import.meta.url 定位、任意 cwd 可跑),`bun plugins/codex-subagent/test-selfcheck.mjs` 断言 vendored≡source。每个改 src 的 task 的 commit 前跑一次 sync-core + selfcheck。
- **channel push 是可靠主通道(ADR-0001,`docs/decisions/0001-channel-push-reliability.md`)**:绝不基于「push 会丢」加兜底/双投/poll-唯一权威护栏。buffer+poll 服务**非 push 消费者**(delegate/子代理/断连),不是「怕丢兜底」。
- **权威 spec**:`claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md`(Accepted)。术语与 AC 编号以 spec 为准。
- **零新第三方依赖**(近零依赖面;库 follow-up 见 spec §2.3 尾,本轮不做)。
- **pathspec 提交**(共享工作树):一律 `git add/commit -- <paths>`,绝不 `git add -A`。
- **push 只对内联直驱有效**(路由事实,一进程一 stdout 绑顶层);子代理/delegate 走 buffer/poll,不在本计划的 push 路径。

## File Structure

**修改(codex-broker/src/,每处改完 sync-core 到 vendored):**
- `src/mcp/handle.mjs` — 核心:constructor 加 `pushBody/pushBodyMax/pushFilter` opts;`_onEvent` 的 MESSAGE 分支加 push + filter;新 `_emitBody`;`pushedFullSeqs` 集合 + `poll()` 跳过已 push 的完整 MESSAGE;sentinel 判定 helper。
- `src/mcp/manager.mjs` — `_pushBody` seam(携正文,对偶 `_pushNudge`);`formatBody`(export);`start`/`resume` 透传新 opts 到 handle;`DEFAULT_PUSH_BODY`/`DEFAULT_PUSH_BODY_MAX`/`DEFAULT_PUSH_FILTER` 常量 + manager 字段。
- `src/mcp/tools.mjs` — `codex_start` 加 `push_body`(旧 `push` 保留)/`push_filter` 参数描述。
- `src/codex/events.mjs` — 不改(EVENT.MESSAGE 已 `{kind,text}`)。

**新增测试(scenarios/,`bun scenarios/<name>.mjs`):**
- `scenarios/push-body-contract.mjs` — P1:MESSAGE mid-turn push 携正文、截断、pushedFullSeqs 不双投、PUSH_BODY=false 退 nudge、review-turn item 不误触发。
- `scenarios/push-filter-contract.mjs` — P2:all/tagged/gated-only 三值 + sentinel。
- `scenarios/qa-unlock-contract.mjs` — P3:codex_start config 透传 `features.default_mode_request_user_input` 落 thread/start 参数($0 白盒)。
- `scenarios/e2e-qa-execute.mjs` — P3 billed 真机:改文件 + 主动问 并存(AC-msg-b,门控 `CODEX_BROKER_E2E_BILL=1`)。

> **测试文件是累积拼装的**(同一 scenario 文件跨 task 追加断言块):**顶层 import 只在文件首次出现时写一次,后续 task 追加断言块时假定这些 import/helper(check/settle/makeOracle/makeHandle/STEER_OK/CH)已在文件顶部存在——切勿重复顶层 `import`/`const`,否则 `Identifier already declared` 解析报错**。把 Task 1/2/3 的 push-body-contract 片段合并成一份连贯文件(一套 import + helper + 各断言块);makeOracle 用**顶部静态** `import { buildServer, makeNotify }`,勿在函数内再 `await import(...)`。

**文档回写(收尾 task):** push+registry spec §2.1/§3 + 其 plan + ADR-034 amendment(annotate banner);codex-subagent `docs/ARCHITECTURE.md` §push、`README.md`、上游 `README.md`、`skills/driving-codex-subagent/SKILL.md`、`CHANGELOG.md`、ROADMAP;`tools.mjs` 的 `push` 描述 "never the codex body" 重写。

---

## P1 — push 带正文 + 触发下沉 per-agentMessage

### Task 1: manager 侧 push-body seam(`_pushBody` + `formatBody`)

**Files:**
- Modify: `src/mcp/manager.mjs`(常量区 ~71-76;`_pushNudge` ~437 旁加 `_pushBody`;`formatNudge` ~753 旁加 `formatBody`)
- Test: `scenarios/push-body-contract.mjs`(新建,先只测 formatBody + _pushBody)

**Interfaces:**
- Produces: `formatBody({handle, reason, seq, text, truncated})` → string(含 handle + `[codex]` 正文,截断时带尾注);`manager._pushBody(payload)` → 经 `this.notify(formatBody(payload), {from:"codex", id:payload.handle, seq:String(payload.seq)})`。meta 全 string(ADR wire 约束)。

- [ ] **Step 1: 写失败测试**(scenarios/push-body-contract.mjs 起步,复用 push-nudge-contract 的 makeOracle 模式)

```js
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { McpCodexManager, formatBody } from "../src/mcp/manager.mjs";
let failures = 0;
function check(label, cond){ const ok=!!cond; console.log(`${ok?"✓":"✗"} ${label}`); if(!ok) failures++; }
// formatBody carries the body + handle + seq; truncated adds a poll hint
{
  const full = formatBody({ handle:"h1", reason:"message", seq:3, text:"hello world", truncated:false });
  check("formatBody carries handle", /h1/.test(full));
  check("formatBody carries the codex body", /hello world/.test(full));
  const cut = formatBody({ handle:"h1", reason:"message", seq:4, text:"loooong", truncated:true });
  check("truncated formatBody appends a codex_poll hint", /codex_poll/.test(cut) && /truncated/i.test(cut));
}
console.log(failures===0 ? "\nPASS" : `\nFAIL: ${failures}`);
if (failures>0) process.exit(1);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: 崩溃 `formatBody is not exported` / undefined。

- [ ] **Step 3: 实现 formatBody + _pushBody**(manager.mjs)

在 `formatNudge` 下方新增并 export:
```js
export function formatBody(payload = {}) {
  const { handle, text, truncated } = payload;
  const hint = truncated ? "\n…(truncated, codex_poll for full)" : "";
  return `[codex ${handle}] ${text ?? ""}${hint}`;
}
```
在 `_pushNudge`(~437)下方新增(镜像其 lazy-notify + meta 结构,seq 强制 string):
```js
/** P1: server push carrying the codex BODY (not just a nudge). Same lazy notify seam
 *  + best-effort posture as _pushNudge. All meta values MUST be strings (CC zod
 *  record(string,string) — a number would drop the whole frame). */
_pushBody(payload) {
  this.notify?.(formatBody(payload), { from: "codex", id: payload.handle, seq: String(payload.seq ?? "") });
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: PASS(3 checks)。

- [ ] **Step 5: sync-core + 提交**

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs plugins/codex-subagent/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/push-body-contract.mjs
git commit -m "feat(codex-subagent): manager _pushBody seam + formatBody (P1)"
```

### Task 2: handle 携正文 push MESSAGE(下沉触发 + PUSH_BODY + 截断)

**Files:**
- Modify: `src/mcp/handle.mjs`(constructor opts ~66;`_onEvent` MESSAGE 分支 ~194-200;新 `_emitBody`)
- Modify: `src/mcp/manager.mjs`(`start` ~461-462、`resume` ~516-517 透传新 opts;`DEFAULT_PUSH_BODY`/`DEFAULT_PUSH_BODY_MAX` 常量 + 字段)
- Test: `scenarios/push-body-contract.mjs`(加 handle-level 断言)

**Interfaces:**
- Consumes: `formatBody`(Task 1)。
- Produces: `McpCodexHandle` constructor opts 新增 `pushBody:boolean`(默认 true)、`pushBodyMax:number`(默认 2048)、`bodyFn:(payload)=>void`(manager 的 `_pushBody` seam)。`_onEvent` 对 EVENT.MESSAGE 在 buffer 写后按 emitPush+pushBody push 一条 `{handle, thread_id, reason:"message", seq, text, truncated}`。

- [ ] **Step 1: 写失败测试**(push-body-contract.mjs 追加)

```js
import { McpCodexManager, formatBody } from "../src/mcp/manager.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { EVENT } from "../src/codex/events.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";
const settle = () => new Promise((r)=>setTimeout(r,5));
const CH = "notifications/claude/channel";
const STEER_OK = { [METHOD.THREAD_START]:()=>({thread:{id:"thr_1"}}), [METHOD.TURN_START]:()=>({turn:{id:"t1",status:"inProgress"}}), [METHOD.TURN_STEER]:(p)=>({turn:{id:p.expectedTurnId}}), [METHOD.TURN_INTERRUPT]:()=>({}) };
async function makeOracle(){ const frames=[]; const transport={async start(){},async send(m){frames.push(m);},async close(){},onmessage:null,onclose:null,onerror:null}; const manager=new McpCodexManager({}); const { buildServer, makeNotify }=await import("../src/mcp/server.mjs"); const {server}=buildServer(manager); await server.connect(transport); manager.notify=makeNotify(server); return {manager,frames}; }
async function makeHandle(manager,opts={}){ const client=new FakeCodexClient({responses:STEER_OK}); const session=new CodexSession(client,{}); attachSession(client,session); await session.start(); const handle=new McpCodexHandle(session,{ handleId:"h1", emitPush:true, pushFn:(p)=>manager._pushNudge(p), bodyFn:(p)=>manager._pushBody(p), pushFilter:"all", ...opts }); return {client,handle}; }
// mid-turn agentMessage pushes a body frame
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager);
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"working on it" } });
  await settle();
  const bodyFrames = frames.filter(f=>f.method===CH && /working on it/.test(f.params?.content??""));
  check("mid-turn agentMessage pushes a body frame with the text (before turn-completed)", bodyFrames.length===1);
  check("body-push meta.seq is a STRING (CC zod record<string,string>)", typeof bodyFrames[0]?.params?.meta?.seq === "string");
}
// PUSH_BODY=false -> nudge only (no body)
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager, { pushBody:false });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"secret body" } });
  await settle();
  check("pushBody=false never leaks the body into a push frame", !frames.some(f=>/secret body/.test(f.params?.content??"")));
}
// truncation at pushBodyMax
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager, { pushBodyMax:8 });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"0123456789ABCDEF" } });
  await settle();
  const f = frames.find(x=>x.method===CH && /truncated/i.test(x.params?.content??""));
  check("a body over pushBodyMax is truncated with a poll hint", !!f && !/ABCDEF/.test(f.params.content));
}
// review/compact NON-agentMessage item does NOT trigger a body push
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager);
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"contextCompaction" } });
  await settle();
  check("a non-agentMessage item (compaction) triggers NO body push", !frames.some(f=>f.method===CH));
}
```

- [ ] **Step 2: 跑确认失败**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: FAIL(handle 不认 bodyFn/pushBody/pushFilter,MESSAGE 不 push body)。

- [ ] **Step 3: 实现**(handle.mjs)

constructor 解构加(~66):
```js
constructor(session, { handleId, maxBuffered = DEFAULT_MAX_BUFFERED, logger, now = () => Date.now(), keepAlive = false, emitPush = false, pushFn = null, pushBody = true, pushBodyMax = 2048, pushFilter = "tagged", bodyFn = null } = {}) {
```
constructor 体加(在 `this.pushFn` 附近):
```js
this.pushBody = pushBody !== false;
this.pushBodyMax = pushBodyMax;
this.pushFilter = pushFilter;
this.bodyFn = bodyFn ?? null;
this.pushedFullSeqs = new Set(); // seqs fully delivered via body-push (poll skips them)
```
`_onEvent` 的 MESSAGE 处理(替换 ~194-200 的 `if (!BUFFERED_KINDS…) return; this._push(event); …turn-completed nudge…`):
```js
if (!BUFFERED_KINDS.has(event.kind)) return;
this._push(event);
if (event.kind === EVENT.MESSAGE && this.emitPush && this._filterAllows(event.text)) {
  this._emitBody(this.seq, event.text); // this.seq is the seq just assigned by _push
}
if (event.kind === EVENT.TURN_COMPLETED && this.emitPush) {
  this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "turn-completed" });
}
```
新增方法(`_emitNudge` 旁):
```js
/** P2: which agentMessages push. all -> every one; tagged -> only sentinel-prefixed;
 *  gated-only -> none (gate still nudges). */
_filterAllows(text) {
  if (this.pushFilter === "all") return true;
  if (this.pushFilter === "tagged") return hasSentinel(text);
  return false; // gated-only
}
/** P1: best-effort body push. On a FULL (untruncated) delivery, record the seq so a
 *  later poll (e.g. to answer a gate) does not re-deliver it to the same inline
 *  consumer (MAJOR-1). A truncated push does NOT record -> poll supplies the full body. */
_emitBody(seq, text) {
  if (!this.bodyFn) return;
  const full = String(text ?? "");
  const truncated = this.pushBody && full.length > this.pushBodyMax;
  const content = this.pushBody ? (truncated ? full.slice(0, this.pushBodyMax) : full) : "";
  try {
    if (this.pushBody) {
      this.bodyFn({ handle: this.handleId, thread_id: this.threadId, reason: "message", seq, text: content, truncated });
      if (!truncated) this.pushedFullSeqs.add(seq);
    } else {
      this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "message" });
    }
  } catch (error) {
    this.logger?.warn?.("body push failed (best-effort, ignored)", { handleId: this.handleId, error: String(error?.message ?? error) });
  }
}
```
文件底部加(与 projectSchema 等 helper 并列):
```js
export const CLAUDE_SENTINEL = "⟦to-claude⟧";
export function hasSentinel(text) { return String(text ?? "").trimStart().startsWith(CLAUDE_SENTINEL); }
```
manager.mjs:常量区加 `const DEFAULT_PUSH_BODY = envBool("CODEX_PUSH_BODY", true);` + `const DEFAULT_PUSH_BODY_MAX = envPosInt("CODEX_PUSH_BODY_MAX", 2048);` + `const DEFAULT_PUSH_FILTER = process.env.CODEX_PUSH_FILTER || "tagged";`;constructor 解构加 `pushBody = DEFAULT_PUSH_BODY, pushBodyMax = DEFAULT_PUSH_BODY_MAX, pushFilter = DEFAULT_PUSH_FILTER` + `this.pushBody=pushBody; this.pushBodyMax=pushBodyMax; this.pushFilter=pushFilter;`。

**start(462)** 的 `new McpCodexHandle(...)` 加 `pushBody: opts.push_body ?? this.pushBody, pushBodyMax: this.pushBodyMax, pushFilter: opts.push_filter ?? this.pushFilter, bodyFn: (payload) => this._pushBody(payload)`(start 有 `opts` 变量,`opts.push_body` 成立)。

**resume(488/517)** —— **注意 resume 是解构签名 `async resume({ thread_id, label, owner_sid, keep_alive, push } = {})`,函数体内没有 `opts` 变量**(BLOCKER,照抄 `opts.push_body` 会 ReferenceError)。正确做法:①把 `push_body, push_filter` **加进 resume 的解构参数**(与现有 `push` 并列):`async resume({ thread_id, label, owner_sid, keep_alive, push, push_body, push_filter } = {})`;②`new McpCodexHandle(...)` 用**裸名**(对齐 resume 现有 `push ?? this.pushNudges` 写法):`pushBody: push_body ?? this.pushBody, pushBodyMax: this.pushBodyMax, pushFilter: push_filter ?? this.pushFilter, bodyFn: (payload) => this._pushBody(payload)`。

- [ ] **Step 4: 跑确认通过**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: PASS。

- [ ] **Step 5: sync-core + 提交**

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs plugins/codex-subagent/mcp/handle.mjs plugins/codex-subagent/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/push-body-contract.mjs
git commit -m "feat(codex-subagent): push codex body mid-turn per agentMessage + PUSH_BODY + truncation (P1)"
```

### Task 3: pushedFullSeqs — poll 不重投已 push 的完整 MESSAGE(MAJOR-1)

**Files:**
- Modify: `src/mcp/handle.mjs`(`poll()` ~263-270)
- Test: `scenarios/push-body-contract.mjs`(加双投断言)

**Interfaces:**
- Consumes: `this.pushedFullSeqs`(Task 2)。
- Produces: `poll()` 的 fresh 过滤排除 `pushedFullSeqs` 中的 seq;交付后清理 `<= deliveredSeq` 的条目。

- [ ] **Step 1: 写失败测试**(push-body-contract.mjs 追加)

```js
// MAJOR-1: a fully-pushed MESSAGE is NOT re-delivered by a later poll; a truncated one IS
{
  const { manager } = await makeOracle();
  const { client, handle } = await makeHandle(manager);           // pushFilter:"all", pushBody default
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"short msg" } }); // full push
  await settle();
  const polled = handle.poll();
  check("a fully body-pushed MESSAGE is NOT re-delivered by poll (no double-投)", !polled.some(e=>e.kind==="message" && e.text==="short msg"));
  check("but a NON-message buffered event (turn-started) is still delivered by poll", polled.some(e=>e.kind==="turn-started"));
}
{
  const { manager } = await makeOracle();
  const { client, handle } = await makeHandle(manager, { pushBodyMax:4 });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"truncateme" } }); // truncated push
  await settle();
  const polled = handle.poll();
  check("a TRUNCATED body-pushed MESSAGE IS delivered in full by poll", polled.some(e=>e.kind==="message" && e.text==="truncateme"));
}
```

- [ ] **Step 2: 跑确认失败**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: FAIL(第一个断言:poll 仍重投了 "short msg")。

- [ ] **Step 3: 实现**(handle.mjs `poll()`)

把 fresh 过滤(263)改为排除已完整 push 的 seq,并在末尾清理:
```js
const fresh = this.buffer.filter((e) => e.seq > this.deliveredSeq && !this.pushedFullSeqs.has(e.seq));
```
在 `this.deliveredSeq = this.seq;`(270)之后加:
```js
// prune pushedFullSeqs entries now behind the cursor (moot; next poll's seq>deliveredSeq already excludes them)
for (const s of this.pushedFullSeqs) if (s <= this.deliveredSeq) this.pushedFullSeqs.delete(s);
```

- [ ] **Step 4: 跑确认通过**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-body-contract.mjs`
Expected: PASS(全部)。

- [ ] **Step 5: sync-core + 提交**

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs plugins/codex-subagent/mcp/handle.mjs claude-remote-3rd/codex-broker/scenarios/push-body-contract.mjs
git commit -m "fix(codex-subagent): poll skips fully body-pushed MESSAGE seqs, no double-deliver to inline consumer (P1 MAJOR-1)"
```

---

## P2 — push_filter 谓词 + sentinel

### Task 4: push_filter 三值行为 + sentinel(tagged)

**Files:**
- Modify: `src/mcp/tools.mjs`(`codex_start` params ~42 加 `push_filter`/`push_body`)
- Test: `scenarios/push-filter-contract.mjs`(新建)

**Interfaces:**
- Consumes: `_filterAllows`/`hasSentinel`(Task 2 已实现)、`push_filter`/`push_body` 透传(Task 2 已接线 manager start)。
- Produces: `codex_start` 工具 schema 暴露 `push_filter`(enum all/tagged/gated-only)+ `push_body`(bool)。

> 注:P2 的过滤逻辑已在 Task 2 随 `_filterAllows`/`pushFilter` 落地(为让 Task 2 的 `all` 测试可跑)。本 task 补齐 **tagged/gated-only 行为的独立断言** + 暴露工具参数。

- [ ] **Step 1: 写失败测试**(scenarios/push-filter-contract.mjs)

```js
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { McpCodexHandle, CLAUDE_SENTINEL } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
const settle=()=>new Promise(r=>setTimeout(r,5)); const CH="notifications/claude/channel";
const STEER_OK={ [METHOD.THREAD_START]:()=>({thread:{id:"thr_1"}}), [METHOD.TURN_START]:()=>({turn:{id:"t1"}}), [METHOD.TURN_STEER]:(p)=>({turn:{id:p.expectedTurnId}}), [METHOD.TURN_INTERRUPT]:()=>({}) };
async function makeOracle(){const frames=[];const transport={async start(){},async send(m){frames.push(m);},async close(){},onmessage:null,onclose:null,onerror:null};const manager=new McpCodexManager({});const {server}=buildServer(manager);await server.connect(transport);manager.notify=makeNotify(server);return {manager,frames};}
async function handleWith(manager,pushFilter){const client=new FakeCodexClient({responses:STEER_OK});const session=new CodexSession(client,{});attachSession(client,session);await session.start();new McpCodexHandle(session,{handleId:"h1",emitPush:true,pushFn:(p)=>manager._pushNudge(p),bodyFn:(p)=>manager._pushBody(p),pushFilter});return client;}
async function emitTwoMsgs(client){ client.emitNotification(NOTIFY.TURN_STARTED,{turn:{id:"t1"}}); client.emitNotification(NOTIFY.ITEM_COMPLETED,{item:{type:"agentMessage",text:"plain narration"}}); client.emitNotification(NOTIFY.ITEM_COMPLETED,{item:{type:"agentMessage",text:`${CLAUDE_SENTINEL} hey supervisor`}}); await settle(); }
const bodyCount=(frames)=>frames.filter(f=>f.method===CH && /codex h1/.test(f.params?.content??"")).length;
// all -> both
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"all"); await emitTwoMsgs(c); check("all: both agentMessages push", bodyCount(frames)===2); }
// tagged -> only the sentinel-tagged one
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"tagged"); await emitTwoMsgs(c); check("tagged: only the ⟦to-claude⟧-tagged message pushes", bodyCount(frames)===1); check("tagged: the pushed one carries the supervisor line", frames.some(f=>/hey supervisor/.test(f.params?.content??""))); check("tagged: plain narration is NOT pushed", !frames.some(f=>/plain narration/.test(f.params?.content??""))); }
// gated-only -> none
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"gated-only"); await emitTwoMsgs(c); check("gated-only: no agentMessage pushes", bodyCount(frames)===0); }
console.log(failures===0?"\nPASS":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
```

- [ ] **Step 2: 跑确认**(过滤逻辑已在 Task 2 落地,本测试应大体通过;若 tagged 判定/trim 有 bug 则失败)

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-filter-contract.mjs`
Expected: 若 Task 2 正确则 PASS;否则据失败修 `_filterAllows`/`hasSentinel`。

- [ ] **Step 3: 暴露工具参数**(tools.mjs `codex_start` **和** `codex_resume` params,`push` 后加同样两参 —— resume 也是 inline direct-drivable、per-handle 对称)

```js
push_body: BOOL("Whether server-initiated pushes carry the codex assistant body (default PUSH_BODY plugin option, true). false = wake-nudge only; the body is still available via codex_poll."),
push_filter: STR("Which codex assistant messages trigger a push: 'all' (every mid-turn message — noisiest, watch codex live), 'tagged' (default; only messages codex prefixes with ⟦to-claude⟧ — directed fire-and-forget), 'gated-only' (only approval gates push; body via poll).", { enumValues: ["all", "tagged", "gated-only"] }),
```

（`codex_resume` 的工具 handler 已把整个参数对象传给 `manager.resume(...)`,故 Task 2 已给 resume 解构加的 `push_body`/`push_filter` 在此被接住;两处 schema 加同样两行。）

- [ ] **Step 4: 跑确认通过**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/push-filter-contract.mjs && bun scenarios/mcp-tools-contract.mjs`
Expected: PASS(过滤契约 + 工具契约仍绿)。

- [ ] **Step 5: sync-core + 提交**

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs
git add -- claude-remote-3rd/codex-broker/src/mcp/tools.mjs plugins/codex-subagent/mcp/tools.mjs claude-remote-3rd/codex-broker/scenarios/push-filter-contract.mjs
git commit -m "feat(codex-subagent): push_filter all/tagged/gated-only + sentinel, expose codex_start params (P2)"
```

---

## P3 — request_user_input 零牺牲问答解锁(可独立先行)

### Task 5: config 透传落 thread/start($0 白盒 AC-msg-b0)

**Files:**
- Test: `scenarios/qa-unlock-contract.mjs`(新建)
- Modify: 无源码逻辑改动(spec:透传缝已存在 `manager.mjs:794` `o.config = config`);仅确认 + 文档参数提示。

**Interfaces:**
- Consumes: `buildThreadOptions`(manager.mjs,已导出?若非导出则本 task Step 3 加 `export`)。
- Produces: 断言 `codex_start({config:{"features.default_mode_request_user_input":true}})` → thread/start 参数含该点分键。

- [ ] **Step 1: 写失败测试**(scenarios/qa-unlock-contract.mjs)

```js
import { buildThreadOptions } from "../src/mcp/manager.mjs";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
{
  const o = buildThreadOptions({ config: { "features.default_mode_request_user_input": true }, cwd: "/tmp" });
  check("buildThreadOptions passes the feature dotted key through into config", o.config && o.config["features.default_mode_request_user_input"] === true);
}
console.log(failures===0?"\nPASS":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
```

- [ ] **Step 2: 跑确认**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/qa-unlock-contract.mjs`
Expected: 若 `buildThreadOptions` 已 export → PASS;若未 export → 崩溃 `not exported`。

- [ ] **Step 3: 若需要则 export buildThreadOptions**(manager.mjs)

`function buildThreadOptions` → `export function buildThreadOptions`(若已 export 则跳过本步)。

- [ ] **Step 4: 跑确认通过**

Run: `cd claude-remote-3rd/codex-broker && bun scenarios/qa-unlock-contract.mjs`
Expected: PASS。

- [ ] **Step 5: sync-core + 提交**

```bash
bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs plugins/codex-subagent/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/qa-unlock-contract.mjs
git commit -m "test(codex-subagent): $0 white-box — codex_start config passes DefaultModeRequestUserInput feature key to thread/start (P3 AC-msg-b0)"
```

### Task 6: billed 真机门 — 问答与干活并存(AC-msg-b)

**Files:**
- Test: `scenarios/e2e-qa-execute.mjs`(新建,门控 `CODEX_BROKER_E2E_BILL=1`,仿 `e2e-mcp-faces.mjs`)

**Interfaces:**
- Consumes: 真 `McpCodexManager` 驱动真 codex app-server(需 `codex login`)。
- Produces: billed 探针——同会话 codex 既改文件又主动 `request_user_input`,`codex_answer` 回得通。

- [ ] **Step 1: 写 billed 探针**(参考 scenarios/e2e-mcp-faces.mjs 的 manager 起法 + `CODEX_BROKER_E2E_BILL` 门)

```js
// Run: CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-qa-execute.mjs
// Skips (exit 0) without the flag. Needs `codex login` + a scratch cwd.
if (process.env.CODEX_BROKER_E2E_BILL !== "1") { console.log("skip (set CODEX_BROKER_E2E_BILL=1)"); process.exit(0); }
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { mkdtempSync, existsSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
const cwd = mkdtempSync(join(tmpdir(), "codex-qa-"));
const manager = new McpCodexManager({ cwd });
// unlock request_user_input in Default/execute mode + allow file writes
const { handle } = await manager.start({
  config: { "features.default_mode_request_user_input": true },
  sandbox: "workspace-write", approval_policy: "never"
});
// ask codex to BOTH write a file AND ask us a question via request_user_input
await manager.send(handle, "Create a file named done.txt containing OK. Then, before finishing, use request_user_input to ask me to confirm the filename you should use, with options ['done.txt','output.txt'].");
// poll loop: answer the user-input gate, watch for the file
let answered=false, sawGate=false, tries=0;
while (tries++ < 60) {
  const events = manager.poll(handle);
  for (const e of events) {
    if (e.kind === "requires-action" && e.action_type === "user-input") {
      sawGate = true;
      const qid = e.schema?.questions?.[0]?.id;
      manager.answer(handle, e.gate_id, "approve", qid ? { [qid]: ["done.txt"] } : {});
      answered = true;
    }
  }
  if (existsSync(join(cwd, "done.txt")) && sawGate) break;
  await new Promise(r=>setTimeout(r, 1000));
}
check("codex triggered request_user_input in EXECUTE mode (feature unlock works)", sawGate);
check("codex_answer resolved the user-input gate", answered);
check("codex ALSO wrote the file (Q&A coexists with execute — AC-msg-b)", existsSync(join(cwd, "done.txt")));
await manager.stop(handle);
console.log(failures===0?"\nPASS (billed)":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
```

- [ ] **Step 2: 跑 billed 探针**(用户预批准真后端 billed E2E)

Run: `cd claude-remote-3rd/codex-broker && CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-qa-execute.mjs`
Expected: PASS——3 checks(gate 触发 + answered + 文件写成)。若失败,据实定位(root-thread 门?feature 未生效?)。

- [ ] **Step 3: 提交**

```bash
git add -- claude-remote-3rd/codex-broker/scenarios/e2e-qa-execute.mjs
git commit -m "test(codex-subagent): billed e2e — request_user_input Q&A coexists with execute file-write (P3 AC-msg-b)"
```

---

## 收尾 — 文档回写(completion-updates-docs)

### Task 7: 回写活文档 + 推翻旧叙事 + ROADMAP/CHANGELOG

**Files:**
- Modify: `plugins/codex-subagent/docs/ARCHITECTURE.md`(§push lines ~40-45 的「非可靠通道/加速层/不搬正文」→ ADR-0001 可靠模型 + 新 push-body/filter 机制)
- Modify: `plugins/codex-subagent/README.md`(工具表加 `push_body`/`push_filter`;push 描述更新)
- Modify: `claude-remote-3rd/codex-broker/README.md`(MCP 工具面 push 语义)
- Modify: `plugins/codex-subagent/skills/driving-codex-subagent/SKILL.md`(agentMessage 主动发声 + push_filter + sentinel 约定 + 问答 feature)
- Modify: `plugins/codex-subagent/CHANGELOG.md` + `ROADMAP.md`(本特性交付)
- Modify: `claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md`(§2.1/§3 + 状态行 item② true-up,加 amended-by banner 指向 active-messaging spec)
- Modify: `claude-remote-3rd/docs/plans/2026-07-10-codex-subagent-push-registry-plan.md`(同类 at-most-once 表述对齐)
- Modify: `claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md`(2026-07-10 amendment 的「not the codex body」条款 amend,指向 ADR-0001 + active-messaging spec)

**Interfaces:** 无代码;纯文档对齐 ADR-0001 + spec v4 现状。

- [ ] **Step 1: 改 codex-subagent ARCHITECTURE §push**——把「push 永远是加速层、非可靠通道」「规避 at-most-once」重写为「channel push 是可靠主通道(ADR-0001);push 默认带正文、按 push_filter 过滤;buffer/poll 服务非 push 消费者(delegate/子代理/断连)」。加删除线保留旧句 + 指向 ADR-0001。

- [ ] **Step 2: 改 `tools.mjs` 的 `push` 参数描述**(`never the codex body` → 现在 push 默认带正文,受 push_body/push_filter 控;两份 src+vendored,sync-core)。

- [ ] **Step 3: 更新 README×2 工具表**(`push_body`/`push_filter` 新参 + 语义)+ **driving SKILL**(教:push_filter=tagged 默认、sentinel `⟦to-claude⟧` 约定、问答开 feature)。

- [ ] **Step 4: annotate 旧 spec/plan/ADR**——push-registry spec §2.1/§3 加 banner「§2.1「push=nudge、无正文」已被 [active-messaging spec] 推翻:push 默认带正文;保留正文不重写」+ true-up 状态行 item②(P-D0 已 live-confirmed);push-registry plan 同类表述加注;ADR-034 amendment「not the codex body」加注推翻指针。

- [ ] **Step 5: CHANGELOG + ROADMAP**——记本特性(agentMessage 下沉 push + push_filter + sentinel + 问答 feature 解锁);ROADMAP 把 ②(intercom peer)③(driver 增强)登记为 deferred 保留设计上下文。

- [ ] **Step 6: 提交(pathspec 逐文件)**

```bash
git add -- plugins/codex-subagent/docs/ARCHITECTURE.md plugins/codex-subagent/README.md claude-remote-3rd/codex-broker/README.md plugins/codex-subagent/skills/driving-codex-subagent/SKILL.md plugins/codex-subagent/CHANGELOG.md plugins/codex-subagent/ROADMAP.md claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md claude-remote-3rd/docs/plans/2026-07-10-codex-subagent-push-registry-plan.md claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md
git commit -m "docs(codex-subagent): reconcile live docs to ADR-0001 + active-messaging (push reliable primary channel, push_filter, Q&A); annotate superseded spec/plan/ADR"
```

---

## Self-Review 结论(plan 作者自查)

- **Spec 覆盖**:§2.0 可靠性(Global Constraints + Task 7)/§2.1 push 带正文+下沉+string-meta+截断(Task 1-2)/MAJOR-1 双投游标(Task 3)/§2.2 push_filter+AC-filter-1(Task 4)/**AC-filter-2(`all` 高条数 N→N 不吞:Task 4 的 push-filter-contract 加一个 N≥5 条 agentMessage 用例断言 push 次数==N)**/§2.3b 问答零牺牲解锁+AC-msg-b0/b(Task 5-6)/§2.3c sentinel(Task 2 hasSentinel + Task 4)/§2.4 四旋钮(Task 2 opts + Task 4 参数)/**AC-life-1(keep_alive 常驻不被 idle-reap)由既有 keepAlive 豁免满足(mcp-tools-contract.mjs 已测),无新代码,仅标注**/§5 收尾回写(Task 7)。全部有归属。
- **类型一致**:`bodyFn`/`pushFn` 分离(nudge vs body seam)、`pushFilter`/`push_filter`(内部驼峰 vs 工具 snake)、`pushedFullSeqs`、`hasSentinel`/`CLAUDE_SENTINEL`、`formatBody` 跨 task 一致。
- **无占位符**:每步含真实代码/命令/预期。
- **复审已采纳(a871 对抗复审)**:BLOCKER — resume 用解构裸名 `push_body`/`push_filter` 非 `opts.*`(Task 2 已修);MAJOR — 提交块不 cd、从根跑 sync-core/git(全 7 块已改)+ resume schema 加两参(Task 4 Step 3);MINOR — 测试累积拼装去重顶层 import(File Structure 注)、scenarios run 补 cd、AC-life-1/filter-2 补齐(本节)。
- **注意**:P3(Task 5-6)不依赖 P1/P2,可独立先行交付(问答);P1(Task 1-3)是 push 核心;P2(Task 4)依赖 P1 的 `_filterAllows`(Task 2 已随手落地以让 all 测试可跑)。
