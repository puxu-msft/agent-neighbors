#!/usr/bin/env bun
// claude-remote-3rd/ccr-ingress/server.mjs — 兼容 shim(路径稳定,E2E 入口不变)。
//
// 历史上这里是单体 256 行 ingress;重构成模块化 workspace 后,实现搬进 src/ + bin/。
// 本文件保留为**稳定入口**:邻居 olive-hawk 的 E2E 集成(e2e-joint.sh)依赖 `bun claude-remote-3rd/ccr-ingress/server.mjs` + env `CCR_TLS=1 CCR_PORT=8788`。顶层裸 import 副作用即起监听,行为与重构前逐字一致。
//
// 架构总览见 README.md;被动入口实现见 bin/ingress.mjs;自治驱动器见 bin/drive.mjs + src/driver.mjs。
import "./bin/ingress.mjs";
