# 全面迁移到 redis 默认后端(fs 降为二等公民 + 启动期 fail-fast)

## Context

用户要**全面迁移到 redis** 作为默认/主路径存储后端,旧的 **fs 后端保留为二等公民**(显式可配的回退 + 测试后端,**不删除**)。关键设计约束(用户明确):

- **后端选择是用户知晓的显式配置**(userConfig 旋钮),**不做运行时自动回退**。
- **配置错误(配了 redis 但连不上)→ 终止 MCP server**(启动期 fail-fast),从而避免无效调用——而不是带病运行让每个操作各自报错/hang。

附带已确认事实(用户原问):fs / sqlite3 **不直接支持 pub/sub**,仅 redis 原生支持(本项目用 keyspace notifications)。这也是 `WatchPort` 把实时性抽象成 `waitForChange(predicate + 轮询兜底)` 的原因:轮询是公分母正确性保证,pub/sub(redis)/inotify(fs)只是降延迟优化。

**「启动期 fail-fast」消解了「仅改默认值」原本的脏后果**:不再有 watch/idle-rewake 永久 hang、不再有每操作噪声——配错时 server 干净地起不来、hook 快速失败报错,这是**用户知晓的清晰失败**,正是用户要的。

## 关键事实(已多轮独立核实,含真跑 oracle)

1. **CC 自动注入 userConfig 到所有插件子进程**(MCP server 子进程 + hook 进程,均 `CLAUDE_PLUGIN_OPTION_<KEY>`,官方 plugins-reference;claude-code-guide 核实)。`STORAGE_BACKEND` 现读不到注入,仅因当前**未声明为 userConfig**;声明即注入。hook 侧建议**实测一次**。
2. **测试 blast radius ~30,不是 8**(独立 grep + 真跑推翻初判):领域 lib(`deliver`/`locks`/`gc`/`watch`/`cursor`/`sessions`/`identity`/`status`/`heartbeat`/`send-core`)**内部走端口**,即便测试用 `store.mjs` 直写,其调用的领域函数(如 `collectUnread`→`getMessageStore().list()` deliver.mjs:14)仍走端口。默认翻 redis + 健康检查后这些测试会 fail-fast。`tests/helpers.mjs:registerActive()`→liveness 端口牵连 16 个测试。
3. **redis 包默认会装**:`redis` 在 `optionalDependencies`,`ensure-deps.mjs:79` 的 `npm ci --omit=dev` 保留 optionalDependencies。
4. **server 启动入口**:bootstrap `mcp/neighbors-server.mjs` → `runStdio()`(impl:251 `buildServer().connect(...)`);channel-server 对称。健康检查插在 connect 前。

## 改动集

### A. 默认翻转(核心)
- `plugins/neighbors/lib/storage/index.mjs:20`:`backendFor()` 的 `|| 'fs'` → `|| 'redis'`。
- 同文件 `:2` 注释同步改述(redis 默认/一等,fs 二等零依赖回退)。

### B. 回退旋钮可达 + 一致注入
- `plugins/neighbors/.claude-plugin/plugin.json` `userConfig` 新增(照搬 SCOPE 范式 plugin.json:19-24):
  - `STORAGE_BACKEND`:`string`, `default:"redis"`, desc:redis(默认/主路径,跨机·原生 pub-sub)、fs(二等回退,零依赖单机)。
  - `REDIS_URL`:`string`, `default:"redis://127.0.0.1:6379"`(与 conn.mjs:13 兜底一致)。
