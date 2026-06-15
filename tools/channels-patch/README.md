# channels-patch

让**新版 Claude Code**（实测 `2.1.175`，单 bundle 结构）的 `--channels` 在
**无需 claude.ai OAuth、且插件不在服务端 allowlist** 的情况下也能启用。

> ⚠️ 免责声明：本工具仅供学习与 neighbors 项目自用研究。请勿用于你不拥有或
> 未获授权分析的软件或服务。修改官方闭源二进制可能违反其服务条款，并会被任何
> 一次版本升级覆盖/失效，需自行承担风险。

## 为什么 neighbors 需要它

neighbors 通过 Claude Code 的 `--channels` 能力，让 MCP server 向运行中的会话
**主动推送**邻居消息（即 [`mcp/channel-server.mjs`](../../mcp/channel-server.mjs)
所依赖的通道）。但官方把 `--channels` 锁在功能开关 + provider/allowlist 检查之后，
API key / 第三方代理用户用不了。本工具解除这些限制。

本工具是在调研 `refs/claude-channels-patch`（仅支持 2.1.80–2.1.85）后，针对当前
版本结构变化**重写**的版本，与那个参考项目无代码耦合。

## 它做了什么（2.1.175 门禁逆向）

新版把相关逻辑重构为**单份 JS bundle**（旧版是两份），并改变了门禁形态。
核心是一个 channel 决策函数 `x7$(H, $, q)`：

| 层 | 检查（混淆后） | 作用 |
|---|---|---|
| capability | `!$?.experimental?.["claude/channel"]` | 协议层，**保留** |
| provider | `n6() !== "firstParty"` | **新增**，挡住第三方 / API key 用户 |
| disabled | `!oYH()` | GrowthBook 功能开关 `tengu_harbor` |
| policy | `b7$(policySettings)` | org policy |
| session | 不在 `--channels` 列表 | |
| marketplace | 插件来源不符 | |
| allowlist | 不在 approved 列表（plugin + server） | |

此外，在决策函数**之前**还有一处能力剥离：

```js
if (i6["claude/channel"] && (!oYH() || !b$q(pluginSource)))
    delete i6["claude/channel"];
```

功能开关 `oYH()` 为 false 时，server 声明的 `claude/channel` 能力会被直接删除，
导致决策函数判定 `kind:"capability"` 跳过。**所以功能开关补丁仍然是必须的。**

> 旧版的 OAuth `accessToken` 门禁在新版已不存在，被 `provider` 检查取代。

## 补丁策略

**主策略 = 决策函数整体改写**：保留最前面的 capability 检查，把函数体后半段
直接塌缩成 `return{action:"register"}`，再用空格填充回原长度。

```js
// 改写前（节选）
function x7$(H,$,q){
  if(!$?.experimental?.["claude/channel"])return{action:"skip",kind:"capability",...};
  if(n6()!=="firstParty")return{action:"skip",kind:"provider",...};
  if(!oYH())return{action:"skip",kind:"disabled",...};
  /* policy / session / marketplace / allowlist ... */
  return{action:"register"}
}

// 改写后（等长，空格填充）
function x7$(H,$,q){
  if(!$?.experimental?.["claude/channel"])return{action:"skip",kind:"capability",...};return{action:"register"}     …
}
```

一次结构性改写即可绕过 provider / disabled / policy / marketplace / allowlist，
且对未来在同函数内**新增**的门禁天然免疫——这是它比逐个 byte-flip 更稳健之处。

**配套补丁：**

| 补丁 | 改动 | 必须? |
|---|---|---|
| feature flag | `tengu_harbor",!1` → `!0` | ✅ 必须（防能力被提前剥离） |
| permissions | `tengu_harbor_permissions",!1` → `!0` | 尽力 |
| bun fallback | `// @bun @bytecode` → `// @bun @source__` | ✅ 必须 |
| cap-strip | 能力剥离条件 `(!oYH() ‖ !b$q(…))` 里的 `‖`(两个竖线) → `&&` | 尽力（新版才有，支持 `server:` 通道） |

