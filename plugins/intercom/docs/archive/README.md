# 设计归档（时点快照）

> ⚠️ **这些是逐特性的时点设计/计划文档，按当时状态写就，可能含已被取代的命名与方案**（例如旧的 jsonl 存储、`neighbors_*` 工具名、`mcp__plugin_neighbors_neighbors__*` id）。它们仅供**溯源**——理解某个决策"当时为什么这么定"。
>
> **当前实现以 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) 为准**；二者冲突时信 ARCHITECTURE。

## 内容

- [`00-origin-想法.md`](00-origin-想法.md) —— 最初的需求与原则（含早期 jsonl/`@apple` 设想，后被 file-per-message 取代）。
- [`messages-centralization-followups.md`](messages-centralization-followups.md) —— 文案集中化（messages.mjs）的历史进度记录（**已完成**；含旧路径 `common/lib/` 与旧工具名 `DESC_LOCK_LIST` 等，当前文案目录真值是 `messages.mjs` 本身）。
- [`specs/`](specs/) —— 各特性的设计规范（已评审修订）。
- [`plans/`](plans/) —— 对应的实现计划（TDD 步骤）。
- [`memory/`](memory/) —— 从跨插件记忆库（`docs/memory/`）归档进来的、**intercom 专属的 landed/过时项目记忆**（其活内核已迁入活文档，仅存溯源；如 [`memory/storage-1b-carried-followups.md`](memory/storage-1b-carried-followups.md) storage 抽象重构，测试隔离内核已入 [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md) §测试约定）。
- **近期重大架构设计 / 决策记录**（顶层 `*.md`）：
  - [`channel-centric-architecture-design.md`](channel-centric-architecture-design.md) —— channel 中心架构完整设计（**已实现**，见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) §7a/§8/§10）：三层消息、Redis 单后端、删 idle-rewake/wait/去重/FS、lock 同步等待、reply 消解。
  - [`storage-ports-refactor-design.md`](storage-ports-refactor-design.md) —— 存储层 6 端口重构设计（**已实现**，见 ARCHITECTURE §5）。
  - [`wake-direction-keep-asyncrewake.md`](wake-direction-keep-asyncrewake.md) —— 唤醒架构候选 A（**未采纳**，channel-centric 取而代之）。
  - [`wake-direction-keep-channel.md`](wake-direction-keep-channel.md) —— 唤醒架构候选 B（**已被取代**，被 channel-centric 完整设计实现）。
  - [`alias-claim-kv-decouple-design.md`](alias-claim-kv-decouple-design.md) —— 别名认领与锁子系统解耦设计（**已实现**，见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) §5/§11：AliasStore 独立 KV `alias:<alias>`、不再寄生 LockStore）。
  - [`lock-reply-hook-unification.md`](lock-reply-hook-unification.md) —— Lock/Reply 等待 → asyncRewake 钩子统一（**已实现后又被 channel-centric 取代**：asyncRewake/reply-wait/lock-async 现已删，lock 改同步阻塞、reply 消解为线程化）。

按时间/特性：初始插件（`2026-06-12-neighbors-*`）→ 命令与协作 skill、惰性创建、死会话 GC、userConfig、跨 worktree 作用域（`2026-06-13-*`）→ 存储抽象 6 端口重构与 Redis 化（`2026-06-16-storage-*`、`2026-06-18-fs-to-redis-*`）、构建/安装返工（`2026-06-17-build-install-*`）、messages 双语模板引擎（`2026-06-17-messages-*`）、read→query 重设计（`2026-06-17-neighbors-query-*`）、lock subscribe-wake + wait 改造与身份输入接受 sid（`2026-06-23-*`）。这些**完成特性的设计/计划快照**均在 `specs/`、`plans/` 下（原暂存于 `docs/superpowers/`，完成后归此）。零散的小增强（状态新鲜度、限频、注册表韧性等）未单独建档，直接见 [CHANGELOG](../../CHANGELOG.md) 与 ARCHITECTURE。

---

## 归档流程（何时 / 怎么）

> 收尾纪律的一环：当一份常驻文档不再反映现状，**不是删掉、也不是留在原地误导**，而是**移进本目录 + 加现状注解**，把"当时怎么想的"保留为可溯源的历史。

### 何时归档

一份文档应移入 `docs/archive/` 当它从「权威」退化为「仅供溯源」：

- **完成特性的设计 spec / 实现 plan**：一个特性合入 main 后，其 spec/plan 即成时点快照 → 归档（in-flight 时可暂存别处，**完成即归此**）。
- **顶层常驻文档内容已被取代**：被新架构 / 决策替换、含已删机制或改过的命名 → 归档。
- 自检一句：**「它还是『当前如何 / 为什么』的权威吗？」** 若答案是「不再是、只剩溯源价值」→ 归档。（仍是当前权威的——如 ARCHITECTURE、README、当前用法文档——不归档，按[回写活文档](../../CLAUDE.md)纪律就地更新。）

### 怎么归档（步骤）

1. **`git mv`** 进 `docs/archive/`：spec→`specs/`、plan→`plans/`、其它顶层 md→archive 根。
2. **修所有入站指针**（rename-grep-all-surfaces）：`grep -rn '<文件名>'` + 其原路径，把 ARCHITECTURE / README / CLAUDE.md / `docs/memory/` / 其它文档里指向它的链接改到新 archive 路径；并修被移动文档**内部**残留的旧路径显示文本。漏一个就是死链。
3. **加头部归档 banner**（紧贴 H1 下一行，2–4 行）：
   - **现状**四选一：`已实现且仍为当前设计` / `已实现、其后被取代` / `部分沿用、部分被取代` / `未采纳·被证伪`。
   - **为什么过时 / 被什么新决策或证据取代**——要**具体**（哪个架构/决策/证据替换了它），不是泛泛一句"已过时"。
   - 指针：当前实现以 `ARCHITECTURE.md`（相对路径：顶层用 `../`、`specs/`+`plans/` 用 `../../`）为准，演进史见 `CHANGELOG`。
   - 文档**已有**状态头时：**就地升级**补缺失的「为什么/被什么取代」叙事，**别叠加**第二个 banner。
4. **关键处删除线**：仅对正文里把已过时机制当**当前事实**陈述的最具误导句用 `~~…~~` + 极简「(现：X)」。**克制**——每份 0–3 处，别给每个旧名都划线。
5. **保留全部历史正文**——**不重写、不删段**。快照的价值正是「当时怎么想的、为什么这么定」；注解层（banner + 删除线）让读者一眼看清它**如何**被取代，而非抹去历史。
6. **登记索引**：在本文「内容」区登记新归档项（含一行现状）；确保 docs/ 顶层索引（[docs/README.md](../README.md)）不再把它当现行文档。
7. **准确优先**：现状去 ARCHITECTURE / CHANGELOG 核实，**勿臆造 commit SHA / 数字**。

### 规模化（一次归档多份）

派并行子代理（每批 6–8 份），统一给：上面的 banner 模板 + **演进图谱**（supersession map：列出各旧机制/命名→现行的映射，如 FS 后端已删、`neighbors_*`→`chat`、`read`→`query`、`lock_list`→并入 `list`、`common/lib`→`plugins/intercom/lib`）+「**保留正文、不重写、删除线克制**」铁律。子代理先读 ARCHITECTURE/CHANGELOG/本文取准确事实。主线**抽验**风险最高的判定（尤其「未采纳/被证伪」——误判会抹掉实际落地的设计），再细粒度提交。
