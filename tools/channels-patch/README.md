# channels-patch

让**新版 Claude Code**（实测 `2.1.175`，单 bundle 结构）的 `--channels` 在
**无需 claude.ai OAuth、不受 provider / allowlist 限制**的情况下也能启用——
对 `plugin:` 与 `server:` 两种通道**都**生效。

> ⚠️ 免责声明：本工具仅供学习与 neighbors 项目自用研究。请勿用于你不拥有或
> 未获授权分析的软件或服务。修改官方闭源二进制可能违反其服务条款，会被任何
> 一次版本升级覆盖/失效，需自行承担风险。

---

## 目录

- [为什么 neighbors 需要它](#为什么-neighbors-需要它)
- [门禁逆向（2.1.175）](#门禁逆向21175)
- [补丁集](#补丁集)
- [`plugin:` 与 `server:` 两种通道](#plugin-与-server-两种通道)
- [设计要点](#设计要点)
- [效果与验证](#效果与验证)
- [用法](#用法)
- [测试](#测试)
- [兼容性与局限](#兼容性与局限)
- [文件](#文件)

---

## 为什么 neighbors 需要它

neighbors 通过 Claude Code 的 `--channels` 能力，让 MCP server 向运行中的会话
**主动推送**邻居消息（即合并后的 `chat` MCP server 声明 `claude/channel` 能力、
内置推送泵所依赖的入站通道，见 [`plugins/intercom/mcp/channel-server.impl.mjs`](../../plugins/intercom/mcp/channel-server.impl.mjs)）。官方把 `--channels` 锁在「功能开关 + provider + allowlist」
之后，API key / 第三方代理用户、以及未上架的本地插件/server 都用不了。本工具解除
这些限制。

> 本工具是在调研 `refs/claude-channels-patch`（仅支持 2.1.80–2.1.85、且依赖旧的
> 「双 bundle」结构）后，针对当前版本结构变化**从零重写**的，与那个参考项目无
> 代码耦合。

---

## 门禁逆向（2.1.175）

新版把相关逻辑重构为**单份 JS bundle**（旧版内嵌两份），门禁分两段。

### 1) 决策函数 `x7$(serverName, capabilities, pluginSource)`

逐层 `return{action:"skip",...}`，全部通过才 `return{action:"register"}`：

| 层 | 检查（混淆后） | 作用 |
|---|---|---|
| capability | `!caps?.experimental?.["claude/channel"]` | 协议层，**保留** |
| provider | `n6() !== "firstParty"` | **新增**，挡住第三方 / API key 用户 |
| disabled | `!oYH()` | GrowthBook 功能开关 `tengu_harbor` |
| policy | `b7$(policySettings)` | org policy |
| session | server 不在 `--channels` 列表 | |
| marketplace | 插件来源不符 | |
| allowlist | 不在 approved 列表（`plugin` 与 `server` 各一处） | |

> 旧版的 OAuth `accessToken` 门禁在新版**已不存在**，被 `provider` 检查取代。

### 2) 决策函数**之前**的能力剥离

```js
if (i6["claude/channel"] && (!oYH() || !b$q(u8.config.pluginSource)))
    delete i6["claude/channel"];
```

`oYH()`（功能开关）为 false **或** `b$q(pluginSource)` 为 false 时，server 声明的
`claude/channel` 能力会被**直接删除**，决策函数随即判 `kind:"capability"` 跳过。

- 对 `plugin:` 通道：`pluginSource` 有值 → `b$q` 为 true → 只要功能开关开着就不删。
- 对 `server:` 通道：`pluginSource` 为空 → `b$q` 恒 false → **无论功能开关如何都被删**。

这正是为什么「功能开关补丁」必须，且为什么单靠决策改写还**救不了 `server:` 通道**。

---

## 补丁集

**主策略 = 决策函数整体改写**：保留最前面的 capability 检查，把函数体后半段
塌缩成 `return{action:"register"}`，用空格填充回原长度。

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

一次结构性改写即可绕过 provider / disabled / policy / session / marketplace /
allowlist，且对未来在同函数内**新增**的门禁天然免疫——这是它比逐个 byte-flip
更稳健之处。

**配套补丁**（按需就地等长替换）：

- **feature flag**（必须）：`tengu_harbor",!1` → `!0`
  让 `oYH()` 默认返回 true。**防止上面的能力剥离**，也满足决策函数的 disabled 检查。
- **permissions flag**（尽力）：`tengu_harbor_permissions",!1` → `!0`
  顺带把权限相关开关默认打开，避免只开主开关漏掉权限分支。
- **bun fallback**（必须）：`// @bun @bytecode` → `// @bun @source__`
  二进制内嵌「预编译 Bun 字节码 + JS 源码」两份，运行时默认走字节码，会**忽略**
  我们对源码的改动。改这个标记后运行时回退到（已被补过的）源码副本，补丁才生效。
- **cap-strip neutralize**（尽力，新版才有）：能力剥离条件里的 `||` → `&&`
  即 `(!oYH() || !b$q(…))` 改成 `(!oYH() && !b$q(…))`。功能开关补丁已让 `oYH()`
  为 true → `!oYH()` 为 false → `(false && …)` **恒假** → 能力**永不被剥离**。
  这是**支持 `server:` 通道的关键**。

> 所有改动都是**原地等长替换**，二进制大小不变。`b$q` 在整个二进制里只被能力剥离
> 那一行调用，改它的判定无外溢；旧版（如 2.1.83）无该行 → cap-strip 补丁自动跳过。

打全后，单个新版二进制共 **9 个 edit block**（1 决策 + 5 bun + feature + permissions
+ cap-strip）。

---

## `plugin:` 与 `server:` 两种通道

`--channels` 的取值必须带 tag（取自二进制内置用法）：

```
plugin:<name>@<marketplace>   插件提供的通道（原本受 allowlist 强约束）
server:<name>                 手动配置的 MCP server 通道
```

| 通道类型 | 决策改写前 | 仅决策改写 | 决策改写 + cap-strip（本工具） |
|---|---|---|---|
| `plugin:` | skip（provider/allowlist） | ✅ register | ✅ register |
| `server:` | skip（capability 被剥离） | ❌ 仍 skip:capability | ✅ register |

- **决策改写**绕过决策函数里的 provider / allowlist 等门禁，解决 `plugin:` 通道。
- **cap-strip** 阻止能力在决策函数之前被剥离，额外解决 `server:` 通道。

> 对 neighbors：它本身是插件，正常经 `${CLAUDE_PLUGIN_ROOT}` 加载时 `pluginSource`
> 有值，走 `plugin:` 路径即可；但若把 channel-server 当成**手动配置的 `server:`**
> 通道（如独立 `--mcp-config`）来用，就必须有 cap-strip 这一补丁。

---

## 设计要点

- **单/双 bundle 通吃**：按结构定位器**实际找到的位点数量**全部打补丁（新版 1 处、
  旧版 2 处），不再硬编码「必须 2 处」。
- **稳定字符串锚点**：只锚 `claude/channel`、`channels feature is not currently
  available`、`tengu_harbor",!`、`["claude/channel"]&&(` 等返回值/属性名/字面量，
  不依赖混淆变量名（`oYH`、`x7$`、`w$`、`b$q` 每个 build 都变）。
- **花括号配对器**：跳过字符串/模板串/注释来定位决策函数体边界。
- **改后验证**：塌缩后逐一确认 capability + register 仍在、provider/allowlist/
  feature 文案已消失，否则**抛错不落盘**。
- **必须 vs 尽力**：feature flag 与 bun fallback 缺失即报错；permissions、cap-strip
  等版本相关锚点缺失则跳过（旧版本天然没有）。
- **安全收尾**：`.bak` 备份优先（且始终从干净备份重打，不在已补文件上叠加）、
  `os.replace()` 原子写、macOS 自动 ad-hoc `codesign`、`revert` 可逐字节还原。
- **编辑器扩展感知**：除官方安装路径（native / Homebrew / WinGet）外，还扫描
  VSCode / VSCode Server / Cursor / Windsurf / VSCodium 扩展内置的
  `…/anthropic.claude-code-*/resources/native-binary/claude`。

---

## 效果与验证

在 `2.1.175` 真机二进制**副本**上端到端验证（CLI 与 VSCode 扩展两个二进制）：

- ✅ 决策函数精确塌缩为 `capability 检查 → return{action:"register"}`，
  provider / allowlist / disabled 文案消失。
- ✅ cap-strip 行变为 `(!oYH()&&!b$q(...))` → 能力永不被剥离（`server:` 通道解锁）。
- ✅ 全部 9 个 edit block 落地，**二进制大小不变**，`--check` 报 `patched`。
- ✅ **幂等**（重复打补丁不再改动）、**`revert` 与原版逐字节一致**。
- ✅ 向后兼容：`2.1.83`（双 bundle）识别为 2 处决策候选，cap-strip 自动跳过。
- ✅ 补丁后二进制正常运行（`--version` 正确），并接受 `--channels server:<name>` /
  `--channels plugin:<name>@<marketplace>`。

**运行期注意**：`--channels` 的通道**注册只在真实交互 TTY 触发**，`-p/--print`
非交互模式不会触发注册（与官方测试流程一致）。因此「register vs skip」的最终
行为差异需在真实终端里观察，无法在纯打印模式里断言。

> 旁证（与本补丁无关）：实测一个零依赖、纯 **Python** 手写的 MCP server 能被补丁后
> 的 2.1.175 正常加载并注册工具——印证 plugin 的可执行面（MCP server / hooks）
> **语言不限**，neighbors 用 Node 只是选择而非限制。

---

## 用法

### 需求

- Python 3.10+（仅标准库，无第三方依赖）

### 命令

```bash
# 自动检测所有二进制（native 安装 + 编辑器扩展内置）后，交互选择要处理的
python3 patch.py

# 自动检测并对全部打补丁，跳过交互选择（脚本 / 旧行为）
python3 patch.py --all

# 只分析、不改文件（检测到多个时同样可交互选择）
python3 patch.py --check

# 对指定二进制操作（直接锁定，不弹选择菜单）
python3 patch.py --binary /path/to/claude
python3 patch.py --check --binary /path/to/claude

# 只读扫描计时：逐台量化探测耗时（version/status/总），不改文件、不弹菜单
python3 patch.py --profile

# 还原（从 .bak 逐字节恢复）
python3 patch.py revert
python3 patch.py revert --binary /path/to/claude
```

> **探测很快**：对每台二进制用 `mmap` 只读映射 + 字节锚点**从尾部** `rfind` **开窗**
> 判级（`quick_status`：只在决策区 `±DECISION_WINDOW` 解码一小段跑精确判定器）。
> 决策码与版本字面量都在 SEA 二进制**尾部**（实测 register ~96%、version ~99% 处），
> 故 `rfind` 从尾扫只触及最后约几个百分点，**不整读 240MB、不全量解码**。比早期
> 「整读 + `classify_binary`」快约**两个数量级**（实测单台 ~690ms → ~6ms；7 台累计
> ~4.8s → ~0.04s）。快速判级与完整 `classify_binary` 的 clean/patched/unsupported
> 结论一致（有实机一致性测试守护），仅不细分 `mixed`（那一边角细节看 `--check`）。
> 扫描偏慢时 `python3 patch.py --profile` 逐台定位是哪台、哪一段慢。
>
> **为何不并行**：探测改 `rfind` 后单台仅 ~6ms、多台总耗时几十毫秒级，**多进程
> 反而更慢**——实测进程池启动开销（fork ~44ms / spawn ~830ms，spawn 还是 macOS/
> Windows 默认）就**超过**全部扫描工作量，净负收益；线程并行则受 GIL 限制对纯
> Python 扫描无效。并行只在「单任务工作量 ≫ 启动/IPC 开销」时才划算，而 `rfind`
> 已把单台压到远低于该门槛。结论：**`rfind` 顺序扫描即最优**。

> **交互选择**：检测到**多个**二进制时，先对每个做**只读探测**——自报版本、
> 补丁状态、体积、是否有 `.bak`（逐个打印作进度反馈）——再让你按编号多选
> （`1,3` / 范围 `1-2` / 回车或 `all`=全部 / `q`=取消）。只检测到一个、
> 显式 `--binary`、加 `--all`、或处于**非交互终端**（管道 / CI，stdin 非 TTY）
> 时不弹菜单，直接处理（非交互多选时默认全部并打印提示）。选择对
> `patch` / `revert` / `--check` 三种动作一致生效。
>
> 版本按二进制**内嵌字面量**抽取（锚定 `…/docs/en/overview",VERSION:"…"`，
> **不执行二进制**、纯读字节）。因此即便安装器原地覆盖导致**文件名与自报版本
> 不符**（如文件名 `2.1.92` 实为 `2.1.175`），探测显示的也是真实自报版本。

> 在 Linux 上替换**正在运行**的二进制是安全的：先写 `*.patched` 临时文件再
> `os.replace()` 改目录项，运行中的进程仍持有旧 inode。新补丁需**新开** claude
> 进程才生效。

### `--check` 输出示例（已打补丁的 2.1.175）

```
Status   : patched
Version  : 2.1.175
Backup   : /home/you/.local/share/claude/versions/<name>.bak
  - 已塌缩的决策函数体: 1
  - feature flag: patched (1)
  - permissions flag: patched (1)
  - bun bytecode fallback: patched (5)
  - capability-strip neutralize: patched (1)
```

状态取值：`clean` / `patched` / `mixed` / `unsupported`（结构无法识别时）。
`Version` 取自二进制内嵌字面量（不执行二进制），可能与文件名不符——以此为真。

### 打补丁后启用

```bash
claude --channels plugin:telegram@claude-plugins-official   # 插件通道
claude --channels server:chat                               # 手动配置的 MCP server 通道（intercom 合并后即 chat）
```

### macOS 签名

修改 Mach-O 二进制会使原签名失效；脚本在 Darwin 上自动执行
`codesign --remove-signature` + `codesign -s -` 重签。Apple Silicon 对无效签名
尤其敏感（否则可能被系统直接终止进程）。如需手动：

```bash
codesign --remove-signature /path/to/claude
codesign -s - /path/to/claude
```

---

## 测试

纯函数用合成的、模拟 2.1.175 结构的 JS 字节串测试（含决策函数、功能开关、bun 标记、
能力剥离行、自报版本锚点），不依赖真实 250MB 二进制；若本机能检测到 Claude Code，额外跑一个
只读的 `--check` 冒烟测试。

```bash
python3 -m unittest discover -s tools/channels-patch -p 'test_*.py' -v
```

覆盖：花括号配对器、各锚点定位器、`server:`/旧结构判别、决策塌缩的等长性与门禁
清除、各 flag 翻转、cap-strip 中和、`patched` 分类、幂等、不支持版本报错、编辑器
扩展路径枚举、备份命名。

---

## 兼容性与局限

- **实测可用**：`2.1.175`（native 安装 + VSCode 扩展内置二进制），Linux / WSL。
- **向后兼容**旧的双 bundle 结构（如 `2.1.83`，自动识别 2 处候选；cap-strip 自动跳过）。
- 锚点依赖具体门禁字符串；官方一旦**重构决策函数或改名关键文案**，需重新逆向更新。
  `--check` 报 `unsupported` 即说明结构已变到定位器无法识别——**别硬补**。
- 维护者无 Apple Silicon 真机，arm64 `codesign` 路径未做本地真机回归。
- 升级会覆盖：官方更新后新二进制是干净的，重跑一次 `patch.py` 即可（工具会识别
  干净的新版本并刷新 `.bak`）。
- 一个观察到的安装怪象：native 安装器/扩展更新可能**原地覆盖**版本文件而**不改名、
  不重指 symlink**，导致文件名（如 `2.1.92`）与自报版本（`2.1.175`）不符。本工具
  按二进制结构而非文件名定位，不受影响。

---

## 文件

| 文件 | 说明 |
|---|---|
| `patch.py` | 主工具（库 + CLI） |
| `test_patch.py` | 单元测试（stdlib unittest，零依赖） |
| `.gitignore` | 忽略 `__pycache__`、`*.bak`、`*.patched`、测试副本 |
| `README.md` | 本文档 |
