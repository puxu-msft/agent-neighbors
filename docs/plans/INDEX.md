# Plans index / 计划索引

顶层 `neighbors` 仓库的实现计划,从作者的 `~/.claude/plans/` 草稿目录挪入并按内容重命名(原始的无意义代号见下,便于旧引用解析)。这里存放 **intercom 插件 / 仓库级机制** 相关的计划;`claude-remote-3rd` 子项目栈的计划就近归入 [`../../claude-remote-3rd/docs/plans/`](../../claude-remote-3rd/docs/plans/)(见该目录 `README.md`)。

Implementation plans for the top-level `neighbors` repo, moved in from the author's `~/.claude/plans/` scratch dir and renamed by content (original opaque codenames noted below so stale references still resolve). This directory holds **intercom-plugin / repo-level-mechanism** plans; plans for the `claude-remote-3rd` subproject stack live next to it in [`../../claude-remote-3rd/docs/plans/`](../../claude-remote-3rd/docs/plans/) (see that dir's `README.md`).

> **为什么有这个 INDEX / Why this file exists:** 这些计划过去以随机代号(`optimized-pondering-dolphin` 之类)命名,可能被其它文档、记忆、提交信息引用。重命名后,下表把 **代号 → 新文件名** 钉死,任何旧引用都能在此解析。代号 `optimized-pondering-dolphin` **被复用于两个不同的计划**——见下表两行,按内容/日期区分。
>
> These plans used to be named by random codename; other docs / memories / commit messages may reference them. The tables below pin **codename → new filename** so any stale reference resolves here. Note: the codename `optimized-pondering-dolphin` was **reused for two distinct plans** — see the two rows below, disambiguated by content/date.

## This directory — intercom / repo-level plans

| Date | Plan | Scope | Original codename |
|---|---|---|---|
| 2026-06-16 | [`2026-06-16-find-session-cli-backend-agnostic.md`](2026-06-16-find-session-cli-backend-agnostic.md) | `find-session-on-Redis` — make the debug CLI backend-agnostic (workspace isolation / cross-namespace design). | `cozy-jumping-umbrella` |
| 2026-06-16 | [`2026-06-16-neighbors-copy-and-semantics-fixes.md`](2026-06-16-neighbors-copy-and-semantics-fixes.md) | neighbors copy/semantics fixes (6 copy items + a single-function dead-corner fix). | `declarative-whistling-lovelace` |
| 2026-06-16 | [`2026-06-16-remove-from-param-auto-resolve-alias.md`](2026-06-16-remove-from-param-auto-resolve-alias.md) | Remove the `from` param from send/status/lock — the server auto-resolves the alias. | `cryptic-moseying-pascal` |
| 2026-06-17 | [`2026-06-17-locks-op-path-namespaces-atomic-handoff.md`](2026-06-17-locks-op-path-namespaces-atomic-handoff.md) | Enhance neighbors locks: op/path dual namespaces + subscribe notifications + atomic handoff (hardened after adversarial review). | `sharded-cooking-rabin` |
| 2026-06-17 | [`2026-06-17-locks-op-path-namespaces-atomic-handoff-review-adversarial.md`](2026-06-17-locks-op-path-namespaces-atomic-handoff-review-adversarial.md) | Adversarial review findings for the locks plan (read-only report). | `sharded-cooking-rabin-agent-ad90385472e64500c` |
| 2026-06-17 | [`2026-06-17-locks-op-path-namespaces-atomic-handoff-review-confirmatory.md`](2026-06-17-locks-op-path-namespaces-atomic-handoff-review-confirmatory.md) | Confirmatory adversarial review conclusion for the locks plan. | `sharded-cooking-rabin-agent-a8a0113e58ef25492` |
| 2026-06-17 | [`2026-06-17-merge-neighbors-channel-plugin.md`](2026-06-17-merge-neighbors-channel-plugin.md) | Merge the `neighbors-channel` plugin into `neighbors` (keep two servers) + drop the redundant `reply` tool. | `glittery-sauteeing-snowglobe` |
| 2026-06-17 | [`2026-06-17-redis-default-backend-migration.md`](2026-06-17-redis-default-backend-migration.md) | Full migration to the redis default backend (fs demoted to second-class + startup fail-fast). | `quirky-enchanting-flute` |
| 2026-06-24 | [`2026-06-24-liveness-and-alias-subsystem-refactor.md`](2026-06-24-liveness-and-alias-subsystem-refactor.md) | Liveness + alias subsystem refactor (two-state liveness · sid identity · versioned alias registry · status/beat reordering). | `declarative-coalescing-pnueli` |
| 2026-06-25 | [`2026-06-25-alias-takeover.md`](2026-06-25-alias-takeover.md) | Alias takeover implementation plan. | `steady-fluttering-sloth` |
| 2026-06-25 | [`2026-06-25-bun-native-redis-shim-migration.md`](2026-06-25-bun-native-redis-shim-migration.md) | Bun-native Redis migration (a publishable standalone shim module). | `cheeky-greeting-fiddle` |
| 2026-06-25 | [`2026-06-25-list-apis-markdown-hierarchy-query-room.md`](2026-06-25-list-apis-markdown-hierarchy-query-room.md) | `list`-family APIs → markdown hierarchy + `list_room_members` → `query_room`. | `optimized-pondering-dolphin` *(instance 1)* |
| 2026-06-25 | [`2026-06-25-ping-gated-beat-online-honesty.md`](2026-06-25-ping-gated-beat-online-honesty.md) | ping-gated beat: make `online` honestly reflect channel health. | `resilient-inventing-valley` |
| 2026-06-25 | [`2026-06-25-query-time-range-filter.md`](2026-06-25-query-time-range-filter.md) | Add time-range filtering (`since` / `until`) to `query`. | `stateless-tumbling-mist` |
| 2026-06-25 | [`2026-06-25-rename-send-body-to-message.md`](2026-06-25-rename-send-body-to-message.md) | Rename the `send` tool's public input `body` → `message`. | `robust-spinning-pie` |
| 2026-06-27 | [`2026-06-27-room-storage-hash-members-manage-room.md`](2026-06-27-room-storage-hash-members-manage-room.md) | Room storage: HASH-ify members + unify `list_rooms` + `manage_room` behavior consolidation. | `optimized-pondering-dolphin` *(instance 2 — codename reused)* |
| 2026-07-06 | [`2026-07-06-docs-relocation-and-marketplace-rename.md`](2026-07-06-docs-relocation-and-marketplace-rename.md) | Land the intercom docs migration + marketplace rename (CHANGELOG into the plugin). Finalized variant of the `quirky-mapping-pancake` scratch; consolidated here from the former `docs/plan/` (singular) dir this session. | `quirky-mapping-pancake` |