- `plugins/neighbors/.mcp.json`:两个 server(chat+channel)`env` 块各显式转发 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`/`CLAUDE_PLUGIN_OPTION_REDIS_URL`(用现有 SCOPE 范式,不押注自动注入对 server 生效)。
- **hook 侧**靠 CC 自动注入(userConfig 声明已满足);**实现时实测** on-session-start 能读到 UI 选的值。
- per-port `STORAGE_BACKEND_<PORT>`、`NEIGHBORS_NAMESPACE` 维持 env-only 高级旋钮。

### F. 启动期 fail-fast 健康检查(用户核心诉求,新组件)
- `plugins/neighbors/lib/storage/index.mjs` 新增导出 `assertBackendReady()`:遍历选定后端,若任一端口选 redis 则 `await getRedisClient()`;失败抛带清晰信息的错误(`STORAGE_BACKEND=redis 但 redis 不可达 <url>;请启动 redis 或配置 STORAGE_BACKEND=fs`)。懒加载契约不破(仅被调用时才触发 `import('redis')`)。
- **MCP server**(`neighbors-server.impl.mjs:251 runStdio` + channel-server 对称):`connect` 前 `await assertBackendReady()`,catch → `process.stderr.write(原因)` + `process.exit(1)`。⟹ 配错则 server 终止,CC 显示连接失败,无无效调用。
- **hook 入口**(尤其会 hang 的 `idle-rewake.mjs`/`watcher-run.mjs`,及 `on-session-start`/`on-stop`/`on-post-tool-use`):早期探测,redis 不可达 → **快速失败退出(不 hang)**,stderr 报一次原因。退出码按各 hook 语义(idle-rewake/watcher `exit 0` 不唤醒;生命周期 hook 报错后不阻塞会话)。复用 `conn.mjs:21` 有界重连快速失败(retries≥2 抛错、connectTimeout 2000)。

### C. 依赖语义诚实化(随「全面迁移」推荐做)
`redis` 从 `optionalDependencies` 移到 `dependencies`(已是一等/主路径依赖)。fs 二等无新依赖。

### D. 测试系统性钉 fs(~30,不逐个堆;fs 二等仍是测试主力)
领域/fs 测试跑零依赖 fs,redis 端口正确性由 `contract/redis-*` 覆盖。
- **CI**(`.github/workflows/ci.yml` `test-node`+`test-bun` 两 job)加 job 级 `env: CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND: fs`。
- **本地**:新增 `tests/_setup.mjs`(`process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND ??= 'fs'`),领域测试顶部 import(一行、无 shell 方言);或 package.json test 脚本钉。
- **5 个 fs 契约** `tests/contract/fs-{kv,lock,liveness,message,watch}.test.mjs`:`delete ...STORAGE_BACKEND` → 显式 `='fs'`(主动 delete 会绕过钉值,须自钉)。
- **`tests/storage-factory.test.mjs`**:默认语义断言改「默认=redis」(typeof 断言,懒连接不触发 IO,conn.mjs:26 仅方法首调才 connect → 无 redis 不挂);fs 用例显式钉 fs。
- **收尾**:实现后跑全套确认精确受影响集全绿。

### E. 文档(redis 一等/fs 二等叙事)
- `README.md`:81、111;`docs/ARCHITECTURE.md`:21、55、67、68、219;`CHANGELOG.md` 加 `### Changed`。
- 改述:redis 为默认/主路径(全面迁移目标)+ 启动健康检查 fail-fast;fs 为**二等公民**保留(零依赖、显式回退、测试后端)。
- **`docs/superpowers/`、`docs/archive/` 历史归档不改**;验证 grep 收窄 pathspec 排除它们。

## 复用的现有范式
- userConfig 声明 `plugin.json:19-24`;.mcp.json env 转发现有 `${user_config.SCOPE}` 行。
- redis 懒连接 + 有界快速失败:`conn.mjs`(reconnectStrategy retries≥2 抛错 conn.mjs:21、connectTimeout 2000)——健康检查直接复用。
- redis 契约 skip gate:`tests/contract/redis-kv.test.mjs:17-42`。

## 验证
1. **单测(无 redis)**:`cd plugins/neighbors && npm run test:node` 与 `bun test tests/` 全绿(D 钉 fs;redis 契约 SKIP;storage-factory 默认=redis 不连接)。
2. **默认后端**:清空 `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND*` → `backendFor('KV')` 打印 `redis`;设 `=fs` → `fs`。
3. **fail-fast(核心)**:`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis CLAUDE_PLUGIN_OPTION_REDIS_URL=redis://127.0.0.1:6390 node mcp/neighbors-server.mjs` → server **非零退出**并打印清晰原因(非 hang、非带病);同样命令跑 idle-rewake → **快速退出不挂**。
4. **hook 注入实测**:装插件、配置选 fs,确认 on-session-start 与 MCP server 都读到 fs(一致注入,无后端分裂)。
5. **端到端(有 redis)**:起 redis,`list`/`send`/`status` 走 redis;配置切 fs 两侧一致走 fs。
6. **文档回归**:`git grep -n "默认.*fs\|零依赖\|FS 是默认" -- README.md docs/ARCHITECTURE.md CHANGELOG.md plugins/neighbors/lib/storage/`(排除 docs/superpowers、docs/archive)无遗漏。

## 提交粒度(fine-grained,pathspec,绝不 git add -A)
A+B+F 一提交(feat:redis 默认 + 回退旋钮 + 启动健康检查);C 一提交(chore:redis 转一等依赖);D 一提交(test:钉 fs 默认);E 一提交(docs)。每阶段落绿即提交。