> **bun fallback 为何必须**：二进制内嵌预编译的 Bun 字节码 + JS 源码两份。运行时
> 默认走字节码，会**忽略**我们对源码的改动。把 `@bytecode` 标记改成 `@source__`
> 后，运行时回退到（已被补过的）源码副本，补丁才会生效。

> **cap-strip 为何能支持 `server:` 通道**：决策函数之前还有一行能力剥离——
> `if(i6["claude/channel"] && (!oYH() || !b$q(pluginSource))) delete i6["claude/channel"]`。
> 对 `server:` 型（非插件）通道，`pluginSource` 为空 → `b$q` 恒 false → `!b$q` 恒
> true → 能力被删，决策函数随即判 `kind:"capability"` 跳过。把 `||` 改成 `&&`：功能
> 开关补丁已让 `oYH()` 为 true → `!oYH()` 为 false → `(false && …)` 恒假 → 能力
> 永不被剥离。插件路径行为不变（插件时 `b$q` 为 true，原本就不删）。`b$q` 在整个
> 二进制里只被这一行用到，改动无外溢。旧版（如 2.1.83）无此行 → 该补丁自动跳过。

所有改动均为**原地等长替换**，不改变二进制大小。

## 设计要点

- **单/双 bundle 通吃**：按结构定位器实际找到的位点数量全部打补丁（新版 1 处、
  旧版 2 处），不再硬编码“必须 2 处”。
- **稳定字符串锚点**：只锚 `claude/channel`、`channels feature is not currently
  available`、`tengu_harbor",!` 等返回值/属性名/字面量，不依赖混淆变量名
  （`oYH`、`x7$`、`w$` 每个 build 都变）。
- **花括号配对器**：跳过字符串/模板串/注释来定位决策函数体边界。
- **改后验证**：塌缩后逐一确认 capability + register 仍在、provider/allowlist/
  feature 文案已消失，否则**抛错不落盘**。
- **安全收尾**：`.bak` 备份优先、`os.replace()` 原子写、macOS 自动 ad-hoc
  `codesign`、`revert` 可逐字节还原。
- **编辑器扩展感知**：除官方安装路径外，还扫描 VSCode / VSCode Server / Cursor /
  Windsurf / VSCodium 扩展内置的 `…/anthropic.claude-code-*/resources/native-binary/claude`。

## 需求

- Python 3.10+（仅标准库，无第三方依赖）

## 用法

```bash
# 自动检测所有二进制（含编辑器扩展内置）并打补丁
python3 patch.py

# 只分析、不改文件
python3 patch.py --check

# 对指定二进制操作
python3 patch.py --binary /path/to/claude
python3 patch.py --check --binary /path/to/claude

# 还原
python3 patch.py revert
python3 patch.py revert --binary /path/to/claude
```

打完补丁后：

```bash
claude --channels plugin:telegram@claude-plugins-official
```

### macOS 签名

修改 Mach-O 二进制会使原签名失效；脚本在 Darwin 上会自动执行
`codesign --remove-signature` + `codesign -s -` 重签。Apple Silicon 对无效签名
尤其敏感（否则可能被系统直接终止进程）。如需手动：

```bash
codesign --remove-signature /path/to/claude
codesign -s - /path/to/claude
```

## 测试

纯函数用合成的、模拟 2.1.175 结构的 JS 字节串测试，不依赖真实 250MB 二进制；
若本机能检测到 Claude Code，会额外跑一个只读的 `--check` 冒烟测试。

```bash
python3 -m unittest discover -s tools/channels-patch -p 'test_*.py' -v
```

## 兼容性 / 局限

- 实测可用：`2.1.175`（native 安装 + VSCode 扩展内置二进制），Linux/WSL。
- 向后兼容旧的**双 bundle**结构（如 `2.1.83`，自动识别为 2 处候选）。
- 锚点依赖具体的门禁字符串；官方一旦重构决策函数或改名关键文案，需重新逆向更新。
- 维护者无 Apple Silicon 真机，arm64 codesign 路径未做本地真机回归。
- 若 `--check` 报 `unsupported`，说明该版本结构已变到定位器无法识别——别硬补。

## 文件

| 文件 | 说明 |
|---|---|
| `patch.py` | 主工具（库 + CLI） |
| `test_patch.py` | 单元测试（stdlib unittest） |
| `README.md` | 本文档 |