## Sibling — `claude-remote-3rd` stack plans (moved same session)

就近归入 [`../../claude-remote-3rd/docs/plans/`](../../claude-remote-3rd/docs/plans/);见该目录 `README.md` 的 "Later additions" 段。 / Filed next to the subproject; see the "Later additions" section of that dir's `README.md`.

| New filename (under `claude-remote-3rd/docs/plans/`) | Original codename |
|---|---|
| `2026-06-29-claude-remote-3rd-production-hardening.md` | `idempotent-frolicking-hartmanis` |
| `2026-06-30-form-c-ma-backed-acp-control-plane-plan.md` | `vectorized-swimming-flute` |
| `2026-06-30-form-c-ma-backed-acp-staged-plan.md` | `vectorized-swimming-flute-agent-a2be741ba46136598` |
| `2026-06-30-managed-agents-api-sqlite-phase1-plan.md` | `concurrent-knitting-pizza` |
| `2026-07-03-managed-agents-api-realtime-registry-plan.md` | `enchanted-squishing-shell` |
| `2026-07-04-codex-broker-enhancements.md` | `gleaming-swimming-island` |
| `2026-07-04-codex-subagent-plugin-extraction.md` | `keen-purring-fog` |
| `2026-07-04-rc-bridge-sqlite-engine-store-plan.md` | `zany-shimmying-rainbow` |

## Already landed before this session — codename → existing file

这些草稿的定稿早已归档在别处;下表只记 **代号 → 现有落点** 供旧引用解析。原草稿是冗余副本、substance 已被定稿 + 已实现代码/测试 + 活文档保全,本会话**已从 `~/.claude/plans/` 删除**。 / These scratch drafts were already finalized elsewhere; the table records **codename → current location** for reference resolution only. The scratch copies were redundant (their substance is preserved by the finalized plan + the implemented code/tests + live docs) and were **deleted from `~/.claude/plans/`** this session.

| Codename | Landed as |
|---|---|
| `agile-brewing-whale` | `claude-remote-3rd/docs/plans/2026-07-04-codex-broker.md` |
| `agile-brewing-whale-agent-a1a45f3b5f4146465` | probe report — captured by `claude-remote-3rd/docs/decisions/2026-07-04-codex-broker-transport.md` (ADR-027) |
| `abstract-dazzling-clarke` | `claude-remote-3rd/docs/plans/2026-07-06-codex-subagent-b-hardening.md` |
| `zesty-sauteeing-sunrise` | `claude-remote-3rd/docs/plans/2026-07-10-codex-subagent-push-registry-plan.md` (byte-identical) |
| `abundant-juggling-hinton` | `claude-remote-3rd/acp-adapter/docs/steering-setmodel/plan.md` |
| `squishy-splashing-whisper` | `claude-remote-3rd/acp-adapter/docs/dist-bundle/plan.md` |

## Not this repo — left in `~/.claude/plans/`

以下代号属于**其它仓库/项目**,未移入本仓库(在此列出以免被误认为丢失)。 / The following codenames belong to **other repos/projects** and were not moved here (listed so they aren't mistaken for lost):

- **zipfs** (Rust FUSE transparent compression): `cheeky-hatching-clock`(+`-handoff`), `imperative-floating-gem`, `peppy-waddling-raven`, `sequential-juggling-leaf`, `shiny-crafting-thimble`, `rosy-puzzling-karp`, `polymorphic-wishing-shell`, `abundant-stargazing-mango`.
- **nvme-oF / openvmm** (Rust): `deep-tumbling-comet`, `effervescent-swinging-starfish`, `misty-exploring-hejlsberg`, `serene-churning-flute`, `zany-launching-donut`.
- **electrobun desktop app**: `soft-knitting-emerson`.
- **`auto-vsc-bridge`** (separate repo `/home/xp/src/auto-vsc-bridge`; "neighbors" is only its vsix publisher, not this repo): `tender-dazzling-rain` (in-window RPC / lockDir / Plane C launcher ROADMAP).
- **WSL-host monitoring / data-source**: `synchronous-napping-ritchie`(+`-agent-aea4d603a1a6dd940`).
- **`ghc2api-go`** (separate repo `/home/xp/src/ghc2api-go`): `twinkly-napping-quail`; also `sprightly-inventing-neumann` (route-decision refactor — was mis-filed into `claude-remote-3rd/docs/plans/`, moved back to `~/.claude/plans/` this session).
- **`~/.claude` config repo itself**: `compiled-gathering-aurora` (converge `~/.claude/rules/`), `enumerated-dreaming-biscuit` (add hook/script tests).
