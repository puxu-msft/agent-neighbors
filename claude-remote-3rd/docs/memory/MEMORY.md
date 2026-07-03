# claude-remote-3rd 记忆索引

claude-remote-3rd 子项目专属记忆(从根 `docs/memory/` 迁入)。语言规范见仓库根用户级 CLAUDE.md。

- [文档双语写法](bilingual-docs-claude-remote-3rd.md) — 本子项目文档双语交替（英文段→中文段，英文在先，项目排版约定）；用户母语中文
- [claude 二进制提取标准法](cc-binary-extraction-canonical.md) — 整 app 末尾连续 CJS，用 control/tools/extract-bundle.mjs→refs/claude-code-<ver>/；锚字面量非短 id
- [remote-control 与 ccr 分工](merge-remote-control-into-ccr-pending.md) — 不合并：control=控制面+协议图+observatory，ingress=数据面实证；与 amber-owl 绿灯
- [第三方 RC E2E + worker 足迹](third-party-rc-e2e-and-worker-footprint.md) — 完整 E2E 达成；worker 留本地 transcript 未注册 peer；l1 隔离三件套+凭据陷阱
- [职责分界：通信层 vs 模型渠道](third-party-scope-comms-vs-model-channel.md) — 主管通信/框架/agent 层，模型渠道用户自管 out of scope；两道非鉴权闸
- [bun:test skip 惯用法](bun-test-skip-idiom-not-node-test.md) — bun:test 用 `test.skip`/`skipIf`，不认 node:test 的 `test(name,{skip},fn)`；抄 intercom 会静默失效、依赖可用时被掩盖，改完须在依赖不可用时实跑验 skip
