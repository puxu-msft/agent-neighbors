---
name: mcp-json-project-dir-default
description: 项目根 .mcp.json 引用项目内脚本必须用 ${CLAUDE_PROJECT_DIR:-.}/，裸 ${CLAUDE_PROJECT_DIR} 只在插件 .mcp.json 才自动替换
metadata:
  type: reference
---

Claude Code 的 `.mcp.json` 里用 `${VAR}` / `${VAR:-default}` 做环境变量展开，展开取的是 **CC 自身进程环境**（不是它注入给被 spawn server 的环境）。

**关键不对称：** `CLAUDE_PROJECT_DIR` 被设进**被 spawn server 的环境**、但**不在 CC 自身展开环境**里。所以：
- **插件** `.mcp.json`：裸 `${CLAUDE_PROJECT_DIR}` / `${CLAUDE_PLUGIN_ROOT}` 由插件上下文**直接替换**，可裸用。
- **项目根 / 用户级** `.mcp.json`：裸 `${CLAUDE_PROJECT_DIR}` 展开为空 → 路径漏出字面量 `${CLAUDE_PROJECT_DIR}` 拼到 cwd 后 → `Cannot find module .../​${CLAUDE_PROJECT_DIR}/...` → MCP error -32000 Connection closed。**必须带默认值**：`"${CLAUDE_PROJECT_DIR:-.}/exp/foo/server.mjs"`。

**Why:** 我把一个实验探针注册进项目根 `.mcp.json` 用了裸 `${CLAUDE_PROJECT_DIR}`，CC 报 -32000 Connection closed；查 mcp-logs 才见真因是变量没展开（非 worktree、非 node_modules）。

**How to apply:** 项目根/用户级 `.mcp.json` 引用项目内脚本一律 `${CLAUDE_PROJECT_DIR:-.}/...`；移进插件再去掉默认值。cwd 虽实测=项目根但文档不承诺，别只靠相对路径裸赌 cwd；server 内要再解析路径就读 `process.env.CLAUDE_PROJECT_DIR` 或 MCP `roots/list`。来源：code.claude.com/docs/en/mcp.md。
