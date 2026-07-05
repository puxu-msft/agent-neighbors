---
name: intercom-sweep
description: 当你重命名/删除一个有名字的符号(尤其 MCP 工具名/导出函数名)、修一处归一化或相等比较类 bug、做 blanket find-replace、或将要声称「扫干净了/无残留/全改完了」之前使用。散点引用与多比较点会在你没想到的文件里静默漏改。
---

# intercom-sweep —— 散点引用的全仓兜底

## 核心原则

改一个**会被多处文本引用的名字**,或修一处**根源在比较粒度**的 bug,它的波及面**远大于你眼前的代码调用点**。逻辑导向的对抗复审(哪怕很强)会**系统性忽略纯文本/枚举引用**——它盯 handler 对不对、测试有没有弱化,不盯文档表和白名单。**唯一可靠兜底:声明完成前,对该符号/字段做一次「全仓、全类型」精确 grep + 逐 hit triage。** 这是强制收尾步,不是可选。

**违反字面=违反精神。** 「我改过的文件都扫了」「子目录里 grep 是 0」都不算——必须 grep **仓库根**、扫**全域**。

## 何时用
- 重命名 / 删除任何有名字的符号:MCP 工具名、导出函数、配置键、事件名。
- 修「在错误粒度上比较值」的 bug(完整 ULID vs 6 位 shortRef、归一化键不一致)。
- 任何 blanket find-replace / 批量改名 / 清理。
- **将要下「失败 / 通过 / 干净 / 0 残留」结论之前**(空/0 可能只是没扫到目标)。

## 强制动作:一次全仓全类型 grep

```bash
# 从仓库根 . 扫,不是枚举子目录;覆盖代码+文档+manifest
grep -rnE "\b<symbol>\b" . \
  --include='*.mjs' --include='*.js' --include='*.ts' \
  --include='*.md' --include='*.json' \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=worktrees
```

- **grep `.`(仓库根),不是 `plugins/ docs/ tests/` 枚举子目录。** 根级 `marketplace.json`/`CLAUDE.md`/`README.md` 与各插件根的 `README.md`/`CHANGELOG.md`/`plugin.json` 散落在不同层级——子目录限定的 grep 会漏掉它们(本仓库实证:同一会话漏网咬了 4 次,第 4 次正因 grep 写成枚举子目录)。monorepo 化后层级更多,从仓库根扫更是唯一可靠。
- **不只扫你改过的文件——扫全仓。** 漏网恰恰在你没想到的文件。
- **grep 的 `--exclude`/`grep -v` 排除面本身就是盲区。** 为「避让同伴 WIP」「跳过 archive」而在 sweep 里排除某目录(如 `exp/`、`refs/`)时,警惕把**该 triage 的**也一并滤掉了——「豁免编辑」≠「豁免检查」:一个路径可以是「不该我改的同伴域」却仍有**因我的改动而断的链**需要登记甚至代修(本仓库实证:一次文档迁移在 sweep 里排除了 `exp/`,漏掉 `exp/` 两个指向被迁 docs 的 live 断链,收尾复审才抓出)。**先无排除地全扫、再对每个 hit 判「改/登记/豁免」,而不是在 grep 阶段就用排除预判掉。**
- 修比较类 bug 时,grep 的是**被比较的字段/值**,逐处一致地修,最好让它们走同一个归一化函数。

## 逐 hit triage(别一刀切替换)

| hit 类别 | 处理 |
|---|---|
| 改名目标 | 改 |
| **同形无关**(`read(id)` 锁存储、`readJson`、`readCursor`、`unread`、`readonly`、file-read helper) | **不改** |
| **历史档案**(`docs/archive/`、CHANGELOG 旧条目、ACCEPTANCE 真机记录) | **按当时事实保留**,只改「描述当前状态」的活文档 |
| 别的 worktree(`.claude/worktrees/*`) | 非本工作树,不碰 |

## 本仓库特有的非代码面(最易漏)

改一个 MCP 工具名 / 导出符号,务必同步这些**非代码面**:

- **skill 的 `allowed-tools` 白名单**——这是**能力门**:工具改名后白名单没跟上 → 新名工具不在白名单 → agent 根本调不出来;且常有「allowed-tools 严格等于 handler 键」的漂移测试钉死它。
- **persona / SessionStart 注入文案**——列工具清单的地方。
- **文档表**——`plugins/intercom/docs/ARCHITECTURE.md` 的工具表、插件 `README.md`、`docs/README`、索引。
- **测试名字串**——`test('readBlock: ...')` body 已改调 queryBlock、名字还叫 readBlock;集成测试直接 `handlers.read(...)` 而非工具注册。
- **注释 + manifest**——枚举工具的注释、`.mcp.json`/`plugin.json`/`marketplace.json`。
- 删符号时:grep 确认**零消费者**再删;注释里对已删符号的悬空引用(「X 是 readLine 的变体」而 readLine 已不存在)一并清。
- **生成物/镜像**(若有):由 build 生成、是源的派生 → grep 时**排除生成物、盯源**。破坏性改名值得在 CHANGELOG 记一条。

## Red Flags —— 看到这些念头,停,回去 grep 全仓

- 「我改过的文件应该都覆盖了」
- 「子目录里 grep 显示 0,扫干净了」
- 「这看着像无关的同形词,跳过」(可能是真目标)
- 「逻辑复审过了,文本引用问题不大」
- 「命令返回空,说明这东西不存在了」(可能命令没真 exec——看裸 stderr + exit code)

**以上每一条都意味着:从仓库根做一次全类型 grep,逐 hit triage,再下结论。**

## 关联
- 与「测行为不测模板文本」「wire 判据用独立 oracle」同属 [[intercom-test-discipline]] 的兄弟纪律。
- 收尾全仓 audit 是 [[spec-plan-exec-workflow]] 的 verify 阶段的一部分。
- 改名后别忘把机制更新进活文档(ARCHITECTURE 工具表)。
