# Plan — Promote the three third-party experiments into `claude-remote-3rd/`
# 计划 —— 把三个第三方实验提升为 `claude-remote-3rd/` 独立项目

## Context / 背景

Three reverse-engineering experiments each impersonate one surface of Claude Code's **one** internal `agents/environments/sessions/events` + work-queue engine — all "Role 4 — backend impersonator" in the managed-agents four-role taxonomy:

三个逆向实验各自冒充 Claude Code **同一个**内部 `agents/environments/sessions/events` + 工作队列引擎的一个面——在 managed-agents 的四角色 taxonomy 里都属「Role 4 后端冒充者」:

- `exp/ccr` — the **CCR data plane** (worker session-ingress) / **CCR 数据面**(worker 会话 ingress)
- `exp/remote-control` — the **RC bridge control plane** / **RC bridge 控制面**
- `exp/managed-agents` — the public **Managed Agents `/v1/sessions`** backend / 公开 **MA `/v1/sessions`** 后端

The user wants them promoted from loose experiments into **one in-repo standalone project** `claude-remote-3rd/` (a coherent "third-party Claude Code session/bridge stack" learning artifact), with `control` consuming `ingress` **directly / in-process** instead of the current shell-path coupling (which also duplicates the spawn contract). The other experiments' owner sessions are retired and their trees are committed/clean, so this session moves all three.

用户要把它们从零散实验提升为**仓库内一个独立项目** `claude-remote-3rd/`(一个连贯的「第三方 Claude Code session/bridge 栈」学习制品),并让 `control` **直接/进程内消费** `ingress`,取代现有的 shell 路径耦合(那套还重复了 spawn 契约)。其它实验的 owner 会话均已退役、树已提交干净,故本会话一并移动三者。

## Documentation convention / 文档约定

Every doc I author or substantially update under `claude-remote-3rd/` — including **this plan** — is written bilingually: alternating **one English paragraph, then its Chinese paragraph (English first)**. Code blocks, file trees, command lists, and tables stay in their technical form. Existing English-only RE reports are not retrofitted wholesale; the convention applies to new/rewritten docs going forward.

我在 `claude-remote-3rd/` 下新写或大改的每份文档——**包括本计划**——都采用双语:**英文段在先,紧跟其中文段**交替。代码块、文件树、命令清单、表格保持技术原样。既有纯英文 RE 报告不强行回填;本约定面向今后新写/重写的文档。

## Target structure / 目标结构

```
claude-remote-3rd/
├── README.md                 # orientation hub: four-role taxonomy + "one engine, three surfaces" + E2E story
├── tools/extract-bundle.mjs  # shared binary extractor (moved from control/tools/; writes repo-root refs/)
├── ingress/   ← git mv exp/ccr            (CCR data plane; Bun.serve; internally UNCHANGED)
├── control/   ← git mv exp/remote-control  (RC control plane; server/ monolith → modularized; consumes ingress)
└── sessions/  ← git mv exp/managed-agents  (MA /v1/sessions backend; internally UNCHANGED)
```

`ingress` and `sessions` move **as-is** — their internal imports are `import.meta.url`-relative, so the directory move does not break them. All restructuring effort is in `control/`, the root README, and cross-reference fixes.

`ingress` 与 `sessions` **原样移动**——内部 import 都是 `import.meta.url` 相对解析,移目录不会破坏。全部重构工作集中在 `control/`、根 README、以及跨引用修复。

## Phase 1 — Scaffold + move (one commit) / 阶段一:搭框架 + 移动(一个提交)

First verify the three target dirs are clean, then move them with `git mv` (which preserves history), and lift the shared extractor to the project root.

先确认三个目标目录干净,再用 `git mv`(保留历史)移动,并把共享提取器提到项目根。

```
git status --short -- exp/ccr exp/remote-control exp/managed-agents   # expect empty
mkdir claude-remote-3rd
git mv exp/ccr            claude-remote-3rd/ingress
git mv exp/remote-control claude-remote-3rd/control
git mv exp/managed-agents claude-remote-3rd/sessions
git mv claude-remote-3rd/control/tools/extract-bundle.mjs claude-remote-3rd/tools/extract-bundle.mjs
```

