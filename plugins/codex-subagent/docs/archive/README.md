# `docs/archive/` — codex-subagent 归档文档

陈旧的常驻文档(完成特性的 spec/plan、被取代的顶层文档、已兑现的审查意见)归档于此,**而非删除或原地弃置**——既不误导「当前如何/为什么」,也不抹掉「当时怎么想的」历史。

## 归档流程

1. **判定**:一份常驻文档不再是「当前如何/为什么」的权威时(其结论已实现/被取代/过时),归档而非删。
2. **保历史**:若文档尚未提交,先 `git add -- <file> && git commit`(dont-lose-history),再 `git mv` 到本目录,使 `git log --follow` 可追。
3. **加 banner**:归档文件头部加现状注解——现状分类(已兑现/被取代/过时/部分成立)+ 为何不再权威 + 指向现状活文档(ROADMAP / ARCHITECTURE / ADR / CHANGELOG)。**正文原样保留、不重写**;误导性强的句子可加删除线,但不删内容。
4. **修入站指针**:全仓 grep 该文件的引用,把活文档里的入站指针指向归档新路径或直接指向现状活文档;登记本索引。

## 已归档

- [REVIEW.md](REVIEW.md) — 2026-07-06 外部审查(对标官方 codex 插件)。**已兑现**:P1–P6 + §5 driver-face 建议全部 shipped(见 [CHANGELOG](../../CHANGELOG.md) / [ADR-034](../../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md))。归档于 2026-07-10。
