---
name: syntax-check-not-await-import
description: 验脚本语法别用 await import()(会执行模块顶层副作用);用 node --check;跑任何脚本前先确认其副作用(spawn/占端口/写共享文件)
metadata: 
  node_type: memory
  type: feedback
  originSessionId: aa551599-f26e-4e6c-9e64-b010d808e36c
---

想「语法检查」一个脚本时,**绝不要用 `await import('./x.mjs')`**——ESM import 会**执行模块顶层代码**。若该模块顶层有副作用(起 server、spawn 子进程、写文件),import 就把它**真跑起来**了。

**纯语法校验用 `node --check <file>`**(只 parse、不执行、不解析 import)。

**战例(2026-06-25,claude-remote-3rd/ingress 重构)**:我写了一个循环 `bun -e "await import('./scenarios/X.mjs')"` 想批量验语法,结果把 3 个 scenario **真跑了**——每个经 Driver 起了 TLS ingress 占 8788、spawn 真 claude worker(真计费 ~$1)、并往共享的 `findings/wire-log.jsonl` 追加 68 行污染,**还违背了「短起 8788 前先 ping 邻居」的承诺**(幸而邻居那段没用 8788,虚惊)。

**两条教训**:
1. 工具的副作用要先想清楚:`import`=执行;`node --check`=只验语法;`bun build --target=node x >/dev/null`=验可打包但不执行。
2. **共享树里,「跑任何脚本」前先确认它会不会 spawn / 占端口 / 写共享文件**——会的话等于动共享资源,跑前必协调(`ss -ltn` + ping 邻居)。这是项目 CLAUDE.md「主工作树被多会话共享」纪律的「核实零冲突再动手」在脚本执行面的具体化:别把「我只是快速验一下」当无副作用。

**收尾正道**(若已闯祸):进程全清→`ss` 确认端口释放→按 session/时间戳**精确剔除**自己追加的污染、恢复邻居证据→留备份→**主动坦白**邻居并请其独立核实(别只报「我修好了」)。见 skill `git-preference:coordinating-a-shared-git-worktree`（共享树协调 + 按归属收尾 triage）。