**GOTCHA:** `git mv` moves only *tracked* files; gitignored on-disk files are left behind and must be moved with a plain filesystem `mv`. This is mandatory for the TLS cert the E2E needs.

**坑:** `git mv` 只移动*已跟踪*文件;被 gitignore 的磁盘文件会留在原地,须用普通 `mv` 搬。E2E 依赖的 TLS 证书必须手动搬。

```
mv exp/ccr/certs/cert.pem exp/ccr/certs/key.pem  →  claude-remote-3rd/ingress/certs/   # SAN=claude-staging.fedstart.com
# findings/wire-log.jsonl* are discardable; sessions/node_modules → just `bun install` again
```

## Phase 2 — Modularize `control/` / 阶段二:模块化 `control/`

Split `control/server/bridge-server.mjs` (the ~289-line `node:http` monolith, already banner-delimited 1:1 with these modules) into named-export modules mirroring ingress's `bin/`+`src/` layout. Behavior must stay **byte-identical** —the tier-3 selfcheck is the golden test.

把 `control/server/bridge-server.mjs`(~289 行 `node:http` 单体,内部 banner 已与下列模块 1:1 对应)拆成具名导出模块,对齐 ingress 的 `bin/`+`src/` 布局。行为必须**逐字节不变**——tier-3 selfcheck 是黄金测试。

`control/src/`:
- `log.mjs` — `ts`, `log`, `redactHeaders`.
- `state.mjs` — singleton `environments`/`sessions`/`workQueue` Maps + `session(sid)` factory (shared refs).
- `work.mjs` — `b64urlJson`, `workSecretFor({sessionIngressToken,apiBaseUrl})`, `spawnFieldsFor({sessionId,sdkUrl,sessionIngressToken,epoch})`.
- `http-util.mjs` — `readBody`, `json`.
- `data-plane.mjs` — `pushClientEvent(sid,payload)` (SSE inbound encoder: `sequence_num`/`event_id`/`event_type`/`source:'server'`), `textOf`, `handleDataPlane(req,res,ctx)→bool`.
- `control-plane.mjs` — `handleControlPlane(req,res,ctx)→bool` (`/work/poll` builds secret+spawn-fields via `work.mjs`).
- `operator.mjs` — `handleOperator(req,res,ctx)→bool` (`/_state`,`/_say`,`/_queue-work`).
- `server.mjs` — `PORT`/`BASE`/`DATAPLANE_WSS`; `createServer()` dispatching in original order operator→control→data→404; `listen(port)`.
- `orchestrator.mjs` — see Phase 3.

`control/bin/`: `server.mjs` (`import {listen}…; listen()`), `orchestrator.mjs` (`import {main}…; main()`), `drive.mjs` (operator CLI, relocated).

The byte-drift risk lives in three spots: router order (operator→control→data, and inside data-plane the SSE `/worker/events/stream` GET must precede the generic `/worker` GET); `pushClientEvent`'s per-session `lastInboundSeq` must come from the shared `state.mjs` Map; the 404 fall-through must still `readBody` first.

字节漂移风险在三处:路由顺序(operator→control→data,且数据面内 SSE `/worker/events/stream` GET 必须在通用 `/worker` GET 之前);`pushClientEvent` 的逐会话 `lastInboundSeq` 必须取自共享 `state.mjs` Map;404 兜底仍须先 `readBody`。

## Phase 3 — control consumes ingress + in-process E2E / 阶段三:control 消费 ingress + 进程内 E2E

`control/src/orchestrator.mjs` imports the single-source-of-truth spawn contract from ingress, killing the duplicated `spawnArgsFor`:

`control/src/orchestrator.mjs` 从 ingress 引入唯一权威的 spawn 契约,消除重复的 `spawnArgsFor`:

```
import { spawnArgsFor, spawnEnvFor } from '../../ingress/src/spawn.mjs'   // resolves to claude-remote-3rd/ingress/src/
// bin resolution stays control's own: process.env.RC_CLAUDE || process.env.CLAUDE_BIN || 'claude'
//   (do NOT use ingress's resolveClaudeBin — it throws without a VSCode-bundled binary)
// main() loop unchanged: register → poll /work/poll → ack → spawn(bin, spawnArgsFor(...), {env: spawnEnvFor(...)})
```

