# in-project-memory

一个 Claude Code mod：让每个项目的自动记忆住在项目里，即 `<项目根>/.claude/memory`。

## 它做什么

每次会话启动（`session.start`）时：

1. 项目根取启动目录所在 git 仓库的规范根：linked worktree 映射到主工作树，子模块是自己的根，不在 git 里就是启动目录本身。这与 Claude Code 给默认记忆目录取 key 的方式一致，所以各 worktree 共用一份记忆。
2. 在 `<启动目录>/.claude/settings.local.json` 里把 `autoMemoryDirectory` 设成 `<项目根>/.claude/memory`，这是官方用来挪动自动记忆的设置，下次启动生效。设置先写，写不进去就什么也不搬，记忆留在 Claude Code 还在读的地方。
3. 把默认目录 `<配置目录>/projects/<key>/memory` 里的东西搬过去：同名且字节相同的丢掉搬来的那份；同名不同内容的（`MEMORY.md` 也算）两份都留，搬来的改名为 `<stem>.merged-<yyyymmdd-hhmmss><ext>`，并在本会话里提示模型找你核对。
4. 默认目录空了就删掉。新设置要到下次启动才生效，所以 Claude Code 在本次启动里可能又把默认目录建出来，空的由下次启动删掉；还开着、仍写旧路径的会话后写的文件，也在下次启动并过来。

以下情形什么也不做：启动目录在仓库里却不是根；项目根或启动目录是用户主目录；项目或本地设置已把 `autoMemoryDirectory` 设成别的值；设了 `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE`；默认目录是个链接。`settings.local.json` 解析不了时也不动，只留一行告警。

有改动或出错时给人一行 `$.ui.log`，并经 `prompt.compose` 给模型补一段本会话的说明（本次启动时注入的记忆路径已经过时）；平常什么也不说，也从不阻塞会话。

为什么用设置而不用目录链接：经链接写入会落进项目的 `.claude/` 目录，那是受保护路径，bypassPermissions 以外的模式下每次写记忆都要确认；自动记忆目录本身不受这条保护。

## 性能与平台

- 判断全在 Claude Code 进程内经 `$` 完成，互不依赖的查询并发发出。平常的启动（设置已在、默认目录已不存在）不起任何进程，`session.start` 整段约 15–40 ms（2026-11 用 2.1.322 实测，含链上其他 hook）。
- 只有真要动文件时才起一次系统自带的 shell，把建目录、改名、删除一次做完，因为 `$.fs` 没有改名和删除。POSIX 上是 `/bin/sh`，约 10–25 ms；Windows 上是 `powershell.exe`，只调 .NET 文件 API、不碰 cmdlet，免得触发模块自动加载，约 0.5–0.7 s。每个新项目通常只发生在头两次启动。
- 不依赖 bun、node 或 Git Bash。旧版是 `bash run-js.sh` 起 bun/node 的命令 hook：Linux 上每次启动约 15 ms；Windows 的 Git Bash 里没有 bun 和 node，每次约 140 ms 而且什么也没做成。
- `settings.local.json` 先写同目录的临时文件，再由 shell 覆盖式改名，文件要么是旧的、要么是完整的新的。

## 开发

- 插件从 `~/.claude/my` 这个目录 marketplace 就地读取：改 `hooks/register.ts` 后 `/reload-plugins` 即生效；改 `hooks/hooks.json` 要重启会话。
- 类型检查：取 plugin-authoring 技能目录里 `types/claude-code.d.ts` 头部给出的 `tsconfig.json`，放在本目录之外，`files` 列上该类型文件和 `hooks/register.ts`，再 `bunx --bun --package typescript@5 tsc --project <该文件>`。
- 端到端验证：`tests/e2e.sh [场景...]`，Linux、macOS、Windows（Git Bash）同一份脚本，依赖 bash 5.1+、git 和 PATH 上的 `claude`。每个场景在临时目录里搭好假的配置目录、主目录与项目，经 `--plugin-dir` 跑 `claude -p /cost`（本地命令，不调模型；API 指向本机没人监听的端口，不向外发任何请求），再核对文件与汇报。全跑约 10 次启动，Linux 约 10 s、Windows 约 35 s；覆盖首次合并（去重、撞名改名）、第二次启动不出声、旧路径后写的文件、没有旧目录的新项目、保留设置里其他键、worktree 并到主工作树、四种不该动的情形、设置解析不了。`KEEP=1` 保留产物。
