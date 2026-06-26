# Changelog / 变更日志

All notable changes to **claude-remote-3rd** are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow [SemVer](https://semver.org/). Each entry is written English-first with a Chinese mirror, per the project's documentation convention.

**claude-remote-3rd** 的重要变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/),版本遵循 [SemVer](https://semver.org/)。按本项目文档约定,每条目英文在先、附中文镜像。

## [0.1.0] — 2026-06-26

First consolidated release: three reverse-engineered third-party servers — `ingress` (CCR data plane), `control` (RC bridge control plane), `sessions` (Managed Agents `/v1/sessions` backend) — promoted from loose experiments into one in-repo project, unified by the four-role taxonomy and composed into a real-worker end-to-end demo.

首个整合版:三个逆向出来的第三方 server——`ingress`(CCR 数据面)、`control`(RC bridge 控制面)、`sessions`(Managed Agents `/v1/sessions` 后端)——从零散实验提升为仓库内一个项目,由四角色 taxonomy 统一,并组合成真 worker 端到端演示。

### Added / 新增
- `claude-remote-3rd/` project with a bilingual orientation README (four-role taxonomy, one-engine/three-surfaces, the execution-location spectrum), pointing at the shared `exp/patch-full-claude-binary/extract-bundle.mjs` (the canonical Bun-binary extractor).
- `control/scenarios/e2e-joint.mjs`: the full third-party bridge E2E in **one bun process** — `control`'s control plane + orchestrator spawn a real `claude` worker that connects to an in-process `ingress` data plane and runs a real turn (`assistant: "E2E-OK"`, `result success`). Billing-gated (`RC_E2E_BILL=1`).
- `control` 3-tier `test-selfcheck.mjs` + `scenarios/spawn-contract.mjs` (no-billing contract guards).
- 新增 `claude-remote-3rd/` 项目:双语定位 README(四角色 taxonomy、一引擎三面、执行位置谱系),指向共享的 `exp/patch-full-claude-binary/extract-bundle.mjs`(标准 Bun 二进制提取器)。
- `control/scenarios/e2e-joint.mjs`:**单 bun 进程**内的完整第三方 bridge E2E——`control` 控制面 + orchestrator spawn 真 `claude` worker、连上进程内 `ingress` 数据面、跑真回合(`assistant: "E2E-OK"`、`result success`)。计费加闸(`RC_E2E_BILL=1`)。
- `control` 三层 `test-selfcheck.mjs` + `scenarios/spawn-contract.mjs`(零计费契约守卫)。

### Changed / 变更
- `control`: the single-file `bridge-server.mjs` was split into named-export modules (`src/{log,state,work,http-util,data-plane,control-plane,operator,server,orchestrator}.mjs`) + `bin/` entrypoints, mirroring `ingress`. Behavior is byte-identical (selfcheck tier 3).
- `control` now consumes the spawn contract **directly from `ingress/src/spawn.mjs`** — eliminating the duplicated `spawnArgsFor` (previously two copies kept manually in sync).
- The joint E2E moved from a multi-process shell driver (`e2e-joint.sh` + path-spawn + wire-log grep) to in-process promises.
- `control`:单文件 `bridge-server.mjs` 拆为具名导出模块(`src/{…}.mjs`)+ `bin/` 入口,对齐 `ingress`;行为逐字节不变(selfcheck tier 3)。
- `control` 现**直接从 `ingress/src/spawn.mjs`** 消费 spawn 契约——消除重复的 `spawnArgsFor`(原先两份手动同步)。
- 联合 E2E 从多进程 shell 驱动(`e2e-joint.sh` + path-spawn + grep wire-log)改为进程内 promise。

### Provenance / 出处
- Reverse-engineered from a locally-installed `claude` — `ingress` analyzed against **2.1.181**, `control` against **2.1.191**. Raw binary extraction and runtime secrets (TLS certs, wire logs) stay git-ignored / local-only.
- 逆向自本地安装的 `claude`——`ingress` 逆 **2.1.181**、`control` 逆 **2.1.191**。原始二进制提取与运行时机密(TLS 证书、wire log)保持 git-ignore / 仅本地。

### History before consolidation / 整合前的里程碑
The members carry their own findings; the stack's empirical lineage: **L1** worker connects to a fake ingress (approved-host TLS bypass) · **L2** inject stream-json drives a real turn · **L3** the full control⨝ingress bridge E2E. Provenance forgery (`origin: peer/channel`) is sealed in the binary; the dummy-auth boundary is the relay only —the model channel is user-owned and out of scope.

各成员各自带 findings;本栈的实证脉络:**L1** worker 连上假 ingress(approved-host TLS 旁路)· **L2** 注入 stream-json 驱动真回合 · **L3** 完整 control⨝ingress bridge E2E。provenance 伪造(`origin: peer/channel`)在二进制里封死;dummy-auth 边界只覆盖 relay——模型渠道由用户自管、属域外。
