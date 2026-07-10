# 移除 send/status/lock 的 `from` 参数 — 服务器自动解析别名

## Context（为什么做）
平台现注入 `CLAUDE_CODE_SESSION_ID`。`channel` 服务器的 `reply` 工具**已是范本**：不收 `from`，而是 `from = await resolveAlias(sid)` 由服务器从 `.self` 解析别名后注入（不信任模型自填）。`chat` 服务器（neighbors-server）的 `send`/`status`/`lock` 仍要模型手填 `from`，徒增负担且与 reply 不一致——`from` 本就非安全边界（可伪造、协作自律、共享工作树同信任域）。

**目标**：把 reply 的自动解析推广到 `send`/`status`/`lock`（acquire+release）。删 inputSchema 的 `from` 字段，handler 内 `from = await resolveAlias(sessionId())`，解析不到抛「本会话别名尚未就绪」。**用户已拍**：① scope = send+status+lock 全做齐；② 运行时 lock 提示串里教模型填 `from` 的文案一并清理。

## 协调约束（关键，先做）
- **`common/lib/messages.mjs` 当前被 violet-finch 持锁**（AMBIGUOUS，正"按消费面重组条目顺序，纯搬移"）。本工单重度改 messages.mjs（DESC×3、删常量、personaSend、lock 提示）。**必须先与 violet-finch 协调**：请其完成重组 + 提交 + `npm run build` 落到干净基线并释放锁，我再 `lock(acquire, common/lib/messages.mjs)` 在其之上改。
- 工作树现有 28 行未提交 messages.mjs 文案润色 + 3 个 bundle-freshness fail（源改未 build）——这些须随 violet-finch 的提交一并落地，**我绝不在脏树上 build 后只提交自己 pathspec**（会把他人未提交源烘进 bundle）。
- 多会话共享工作树/index：**全程 pathspec 细粒度**（`git add/commit -- <paths>`），绝不 `git add -A`。

## 改动

### 1. `common/lib/identity.mjs` — 抽 resolveAlias（共享）
紧挨 `aliasForSession` 追加（唯一依赖已在本文件，零新 import）：
- `export async function resolveAlias(sid, {tries=40, gapMs=250})` — 轮询 `aliasForSession` 至非空或预算耗尽（应对 SessionStart 写 `.self` 与 MCP 启动竞态）。
- `export function aliasResolveBudget()` — **双读 env 向后兼容**：`NEIGHBORS_ALIAS_TRIES ?? NEIGHBORS_CHAN_ALIAS_TRIES`（gap 同），落默认 40/250。老 channel 用户的 `CHAN_` 设定不破，新代码/测试用通用名。
- `channel-server.mjs`：删本地 `resolveAlias`（:26-34）+ `replyResolveBudget`（:36-43），改 `import { aliasForSession, resolveAlias, aliasResolveBudget } from identity.mjs`；reply handler 用 `resolveAlias(sid, aliasResolveBudget())`（行为零变化）。

### 2. `plugins/neighbors/mcp/neighbors-server.mjs` — 三 handler 去 from
新 import `resolveAlias, aliasResolveBudget`（`sessionId` 已 import）。各 handler 顶部：
```
const from = await resolveAlias(sessionId(), aliasResolveBudget())
if (!from) throw new Error(CHANNEL_ALIAS_NOT_READY)
```
- **send**（薄委托 :50）→ `return sendMessage({ ...a, from })`（**send-core.sendMessage 签名不改**，仍收 caller 传入的 from，与 reply 对称）。
- **status**（:61-69）→ 删旧 `if(!from)throw MISSING_FROM_ALIAS`，保留 `assertAlias(from)` 纵深。
- **lock-acquire**（lockAcquireText :20-35）/ **lock-release**（lockReleaseText :36-45）→ 删 `from` 形参 + 旧 `if(!from)throw MISSING_FROM_ALIAS/SHORT`；提取 `const sid = sessionId()` 复用给 resolveAlias 与 armLockWait。
- **inputSchema**：send（:114）、status（:121）、lock（:129）各删 `from: aliasField`（`aliasField` 本身仍被 to/read.as 用，不删）。
- 解析失败统一抛 `CHANNEL_ALIAS_NOT_READY`（messages.mjs:173，措辞通用、reply 已用，**复用不新增/不改名**）。

### 3. `common/lib/messages.mjs` — 删常量 + 改文案（**等 violet-finch 释放锁后**）
- **删** `MISSING_FROM_ALIAS`（:73）、`MISSING_FROM_SHORT`（:86）+ neighbors-server import 名 + 注释残留引用。
- **留** `MISSING_FROM_SEND`（:97）作 send-core 自身防御契约（共享核不假设所有 caller 已解析）。
- **DESC_SEND/STATUS/LOCK**（:32/:34/:36）删各句中 `；from 必须填本会话别名` / `from 必填本会话别名。`，**其余字节不变**（基线以 violet-finch 提交后的 main 版为准）。
- **personaSend**（:157，scarlet-heron / on-session-start 域）删 `，\`from\` 必须填 "${alias}"`；**保留 `(alias)` 签名**（调用点不改）。**跨域，与 scarlet-heron 协调**。
- **lock 运行时提示串清理（用户拍板做）**：`lockReacquireWarning`（:27）、`lockHeld`（:50）、`lockProgressInjection/Line`（~:143）、`lockFreeNextStep`（~:121）、watcher-run 输出里教模型 `lock(op=..., from="...")` 的片段——删 `, from="${from}"` / `, from=你的别名`，免模型反复填被 schema 拒的字段。

