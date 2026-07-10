# 计划 —— rc-bridge engine store：SQLite 耐久平价（session + notification 确定性持久化）

## 背景（为什么做这件事）

rc-bridge engine store（[store.mjs](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/store.mjs)）把状态整块 `JSON.stringify(state)` + temp-write + `renameSync` 落盘（[store.mjs:20](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/store.mjs)）。`state` **就是** `engine._state`（同一引用，[index.mjs:13,67](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)）。

**真正的缺陷（经对抗复审修正）：** [control-plane.mjs](../../src/neighbors/claude-remote-3rd/rc-bridge/api/control-plane.mjs) 直接改写 `engine._state.sessions[id]`、`engine._state.notifications`（第 15、17、81、91、119-120 行），却**从不调 `save()`**。这些改动落在同一个 `state` 对象上，所以它们只会**机会性**地被刷盘——只有当某个**不相关的** `save()` 事后触发时（env register/delete，[index.mjs:57,59](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)；或 memory 后端的队列 mutation，[index.mjs:37](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)）。在**生产用的 redis 队列后端**下，队列 mutation 跳过 `save()`（persistMirror 的 redis 分支，[index.mjs:30-34](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)），于是唯一的 save 触发点只剩 env register/delete——session/notification 的持久化更加不可靠。所以现状是**非确定性**，不是「完全不持久化」。

用户选定 **Full SQLite durability**：把 engine store 从整块 JSON 迁到内嵌 **`bun:sqlite`**（ADR-023 范式：写穿缓存 + 单行 upsert + WAL + 损坏隔离，已在 [managed-agents-api/core/store.ts](../../src/neighbors/claude-remote-3rd/managed-agents-api/core/store.ts) 落地），并把 session/notification 的写入全部路由过 store 方法，使**每次写入立即持久化（确定性）**，达耐久平价，且用单行 upsert 取代整块重写。**零新依赖**（`bun:sqlite` 内嵌）。

**已定非目标**（由 TODO 对抗复审的证据敲定）：非多进程（单一 in-process 写者，[server.mjs:24](../../src/neighbors/claude-remote-3rd/rc-bridge/api/server.mjs)）；非性能（写放大在基数 1-32 下可忽略）。

**旧 `engine-state.json` 的迁移 —— 已定：lossless 一次性导入。** 旧文件*可能*含机会性持久化的 `sessions`/`notifications`（复审 H3 修正），不只是 env + dev 队列。构造时若 SQLite 各表为空**且** `<dataDir>/engine-state.json` 存在，则解析它并 seed 各表（environments → `environments`、sessions → `sessions`、notifications → `meta('notifications')`、queue → `meta('queue')`），随后把文件改名为 `engine-state.json.migrated`（非破坏性标记，导入只跑一次）。best-effort：损坏/无法解析的旧文件跳过（不崩），原地保留、store 从空开始。这对既有部署无损，契合「full durability」意图。

## 必须保住的承重契约（已核实各消费者）

1. **`_state` 是 plain object。** [operator.mjs:14,20-24](../../src/neighbors/claude-remote-3rd/rc-bridge/api/operator.mjs) 与 [push-decision.mjs:21,30,33](../../src/neighbors/claude-remote-3rd/rc-bridge/scenarios/push-decision.mjs) 用 `Object.keys/values(_state.environments|sessions)`、`_state.queue.queued`、`_state.sessions.s1.status`、`_state.notifications?.lastDecision`。→ 写穿缓存**必须仍是 plain `state` 对象**（不能换成 Map）。
2. **写穿不变式（按复审 L9/H4 精确重述）：** `state.sessions[id]`（即 `_state` 暴露、消费者直接读的那个）与 `putSession` 写入、`getSession` 返回的**是同一对象引用**——`getSession` **绝不能**每次反序列化出新副本。`getEnvironment` 同理（[index.mjs:58](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)，ADR-023:19）。
3. **env 持久化现在**只**依赖 `putEnvironment`/`deleteEnvironment`**（复审 H5）：新 `save()` **只**写 queue meta 行，不再持久化 env。重构必须把*每一处* env 写入路由过 `putEnvironment`/`deleteEnvironment`；既有 env 持久化测试（[index.test.mjs:8-19](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.test.mjs)）守住此点。
4. **队列耐久性拆分**（[index.mjs:20-37](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.mjs)）：memory 后端构造时从 store restore 队列、每次 mutation 经 `save()` 持久化；redis 后端把镜像清零、从不 `save()`。engine 侧接线不动，只有 `save()` 的**实现**变（整块 → queue meta 行 upsert）。构造时 `queue.restore(state.queue)` 仍读被 restore 的队列。
5. **耐久平价、无 fsync 回归**：WAL + `synchronous=NORMAL` == 旧 `writeFileSync`/`renameSync` 的 OS-崩溃窗口（ADR-023）。

