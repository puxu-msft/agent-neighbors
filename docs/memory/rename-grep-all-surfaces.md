---
name: rename-grep-all-surfaces
description: 重命名/删除一个有名字的符号（尤其 MCP 工具名）会波及非代码面——skill allowed-tools 白名单（能力门）/persona 文案/文档表/测试名串/注释/json manifest；逻辑导向的对抗复审系统性漏掉这些；唯一可靠兜底=声明完成前对该符号做一次全仓全类型 grep + 逐 hit triage（区分改名目标 vs 同形无关 read(id)/readJson/unread）
metadata:
  node_type: memory
  type: feedback
  originSessionId: 0e8dc68a-557c-4dcf-aeed-09f30bd4ba83
---

重命名或删除一个**有名字的符号**——尤其是会被多处文本引用的名字，如 MCP 工具名、导出函数名——它的引用面**远大于代码调用点**，会散落进一堆**非代码面**：

- **skill 的 `allowed-tools` 白名单**（这是**能力门**：工具改名后白名单没跟上 → 新名工具不在白名单 → agent 根本调不出来；且常有「allowed-tools 严格等于 handler 键」的漂移测试钉死它）。
- **persona/SessionStart 注入文案**（列工具清单的地方）。
- **文档表**（ARCHITECTURE 的工具表、README、索引）。
- **测试的名字串**（`test('readBlock: structure', ...)` body 已改为调 queryBlock、名字还叫 readBlock）、**集成测试**（直接 `handlers.read(...)` 而非工具注册）。
- **注释**（枚举工具 `send/list/status/read/lock` 的、解释「X 是 Y 的变体」的）、**json manifest**（.mcp.json/plugin.json/marketplace.json）。

**为什么对抗复审兜不住**：logic/行为导向的 reviewer（哪怕很强）盯的是「handler 对不对、测试有没有弱化、边界全不全」，会系统性**忽略纯文本/枚举引用**。本会话 read→query 重构，这类漏网咬了**四次**——`mcp-server.test` 的集成测试、`hook-session-start` 的 persona 工具清单断言、`ARCHITECTURE.md` 表 + 多处注释、**根 `README.md` 工具表 + docs/README 枚举**——前三次在各轮复审/最终 grep 才揪出，第四次尤其讽刺——就发生在我**已写下本条教训之后**：那次「全仓 grep」仍把范围写成 `plugins/ tests/ common/ docs/` **枚举子目录**，而 `README.md`/`CHANGELOG.md`/`marketplace.json` 在**仓库根**、不在任何子目录下 → 被自己的「兜底」漏掉，最后由对等会话 grep 到。

**唯一可靠兜底**：**声明完成前**，对被改/删的符号做**一次全仓、全文件类型**的精确 grep，逐 hit triage：

```
grep -rnE "\b<symbol>\b" . --include=*.mjs --include=*.md --include=*.json \
  --exclude-dir=node_modules --exclude-dir=.git   # 若仓库有生成物/镜像再加 --exclude
```

- **grep `.`（仓库根）、不是枚举子目录**——根级 `README.md`/`CHANGELOG.md`/`marketplace.json`/`package.json` 不在 `plugins|tests|common|docs` 下，子目录限定的 grep 会漏掉它们（本会话第四次漏网正是此因）。
- 不只 grep 你**改过的文件**——要扫**全仓**（漏网恰恰在你没想到的文件）。
- **逐 hit 分类**：改名目标 vs **同形无关**（锁存储的 `read(id)`、`readJson`、`readCursor`、`unread`、`readonly`、file-read helper……）；**历史档案**（`docs/archive/`、CHANGELOG 旧条目、ACCEPTANCE 真机记录）按当时事实**保留不改**，只改「描述当前状态」的活文档；别的 worktree（`.claude/worktrees/*`）非本工作树、不碰。同形词很多，别一刀切替换，也别因为「看着像无关」就跳过真目标。
- 删除符号时同理：grep 确认**零消费者**再删，且注释里对已删符号的引用（「X 是 `readLine` 的变体」——`readLine` 已不存在）是悬空引用，一并清。
- **生成物 / 镜像**（bundle、编译产物、字节拷贝镜像）由 build 生成、是源的派生——grep 时**排除生成物、盯源**（否则要么改了源还得去改一堆生成副本，要么被生成物的旧字节误导）。破坏性改名值得在 CHANGELOG 加一条（活文档），别只改代码。（本仓库现已**无 bundle / 镜像**，见 `docs/ARCHITECTURE.md` §14；此条对任何有生成物的仓库适用。）

判据：凡「改一个会被文本引用的名字」，**grep-all-surfaces 是收尾的强制步**，不是可选。与 [[fix-all-comparison-sites]]（归一化/比较点类 bug 全仓逐处修）同源——都是「散点引用必须全仓兜底」，前者针对比较语义、本条针对符号重命名/删除的非代码面 fan-out。也呼应 [[completion-updates-docs]]（完成时把机制更新进活文档，如 ARCHITECTURE 工具表）。