### 4. （可选 follow-up commit）`common/lib/waits.mjs` — 清死字段 `wait.from`
`armLockWait`（:144-148）的 `from` 写入 wait 记录但全仓**从不被读**（已核 lock-free 消费者只读 resource/deadline/id/kind）。删形参 + writeWait 不写 from + 调用点。**改前 grep `tests/waits.test.mjs` 是否 pin `.from`**；单独 commit、与主改动解耦。

### 5. `npm run build` — 镜像 + bundle
改 common/lib 后必跑：`assembleLib` 镜像 `common/lib/{identity,messages,waits}.mjs` → `scripts/lib/`；重建两 bundle。**不手改镜像/bundle**。bundle-freshness 回绿。

## 测试 rework（最难部分）
核心机制：`registerActive(alias, sid)`（helpers.mjs:9 = `writeSelf`）建 sid→alias 映射 + 设 `process.env.CLAUDE_CODE_SESSION_ID=sid` → resolveAlias 首试命中、零轮询。**所有触达 send/status/lock 的测试 beforeEach 加 `process.env.NEIGHBORS_ALIAS_TRIES='1'`** 防未注册时 40×250ms=10s hang。

- **mcp-server.test / lock-tools.test**（单发方，原未设 sid）：beforeEach 设 sid + registerActive，删 `from:` 实参。lock 双别名用例用 `asAlias(alias,sid,fn)` 切 `CLAUDE_CODE_SESSION_ID`。
- **server-outputs.test**：MISSING_FROM 四 pin（:37/:73/:77/:104）改判 `CHANNEL_ALIAS_NOT_READY`（缺 from = sid 未就绪）；成功用例补 sid+registerActive。
- **integration-two-sessions.test / request-reply 双发方用例**：**直走 `send-core.sendMessage({from,...})` 绕过 handler**（这些测的是投递/游标/hasReply 语义，非 handler 解析；避免逐发切全局 sid 的副作用陷阱）。
- **语义不可达用例删/改**：lock-tools.test 的「无 sid → armLockWait 回退」（现无 sid 先抛 NOT_READY 到不了武装）；mcp-server.test 的「from 路径穿越被拒」（模型已不能传 from）→ 删或降为低层直测。
- **byte-pin**：tool-descriptions.test（:12/:14/:16 改 DESC×3）；hook-session-start.test（:67 删 persona 的 from 片段，跨 scarlet 域）；lock 提示串相关 pin（lock-tools/hook-post-tool-use/watcher-run-output）随 §3 文案清理同步改。
- **保 `MISSING_FROM_SEND` 契约**：新增一条 `sendMessage({to,body})` 直 reject 的 send-core 单测（不经 handler）。
- TDD 顺序：先改测试红 → 改源绿 → build → freshness 绿。

## 文档（completion-updates-docs）
- `docs/ARCHITECTURE.md:90`（**直接错**：「MCP 拿不到 session_id，故 from 由会话自带身份回填」）→ 改为「从注入的 `CLAUDE_CODE_SESSION_ID` 经 `resolveAlias` 解析 `.self` 别名，send/status/lock 的 from 由服务器自动回填」。
- `docs/ARCHITECTURE.md:221` from 非安全边界——「自报」措辞微调为「服务器解析、非对抗防御」。
- `README.md`：:36/:37/:39 工具行补「别名由服务器自动注入」；:68 lock 示例删 `from="<别名>"`；:98 限频说明「from 自报」改措辞。
- `docs/archive/` 冻结不动。

## 执行顺序 + commit 切分
1. **先协调 violet-finch**：messages.mjs 落干净基线 + 释放锁。
2. 认领锁：`identity.mjs`、`neighbors-server.mjs`、`channel-server.mjs`、`messages.mjs`（violet-finch 释放后）、相关 `tests/*`、`docs`。persona 跨 scarlet-heron 协调。
3. **commit 1**：resolveAlias 抽取（identity + channel-server + 其 bundle/镜像 + channel 测试若需）。
4. **commit 2**：三 handler 去 from + schema + 删常量 + 文案（DESC/persona/lock 提示）+ 全部相关测试 + pin + `npm run build` 末尾统一提交两 bundle/镜像。
5. **commit 3（可选）**：wait.from 死字段清理。
6. **commit 4**：docs（ARCHITECTURE/README）。

## 验证
- `npm test` 全绿（含改写的 handler/pin 测试 + 新增 send-core 直测 + resolveAlias 命中/超时）。
- `npm run build` 后 bundle-freshness 绿、镜像字节一致。
- 手动：新会话调 `send to=... body=...`（不带 from）→ 成功、receipt 含解析出的别名；`status`/`lock acquire`/`lock release` 同。未就绪会话（NEIGHBORS_ALIAS_TRIES=1、无 .self）→ 抛「本会话别名尚未就绪」。

## 实现后
- 对抗 subagent 复审（subagent-consensus-before-reporting）：核 ① schema 无残留 from；② 死常量无残留引用；③ resolveAlias 热路径首试命中、worst-case 仅启动窗；④ 测试真验新行为（先红后绿）；⑤ bundle/镜像未手改。
- 更新本工单相关 docs，删过时跟进。