## 设计

### store.mjs —— SQLite 写穿缓存（照搬 `managed-agents-api/core/store.ts`）

`createStore(dataDir)` 返回 `{ state, save, putEnvironment, deleteEnvironment, putSession, putNotifications, close }`：

- **Schema**：`environments(id TEXT PRIMARY KEY, json TEXT)`、`sessions(id TEXT PRIMARY KEY, json TEXT)`、`meta(key TEXT PRIMARY KEY, json TEXT)`——`meta` 放 `queue` 与 `notifications` 两个单例。
- **`state`**（写穿缓存，plain object，load 时从行 prime）：`{ environments: {}, sessions: {}, queue: { queued: [], claimed: [] }, notifications: null }`。
- **`putEnvironment(env)`**：`state.environments[env.id] = env` + 单行 upsert（`INSERT … ON CONFLICT(id) DO UPDATE SET json = excluded.json`）。
- **`deleteEnvironment(id)`**：`delete state.environments[id]` + `DELETE FROM environments WHERE id = ?`。
- **`putSession(s)`** → `state.sessions[s.id] = s` + upsert；返回 `s`。
- **`putNotifications(n)`** → `state.notifications = n` + upsert `meta('notifications')`；返回 `n`。
- **`save()`** → 只 upsert `meta('queue', state.queue)`（队列镜像持久化，memory 路径不变）。
- **`close()`**（新增，复审 L11/M8）：关闭 DB 句柄——卫生 + 若同进程双开在 WAL 下不稳，可让测试做真正的关-再开重启。
- **迁移导入（见背景）**：`openReady` 内，setup（migrate + load）后，若三表皆空且旧 `engine-state.json` 存在 → 解析 → 用 upsert helper seed 各表 → 改名 `.migrated`；try/catch 包住，坏文件跳过。
- **WAL + `synchronous=NORMAL`**；损坏/非 db 文件 → 隔离到 `<dataDir>/engine.sqlite.corrupt` 并重开新库。DB 文件 `<dataDir>/engine.sqlite`。
- **`reset()`（复审 M6）：损坏恢复必须*就地*把已返回的 `state` 引用的四个字段全部重置**——`state.environments={}; state.sessions={}; state.queue={queued:[],claimed:[]}; state.notifications=null`——**绝不**换一个新对象（index.mjs 已捕获该引用）。在重开前调用，避免半 load 的 state 漏进 `queue.restore(state.queue)`。

### index.mjs —— engine 接线

- `registerEnvironment(env)` → `store.putEnvironment(env)`；`deleteEnvironment(id)` → `store.deleteEnvironment(id)`；`getEnvironment` 不变。
- **新增** `getSession(id)` → `state.sessions[id]`；`putSession(s)` → `store.putSession(s)`；`getNotifications()` → `state.notifications`；`putNotifications(n)` → `store.putNotifications(n)`。
- 队列路径（`persistMirror`/`mutate`，memory + redis）**不动**。

### control-plane.mjs —— 把 `_state` 写入路由过 engine 方法

读不持久化（不产生 durable 占位行）；写才持久化。**`DEFAULT` 是工厂**（复审 C1——绝不是共享常量对象；读回退与写 seed 都调 `DEFAULT()`，避免别名污染 all-off 默认值）：

```js
const DEFAULT_NOTIF = () => ({ prefs: { feature_preference: { [FEATURE]: { enable_email: false, enable_push: false } } }, lastDecision: null })
```

- **Sessions**：`GET /v1/sessions/:id` → `engine.getSession(id)?.status ?? 'unknown'`（不持久化）。create / archive / `PUT worker_status` → ensure-改-`putSession`，如 `const s = engine.getSession(id) ?? { id, status: 'unknown' }; s.status = …; engine.putSession(s)`。
- **Notifications**：`GET preferences` → `(engine.getNotifications() ?? DEFAULT_NOTIF()).prefs`（不持久化）。`PUT preferences`（合法）/ `PUT worker_status`（lastDecision）→ `const n = engine.getNotifications() ?? DEFAULT_NOTIF(); n.<field> = …; engine.putNotifications(n)`。**畸形 `PUT preferences`（复审 L10）保持真正 no-op——reject 分支不调 `putNotifications`**（[control-plane.mjs:107-108](../../src/neighbors/claude-remote-3rd/rc-bridge/api/control-plane.mjs)）。
- 保住每个可观察值：status 字符串、`decidePush` 的输入/输出、响应体。`_state.notifications` 仅在一次写后才非 null（operator 的 `?.lastDecision ?? null` 容忍 null——已核实）。

## TDD 顺序

