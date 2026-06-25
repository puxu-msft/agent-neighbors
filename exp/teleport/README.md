# exp/teleport — Claude Code "Teleport" / cloud-session client (reverse-engineering)

逆向 `claude` 二进制里的 **Teleport** 机制——本地 CLI 把当前 git 工作目录「传送」到一个云端
环境跑一个 cloud code session、再把云端 session（含它新建的分支与对话历史)「传送」回本地继续的那条
往返链路,以及它的近亲 **ultraplan**(把云端拟好的 plan 传送回本地终端执行)。

Analyzed build: **Claude Code 2.1.191** (Linux x64, Bun single-file executable; `GIT_SHA
397db5e73d569118815b8037ca9ff2483a06bbfe`, `BUILD_TIME 2026-06-24T11:24:03Z`). Re-verify against the live
build before relying on exact fields — this is a semi-internal surface with no public-API stability guarantee.

## 术语澄清:「teleport」的两层含义

`teleport` 在这个二进制里有**两个范围不同**的用法,本 exp 两者都覆盖,但读者需要分清:

- **① 作动词** = 「把一个 code session 在机器之间搬运(本地 ⇄ 云端)」。开发者用它命名了**两个方向**的
  内部函数——`teleportToRemote`(推到云端)和 `teleportFromSessionsAPI`(从云端拉回),它们共处同一个
  核心模块 `bGt`。本 exp 是顺着这个**语义内核**追的,不是按词频拼凑孤立的字符串命中。
- **② 作面向用户的特性名「Teleport」** = **专指云→本地的「拉回/恢复」方向**。Flag 文案把方向分得很清楚:
  `--teleport [session]` = "**Resume** a teleport session"、`/teleport`(别名 `tp`)= "**Resume** a Claude
  Code session from claude.ai"、对话框 `"Teleport to Repo"` / `"Teleport will switch git branches"`。
  而**创建方向**(本地→云)面向用户的名字其实是 **"cloud session"**(`--cloud <desc>` = "Create a cloud
  session"),**不叫 teleport**——`teleportToRemote` 只是它沿用①动词的内部函数名。

**所以**:严格属于品牌「Teleport」(②)的是 **resume 方向**([report 03](reports/03-resume-and-replay.md) +
[01](reports/01-architecture.md) 的 resume 部分);[report 02](reports/02-push-and-create.md)(`--cloud`
创建)和 [report 04](reports/04-ultraplan.md)(ultraplan)严格说是 **"cloud session" / "ultraplan"** 品牌,
本 exp 因它们共享 `bGt` 模块、共用①动词、且与 resume 构成**完整往返故事**而一并纳入。下方文件索引已逐条标注
「Teleport 本体」还是「相邻机制」。

## TL;DR — Teleport 是什么

Teleport 是官方 `claude` 二进制里 **第一方客户端** 的「本地 ⇄ 云端 session 往返」功能,两个方向:

- **Push / create(本地 → 云端)**:`teleportToRemote`(`w5`)。把当前仓库作为 source（GitHub
  `git_repository`,或上传 **git bundle** 作 `seed_bundle_file_id`,或空沙箱)`POST /v1/sessions` 创建一个
  cloud code session,选/建一个 environment,LLM 生成 title + `claude/…` 分支名,塞入首条 user 消息和一个
  `set_permission_mode` control_request。入口:`--cloud <desc>` / `claude.ai/code`。
- **Resume(云端 → 本地)**:`teleportFromSessionsAPI`(`KWa`)/ `teleportResumeCodeSession`(`kWe`)。
  校验本地仓库与 session 的 repo 匹配 → 拉取 session 日志(v2 `GET …/teleport-events`,回落
  `session_ingress`)→ 取出云端 agent 建的分支 → `git fetch`+`checkout`+set-upstream → 把云端对话历史
  重放成本地消息 + 一条"continued from another machine"横幅。入口:`--teleport [session]`、`/teleport`
  (别名 `tp`)、`-p --teleport <id>`。

两个方向都跑在 Claude Code 的 **agents / environments / sessions / events** 引擎上(beta header
`ccr-byoc-2025-07-29`),只对**第一方 Anthropic provider**(`jl()`)且 org 策略
`allow_remote_sessions` 放行时可用,认证必须是 **Claude.ai OAuth token**(API key 不够)。

## 与 `claude-remote-3rd/ingress` / `claude-remote-3rd/control` / `claude-remote-3rd/sessions` 的分工

这四个 exp 都围绕**同一个引擎**(Claude Code 的 sessions/events/environments 机器),但 **teleport 站在
对立的一侧**:三个姊妹 exp 都在**扮演服务端 / 后端**(managed-agents 四角色 taxonomy 里的 **Role 4 —
backend impersonator**),而 **本 exp 记录的是真·第一方客户端在引擎前到底发了什么**——即那些假服务端必须
回答的「请求侧」。

