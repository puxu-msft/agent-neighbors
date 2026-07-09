#!/bin/sh
# intercom — 选一个 JS runtime 并 exec 传入的入口脚本(hooks 与 mcp server 共用)。
#
# 为何存在:CC 展开 hooks command 里的 `${user_config.RUNTIME}` 时不回落 userConfig 的 default,
# 未显式设 RUNTIME 时 command 报 `Plugin option "RUNTIME" isn't set` 致四钩子全废(实测根因)。
# 本包装把 runtime 选择从「CC 变量展开」解耦到脚本自身,让缺省也能跑。
#
# 心智模型:probe(bun→node)是 default 的唯一真源;两个 env 只是「经 command -v 校验后」的可选覆盖
# (呼应 lib/config.mjs「不信任 env 默认导出」——env 未设时是空串、非 default,绝不可裸 exec "$空串")。
#   ① $INTERCOM_RUNTIME              —— 唯一可靠的统一覆盖:settings.json env 里设一次,hooks 与 mcp 皆继承
#   ② $CLAUDE_PLUGIN_OPTION_RUNTIME  —— CC 注入 user_config 的约定名;仅当用户显式设 RUNTIME 才为非空
#   ③ bun / ④ node                  —— 探测(default 真源)
# 每个 env 候选须「非空 且 command -v 可解析」才采纳——一条规则挡住空串、CC 透传的未展开字面量
# `${user_config.RUNTIME}`、拼错/不存在的 runtime(如 deno),任一非法都静默落回 probe,绝不 exec ""。
#
# exec 是承重的:替换进程映像但不触碰 fd 0/1/2(MCP stdio transport 不断)、PID 不变(CC 仍当直接子进程管理、
# 关闭 kill 到 runtime 本体、不留孤儿、不破坏 exitOnDisconnect 的 stdin-close 自退)、透传退出码/env/argv。
# 绝不用 `&`/子 shell 代替 exec。

for cand in "$INTERCOM_RUNTIME" "$CLAUDE_PLUGIN_OPTION_RUNTIME"; do
  [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && exec "$cand" "$@"
done
command -v bun  >/dev/null 2>&1 && exec bun  "$@"
command -v node >/dev/null 2>&1 && exec node "$@"

# 找不到任何 JS runtime:环境问题,重试无益,绝不阻塞会话(退出码 0)。
echo "[intercom] no JS runtime (bun/node) found; hook/server skipped" >&2
exit 0