ingress's `spawnEnvFor` produces a superset env (adds `CLAUDE_BRIDGE_OAUTH_TOKEN`/`SESSION_INGRESS_URL`/namespace) versus control's old 4-var env — proven harmless by the prior real E2E (`$0.34`/`E2E-OK`). Contract assertions must check *presence of the core vars*, not *absence of others*.

ingress 的 `spawnEnvFor` 产出的是超集 env(多了 `CLAUDE_BRIDGE_OAUTH_TOKEN`/`SESSION_INGRESS_URL`/namespace),相对 control 旧的 4 变量 env——已被先前真 E2E(`$0.34`/`E2E-OK`)证明无害。契约断言须判*核心变量存在*,而非*其它变量不存在*。

`control/scenarios/e2e-joint.mjs` (`#!/usr/bin/env bun`) collapses the old multi-process `e2e-joint.sh` (path-spawn `bun exp/ccr/server.mjs` + `bash e2e-inject.sh` + python wire-log grep) into ONE bun process that imports ingress's library and drives everything via in-process promises:

`control/scenarios/e2e-joint.mjs`(`#!/usr/bin/env bun`)把旧的多进程 `e2e-joint.sh`(路径起 `bun exp/ccr/server.mjs` + `bash e2e-inject.sh` + python grep wire-log)收敛为**一个 bun 进程**,引入 ingress 库、全程用进程内 promise 驱动:

```
import { startIngress } from '../../ingress/src/transport.mjs'        // Bun.serve → run under bun
import { createWireLog } from '../../ingress/src/wire-log.mjs'        // point at a TEMP dir, not ingress/findings/
import { capabilitySet } from '../../ingress/src/capabilities/index.mjs'
import { userTurn } from '../../ingress/src/protocol.mjs'
import { sdkUrlFor, spawnArgsFor, spawnEnvFor } from '../../ingress/src/spawn.mjs'
import { createServer } from '../src/server.mjs'                       // control's node:http (bun runs it)
// certDir = new URL('../../ingress/certs/', import.meta.url).pathname  (SAN=claude-staging.fedstart.com)
// 1 ingress TLS:8788 with onSseOpen→ready, onWorkerEvent→scan type:result→result
// 2 control createServer() on :8787 (set RC_DATAPLANE_WSS=wss://claude-staging.fedstart.com:8788 before import)
// 3 inline single-shot: register env → /_queue-work → poll once → spawn REAL worker (ingress spawnArgsFor/spawnEnvFor)
// 4 await ready → ingress.push(userTurn(PROMPT)) → await result(120s) → assert E2E-OK → cleanup
```