**阶段 1 —— store.mjs（RED→GREEN）。** 重写 [store.test.mjs](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/store.test.mjs)：
- env 持久+重载（改用 `putEnvironment`）；`deleteEnvironment` 跨重启删行。
- **session 持久+重载**；**notifications 持久+重载**。
- **写穿同引用（复审 H4/L9，关键守卫）：** `store.getSession(id) === store.getSession(id)`（`toBe`），**且**经返回引用就地改 → 之后 `getSession(id).status` 反映改动、**无中间 `putSession`**（能击破 fresh-copy 实现）。env 同形。
- queue 经 `save()` 持久+重载。
- **损坏文件测试重写（复审 M7）：写一个损坏的 `engine.sqlite`**（坏 header）→ 断言 store 从空开始**且** `engine.sqlite.corrupt` 存在（不再用旧的 `engine-state.json` 名——否则假绿）。
- **迁移导入测试（新）：** 预置一个含 env/session/notifications 的 `engine-state.json` → `createStore` → 断言全部导入 + 跨重启仍在 + `engine-state.json.migrated` 存在；坏 JSON 不崩、跳过。
- 空目录 canonical 形状 `{ environments:{}, sessions:{}, queue:{queued:[],claimed:[]}, notifications:null }`。

**阶段 2 —— index.mjs（RED→GREEN）。** [index.test.mjs](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.test.mjs) 既有 env+queue+redis-skip 测试原样保持绿（守 env + queue 持久化 —— H5）。新增：session 跨重启持久、notifications 跨重启持久（经 `createEngine(sameDir)`）。

**阶段 3 —— control-plane.mjs（RED→GREEN）。** 新增一个 `bun test`：用 `handleRcBridge` 驱动器（[push-decision.mjs:14](../../src/neighbors/claude-remote-3rd/rc-bridge/scenarios/push-decision.mjs) 的 harness）走一遍 session + notification 生命周期，再 `createEngine(sameDir)` 断言 session status + notification prefs 存活。确认既有 `push-decision.mjs` 仍过（它在驱动 control-plane 后断言 `_state.sessions.s1.status` + `_state.notifications.lastDecision`）。

## 验证

- **最先 / 承重（复审 M8）：WAL 下同进程双开。** [index.test.mjs](../../src/neighbors/claude-remote-3rd/rc-bridge/engine/index.test.mjs) 构造 engine `a`、改、再在同目录构造 engine `b`、**不关 `a`**；`b` 必须看到 `a` 的 WAL 已提交写。SQLite WAL 按设计跨连接可见，但旧 JSON store 从不依赖它。先验证这些过；若不过则回退——写后 checkpoint，或用新 `close()` 在测试里 `a.close()`。
- `cd rc-bridge && bun test`（全绿，含新持久化 + 写穿同引用测试 + 未动的 redis-skip 测试）。
- `bun scenarios/push-decision.mjs`（control-plane 接线 + `_state` 可观察性完好）。
- `bun scenarios/spawn-contract.mjs` 与 `bun test-selfcheck.mjs`（需 `dangerouslyDisableSandbox` + 后台任务，见工作队列经验）——`/_state` 仍正确列 env/session。
- `package.json` 零 diff（`bun:sqlite` 内嵌）。

## 收尾（活文档 + 记忆）

- 新建 **ADR-025** 记录 rc-bridge 的 SQLite pivot：取代 engine store 的整块 JSON *机制*；session/notification 持久化从机会性 → **确定性**；env 持久化改经 `putEnvironment` 而非 `save()`；lossless 迁移导入的决定 + 理由。更新 [docs/ARCHITECTURE.md](../../src/neighbors/claude-remote-3rd/docs/ARCHITECTURE.md) engine-store 段落。
- 按仓库记忆 `completed-todo-doc-cleanup`（本仓库**删除**、不归档）：移除 `docs/todo/engine-store-durability.md`，修入站链接，更新 MEMORY 索引。
- 实施后：闭环的对抗**结果**复审（发现 + 修复方案），再一道合并态全面收尾（docs/roadmap/记忆对账、无孤立 spec、commit 声称与代码相符）。仅精确 pathspec 提交（共享工作树）；同伴 WIP 全在 `rc-bridge/` 之外——已核实。

## 风险 / 边界情形

- **WAL 旁文件**（`engine.sqlite-wal`、`-shm`）出现在 dataDir——预期；无测试断言目录精确内容（已核实——store.test.mjs 只断言 `.corrupt` 文件存在）。
- **读侧 lazy-create 移除**（`GET /v1/sessions/:id`）：已确认无消费者依赖它（spawn-contract、cli-validate、e2e-joint、test-selfcheck 只读 env/work；push-decision 只读它自己写过的 session——复审已核实）。
- **DB 句柄生命周期**（复审 L11）：各 per-test tmp 目录留下打开的句柄 + 旁文件；MA 已接受的模式；现有 `close()` 可用。