| | this `exp/teleport` | [`claude-remote-3rd/control`](../control/) | [`claude-remote-3rd/ingress`](../ingress/) | [`claude-remote-3rd/sessions`](../sessions/) |
|---|---|---|---|---|
| 视角 | **第一方客户端**(orchestrator) | 服务端(控制面 bridge) | 服务端(数据面 worker ingress) | 服务端(public sessions API) |
| 本地 CLI 扮演 | **创建者 / 恢复者**(把活推给云、把结果拉回来) | **worker**(云端驱动本地) | **worker**(被 `--sdk-url` 接管) | n/a(SDK 当 fidelity oracle) |
| 方向 | 本地 ↔ 云端 session 往返 | 云 → 本地(远程驾驶本地会话) | 云 → 本地(注入帧驱动回合) | 后端 ↔ 托管 agent |
| 拥有 | `--teleport`/`--cloud` 客户端流、source 决策树、bundle 上传、resume 重放、ultraplan | bridge 注册 + work-poll、双平面、凭证阶梯 | worker SSE ingress wire 契约(权威) | `/v1/sessions` 公开协议(SDK 验证) |

关键关系:**Remote Control 里本地 CLI 是 worker(云端驱动本地);Teleport 里本地 CLI 是 orchestrator
(本地把活推给云端、再拉回结果)——同一引擎、相反角色。** Teleport 的 `POST /v1/sessions`(create,带
`ccr-byoc-2025-07-29` beta)正是 `claude-remote-3rd/ingress` worker ingress / `claude-remote-3rd/sessions` `/v1/sessions` 在另一端要
应答的那个请求;Teleport 的事件轮询 `GET …/events`、`GET …/teleport-events` 是同一条数据面,但 teleport
作为 **observer/orchestrator** 用 HTTP 短轮询读,而不像 worker 走 SSE。**wire 契约细节以 `claude-remote-3rd/ingress/findings/`
为权威,公开 sessions/events 协议以 `claude-remote-3rd/sessions/refs/` 的 `MA-*.md` 为准**,本 exp 引用而非重导,只
拥有它们都不覆盖的「第一方客户端 push/resume 流」这一层。

## ⚠️ committed / not committed

- **Committed**:分析 **reports**(`reports/`)和从二进制按行号摘出的小段 **extracts**(`extracts/`,带行号、
  仅用于文档引证的短引用)——均为原创分析。
- **NOT committed(应 gitignore)**:Anthropic 专有二进制的**原始整体抽取** live 在共享的 repo 根
  `refs/claude-code-<version>/`(`app.js`、`app.pretty.js`、`strings-n6.txt`)——本地复用,跨实验共享。
  用 `node claude-remote-3rd/control/tools/extract-bundle.mjs` 重新生成。

## 文件索引

> 标注:**[Teleport 本体]** = 严格品牌「Teleport」(②,resume 方向);**[相邻机制]** = 共享 `bGt` 模块/①动词
> 的 cloud-session / ultraplan,本 exp 因往返故事完整性纳入。

- [`reports/01-architecture.md`](reports/01-architecture.md) — **[全景]** 核心模块 `bGt` 函数清单、两个方向 +
  ultraplan、引擎关系、门控与认证。其中 resume 部分是 Teleport 本体。
- [`reports/02-push-and-create.md`](reports/02-push-and-create.md) — **[相邻机制:cloud session]**
  `teleportToRemote`(`w5`)深读:环境选择/自建、source 决策树(github / bundle / empty)、GitHub
  preflight、git bundle 上传、`POST /v1/sessions` payload 形状。(面向用户名为 `--cloud`,非 teleport 品牌。)
- [`reports/03-resume-and-replay.md`](reports/03-resume-and-replay.md) — **[Teleport 本体]** resume 全路径:
  CLI/`-p`/slash/交互 UI 路由、repo 校验、双路日志拉取(`teleport-events` v2 + `session_ingress` 回落)、
  分支 checkout、消息重放与 continuation 横幅、首条消息遥测、auto-stash 对话框。
- [`reports/04-ultraplan.md`](reports/04-ultraplan.md) — **[相邻机制:ultraplan]** plan 传送回本地:ultraplan
  是什么、`set_permission_mode` 的 `ultraplan` 标志、`__ULTRAPLAN_TELEPORT_LOCAL__` 哨兵的注入点/检测点、
  云端 plan → 本地终端交接。
- [`reports/05-endpoint-and-analytics-catalog.md`](reports/05-endpoint-and-analytics-catalog.md) — **[速查]**
  完整端点目录、辅助 client 函数、session 状态、`tengu_teleport_*` 遥测、beta header、env var、门控函数(跨
  本体与相邻机制)。
- [`extracts/01-bGt-core-module.js`](extracts/01-bGt-core-module.js) — 核心模块 `bGt`(`app.pretty.js`
  217905–218423)逐行摘录,作为证据。

> 所有 `file:line` 引用都针对共享的 `refs/claude-code-2.1.191/app.pretty.js`。
