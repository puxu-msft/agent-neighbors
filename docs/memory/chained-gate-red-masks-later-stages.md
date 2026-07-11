---
name: chained-gate-red-masks-later-stages
description: "一个 `&&` 串联的聚合门(如 `check = typecheck && lint && format:check`)靠前 stage 长期红会短路、静默掩盖靠后 stage 的失败/债务；修完靠前的下游可能一次性涌出。诊断/收绿时独立跑每个 stage,别只看第一个错。"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 87b5fb91-f05e-40ef-a4f4-9e2f68a2af50
---

acp-adapter 的 `bun run check` = `typecheck && lint && format:check`(`&&` 串联)。`lint` 长期红——卡在一个 `NodeJS` 类型全局的 `no-undef` **误报**(eslint 配置漏了 typescript-eslint 推荐的 `no-undef:off`;`NodeJS.Signals` 等是 `@types/node` 纯类型、bun 下 typecheck 本就过)。因为 `&&` 短路,**`format:check` 从来没跑到**,于是 48 个 src/test 文件的 prettier 漂移**静默累积**了很久,没人看得见(大家跑 `bun test`/`typecheck`,但那个被掩盖的 `format:check` 从不 fire)。一行修好 lint(TS 段 `"no-undef":"off"`)后,format 债一次性暴露,`prettier --write` 一扫即平。

**教训(普适):**
- **`&&` 聚合门:靠前 stage 持续红 = 靠后 stage 静默不跑。** 一个门长期红时,**别默认「可见的那个错就是全部问题」**——短路藏着下游失败/累积债;修完靠前的,下游可能一次性涌出一大批。
- **诊断 / 收绿时独立跑每个 stage**(`typecheck` / `lint` / `format:check` 分别单跑),别只盯聚合门的第一个错。这是 skill `verifying-authoritative-claims`（通过/空/干净不自证）的具体机制:检查**根本没执行到目标** = 假绿/假「只有这一个错」。
- **设计聚合门时**优先「跑完所有 stage 再汇总报告」(或 CI 拆并行 job)而非 `&&` 短路——短路省时间,但让「红掩盖红」成为常态。
- 附带:`no-undef` 对 TS 是冗余且会对纯类型全局(`NodeJS.*`)误报,typescript-eslint 明确建议关掉——TS 编译器才是未定义标识符的权威。

未来可整理进测试/调试类 skill(与 [[verify-blocker-on-real-runtime-not-code-reading]]、skill `spec-plan-exec-workflow`（完成前无条件对抗复审）同属「别信表面绿/表面就这一个问题」族)。
