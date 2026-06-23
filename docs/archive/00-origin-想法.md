# 想法

> ⚠️ **已归档·时点快照(仅供溯源)。** 这是项目最初的需求与原则,勾勒出「AI Agent 会话间无人工介入互发消息」的愿景。
> **现状:愿景已实现、但其设想的存储/命名/产品名几乎全被取代**——`.claude/neighbors/xxx.jsonl` 按行追加从未落地(先改 file-per-message/maildir,再到 6 端口存储抽象,最终为 **Redis 单后端**,FS 后端已整体删除);产品名 `neighbors`/概念「邻居」已全面改名为 **`intercom` 插件 + 「同伴」**;投递不再靠 hook 监听 FS 目录,而是 **`channel` server 实时推送(wake:true)+ 钩子投递(wake:false)** 的双轨。当前实现以 [`ARCHITECTURE.md`](../ARCHITECTURE.md) 为准,演进史见 [CHANGELOG](../../CHANGELOG.md)。
> 本文含的已被取代命名/机制:`jsonl` 追加存储、`.claude/neighbors/` 目录、`@apple`/`banana` 别名样例、产品名 `neighbors`。

用户希望设计一个 claude plugin + plugin marketplace，该插件允许在无需人工介入的情况下，AI Agent 会话向同项目的其他 AI Agent 会话发送消息。可以是广播，可以是点对点消息。

基本思路：
- 发送者通过写入 ~~project-level .claude/neighbors/xxx.jsonl 文件~~（现：写 Redis 存储层端口，无 jsonl、无 FS）投递消息。如 “@apple 我 banana 要修改 a.rs 了，如果你也要改，等我完成后通知你”
- 接收者通过 ~~hook 监听 project-level .claude/neighbors/ 目录下的消息文件~~（现：channel server 实时推送 + 钩子读 Redis 投递），收到消息后在下一次发往模型的上下文中附上消息内容。

# 原则

- 文档、注释等用中文
- 全面设计，可以采用标准 superpowers workflow 逐步规划
- 随时引入 subagent audit/review/check design/plan/doc/impl./fix，注意保持怀疑态度，对报告内容复核后再决定是否采纳