The E2E runs under bun (because `startIngress` uses `Bun.serve`); control's `node:http` server runs in the same bun process. It stays **un-isolated** (a real `~/.claude` transcript is left — the user's earlier choice, matching the prior run). It spawns a real inference turn (~$0.34, the user's own model channel), so it is **gated**: runs only when invoked directly AND `RC_E2E_BILL=1`, never in `test`.

E2E 在 bun 下跑(因为 `startIngress` 用 `Bun.serve`);control 的 `node:http` server 在同一 bun 进程内跑。**不做隔离** (会留真 `~/.claude` transcript——用户先前的选择,与上次一致)。它会跑一次真推理回合(~$0.34,用户自管模型渠道),故 **加闸**:仅直接调用且 `RC_E2E_BILL=1` 才跑,绝不进 `test`。

## Phase 4 — selfcheck + scenarios + package.json / 阶段四:selfcheck + scenarios + package.json

The new `control/test-selfcheck.mjs` is a 3-tier byte-contract guard mirroring ingress: T1 pure (`work.mjs` builders + SSE envelope shape), T2 spawn-contract bytes (argv/env from ingress, presence-of-core), T3 the live mock-worker loop (spawn `bin/server.mjs` on a throwaway port → register→poll→SSE→`/_say`→worker-events→`/_state`). No billing.

新的 `control/test-selfcheck.mjs` 是对齐 ingress 的三层字节契约守卫:T1 纯函数(`work.mjs` 构造器 + SSE 信封形状), T2 spawn 契约字节(argv/env 取自 ingress,判核心存在),T3 实时 mock-worker 环(在临时端口起 `bin/server.mjs` →register→poll→SSE→`/_say`→worker-events→`/_state`)。零计费。

```
control/scenarios/{self-consistency,spawn-contract,e2e-joint}.mjs   # demos; spawn-contract uses test-stub-worker.mjs
git rm  server/{bridge-server,orchestrator,test-orchestrator,e2e-joint.sh}   # folded/replaced
git mv  server/{drive→bin/drive, test-stub-worker, package.json→control/package.json, README.md→control/README.md}
# control/package.json scripts: start=node bin/server.mjs · orchestrator=node bin/orchestrator.mjs
#   test=node test-selfcheck.mjs · spawn-contract=node scenarios/spawn-contract.mjs · e2e=RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Phase 5 — Root README + cross-reference fixes / 阶段五:根 README + 跨引用修复

The root `claude-remote-3rd/README.md` is the orientation hub, written bilingually (EN→ZH per the convention): the four-role taxonomy as the unifying frame, the three surfaces as Role-4 of one engine, the execution-location spectrum (web=cloud / RC=local-bridge / CCR=ingress / MA=public API), how `control ⨝ ingress` compose into the in-process E2E, per-member links, and the L3 result. The member READMEs I touch follow the convention for paragraphs I rewrite.

根 `claude-remote-3rd/README.md` 是定位枢纽,双语编写(按约定 英→中):四角色 taxonomy 作统一框架、三面是同一引擎的 Role-4、执行位置谱系(web=云 / RC=本地桥 / CCR=ingress / MA=公开 API)、`control ⨝ ingress` 如何组成进程内 E2E、各成员链接、L3 结果。我改动的成员 README 中,凡我重写的段落都遵循双语约定。

Then fix every path reference. Find them with one grep and triage into buckets:

然后修复每一处路径引用。用一条 grep 找出、分桶处理:

```
grep -rIn -E 'exp/(ccr|remote-control|managed-agents)' --exclude-dir={node_modules,.git,refs} .
```

- **A. in-member self/banner refs** — `exp/ccr`→`claude-remote-3rd/ingress` etc., in READMEs/findings/shell-comments.
- **B. cross-member links** — recompute relative depth (`../ccr/`→`../ingress/`, `../../remote-control/`→`../../control/`).
- **C. replaced seams** — control's README "Joint run" block (`bun exp/ccr/server.mjs`/`e2e-inject.sh`/`$PWD/exp/ccr/certs`) → `bun scenarios/e2e-joint.mjs`.
- **D. repo-root-relative** — `extract-bundle.mjs` `repoRoot()` (.git walk-up) survives the move; only a header comment depth is cosmetic.
- **E. external tracked docs** — `claude-acp/docs/*` link `../../exp/managed-agents/`→`../../claude-remote-3rd/sessions/` (touches claude-acp; needed to avoid 404); plus `exp/cc-internals/reports/agent-sdk-protocol.md`, `exp/patch-full-claude-binary/FINDINGS.md`.
- **F. memory** — `docs/memory/*` + my `~/.claude` auto-memories referencing old paths + the canonical extract-bundle path; also save the bilingual-docs + native-English convention as a memory.

## Verification / 验证

Each member verifies independently with no billing; the real E2E is opt-in.

每个成员独立验证、零计费;真 E2E 选择性运行。

```
cd claude-remote-3rd/ingress  && bun test-selfcheck.mjs              # 3-tier, PASS
cd claude-remote-3rd/control  && node test-selfcheck.mjs            # new 3-tier, PASS
cd claude-remote-3rd/control  && node scenarios/spawn-contract.mjs  # stub contract, PASS
cd claude-remote-3rd/sessions && bun install && bun test           # MA suite green
# real E2E (opt-in, ~$0.34): cd claude-remote-3rd/control && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs  → E2E-OK
grep -rIn -E 'exp/(ccr|remote-control|managed-agents)' --exclude-dir={node_modules,.git,refs} . ; echo done   # want no hits
node --check claude-remote-3rd/control/src/orchestrator.mjs        # syntax only — NEVER await-import (spawns/bills)
```

Commit fine-grained per phase (move; control modularization; cross-ref fixes; root README), conventional commits.

按阶段细粒度提交(移动;control 模块化;跨引用修复;根 README),conventional commits。
