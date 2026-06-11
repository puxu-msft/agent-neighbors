# 想法

用户希望设计一个 claude plugin + plugin marketplace，该插件允许在无需人工介入的情况下，AI Agent 会话向同项目的其他 AI Agent 会话发送消息。可以是广播，可以是点对点消息。

基本思路：
- 发送者通过写入 project-level .claude/neighbors/xxx.jsonl 文件投递消息。如 “@apple 我 banana 要修改 a.rs 了，如果你也要改，等我完成后通知你”
- 接收者通过 hook 监听 project-level .claude/neighbors/ 目录下的消息文件，收到消息后在下一次发往模型的上下文中附上消息内容。

# 原则

- 文档、注释等用中文
- 全面设计，可以采用标准 superpowers workflow 逐步规划
- 随时引入 subagent audit/review/check design/plan/doc/impl./fix，注意保持怀疑态度，对报告内容复核后再决定是否采纳
