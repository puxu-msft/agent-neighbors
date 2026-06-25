# patch-full-claude-binary — 让 claude 二进制加载外部 bundle js

**问题**:我们已经能把 `claude` 二进制里的 js 逆向提取出来(见 `refs/claude-code-<ver>/app.js`,提取器 `claude-remote-3rd/control/tools/extract-bundle.mjs`)。**反过来**——能不能实验性地修改二进制,注入逻辑、或让它直接执行磁盘上一份外部 bundle js?

**结论:能,三条路全部实测成立,且这台机器上早已在做二进制 patch。** 下面是结构、证据、四条路线,以及那个关键追问「同步改长度常量就行吗」的精确回答。

## 二进制结构(2.1.191)

`claude` 是 **Bun 单文件编译产物**(`bun build --compile`),229MB ELF x86-64,not stripped。判据:ELF section 表里有 `.bun`、`.bun_err`、`__DATA,__jsc_opcodes`、`__DATA,__wtf_config`(JavaScriptCore = Bun 引擎)。整个 app 被打包成**一段连续的 CommonJS 模块**,落在二进制靠尾部,wrapper 形如:

```
// @bun @source__ @bun-cjs
(function(exports, require, module, __filename, __dirname){ …整个 app… ; Sfm();})
```

注意末尾是 `})` 而非 `})()` —— 这是个**函数表达式**,Bun 的 loader 通过尾部元数据找到并调用它,它自身不自调用(内部 `Sfm()` 是它的 main 引导)。所以「把 app.js 拿到外部 bun 直接跑」需要先解包这层 wrapper 并补上调用,且要复现嵌入资产(见下)。

bundle 在二进制里有**两份拷贝**(`claude-channels-patch` 的 README 早有记录:每个 patch 要打两遍)。leading 注释锚点实测出现在 byte 220006447 / 237429335 / 237431342 三处。

## 尾部 trailer / TOC(回答「改长度常量就行吗」)

文件末尾有魔数 `---- Bun! ----`(2.1.191 在 byte 239390536),其后到 EOF 是一张**模块/资产表(TOC)**,每条记录是 `{ 绝对偏移 u64, 长度 u64, …flags }`,最后 48 字节是自引用 footer 指针。最后 48 字节实测:

```
0000 0000 0000 0000          # 0
197f 450e 0000 0000          # offset = 0x0e457f19 = 239435033
9901 0000 0000 0000          # length = 0x199     = 409
0000 0000 0000 0000          # 0
0100 0000 0000 0000          # 1
0000 0000 0000 0000          # 0
```

**Bun 不是「校验长度然后拒绝」,而是拿这些偏移去切 blob。** 偏移错 = 切到垃圾 = 读崩,不是被拒。所以「同步改长度常量」方向对、但**远不止一个常量**:

- **等长 in-place 改** → TOC 一字不用动(所有偏移都没变)。这就是 `claude-channels-patch/patch.py` 死守等长、以及本目录 PoC 走的路。
- **改变长度** → 要同时改:① 被改模块的 `length`;② 因为偏移是**绝对**的、模块顺序排布,**插入点之后每一个模块/资产的 `offset` 全部要平移 Δ**;③ TOC 自身和 footer 的自引用指针。是 N 处 offset 修正,不是单个常量。

**没有哈希、没有签名、没有完整性校验。** 铁证:当前正在运行的 `versions/2.1.191` 本身**已经被 patch 过**(对 `2.1.191.bak` 差 1364 字节,含一处把 `return…` 改成 `if(…)…` 的等长逻辑注入)——还能正常跑。修改二进制不会被任何完整性闸拦下。

## 四条路线(按推荐度)

| 路线 | 长度约束 | 改 TOC? | 适用 | 代价 |
|---|---|---|---|---|
| 等长 in-place patch | 严格等长 | 否 | 小手术(门控翻转、逻辑微调) | 最稳;`patch.py` / 本现行范式 |
| **⭐ loader-hook**(`patch-loader-hook.mjs`) | 仅小 stub 等长 | 否 | **任意长度逻辑** | 打一次桩 → 外部 js 随便改、零重编译 |
| 改长度 + 重写 TOC | 任意 | 是,N 处 | 单文件自包含、不依赖外部 | 脆、版本相关、要解析 Bun footer |
| `bun build --compile` 重编 | 任意 | Bun 自动重算 | 大改 | 要解包 CJS wrapper + 复现 `.node`/`.wasm` 嵌入资产 |

## PoC(本目录可复现)

**① 基石 —— Bun standalone 能否运行时 require 磁盘外部 js?**(`poc-bun-require-external.mjs`)
编译一个最小 bun standalone,入口 `require(process.env.EXT_BUNDLE)`。实测:设了环境变量就加载磁盘上的外部 .cjs、没设就正常跳过;把二进制 `cp` 到别处再跑仍从绝对路径加载 —— **确证不是 cwd 相对的嵌入,而是真·运行时从磁盘 resolve。**

**② 端到端 —— 等长 loader 注入 claude 副本**(`patch-loader-hook.mjs` + `verify-end-to-end.sh`)
从干净 `.bak` 拷副本,把三处 77 字节的 `// Claude Code is a Beta product…` 注释字节,等长替换为:

```js
if(process.env.CC_EXT)try{require(process.env.CC_EXT)}catch(e){}
```

(补空格到 77,行尾 `\n` 原位保留,文件 size 分毫不变。注释字节本不执行,改成代码后它就在模块顶层、main 之前执行。)实测结果:

```
# 对照:不设 CC_EXT,行为完全正常
$ ./claude-poc --version
2.1.191 (Claude Code)

# 注入:执行了二进制本身根本不包含的外部 js,然后照常打印版本
$ CC_EXT=/tmp/cc-ext.cjs ./claude-poc --version
>>> EXTERNAL BUNDLE EXECUTED FROM INSIDE THE CLAUDE BINARY <<<
>>> file=/tmp/cc-ext.cjs pid=…
2.1.191 (Claude Code)

# 改外部文件重跑,不重打补丁、不重编译 —— 立刻反映改动
>>> (edited externally, binary untouched) 2+2=4
```

## 推荐

**loader-hook(第 2 行)** 正是「反过来让 binary 直接用外部 bundle js」最干净的落法:只需一次等长注入,之后所有迭代都在磁盘上那份外部 bundle 里做,二进制再不用碰,彻底绕开 TOC 偏移地狱。需要任意长度、又想保持单文件自包含时,才上第 3/4 行。

## 复现 / 安全

- `node poc-bun-require-external.mjs` —— 基石 PoC(需 `bun` 在 PATH)。
- `node patch-loader-hook.mjs <目标二进制副本>` —— 对**副本**打 loader-hook;脚本默认拒绝直接改 `versions/` 下的 live 二进制(需 `--force`)。
- `bash verify-end-to-end.sh` —— 一键:从 `.bak` 拷副本 → 打桩 → 跑 `--version` 对照/注入。
- 专有衍生物(229MB 二进制副本、提取的 `app.js`)**不入库**;只提交分析与原创脚本。

## 已打好的副本存放(refs/,gitignored)

loader-hook 已打好的 2.1.191 副本放在 `exp/patch-full-claude-binary/refs/claude-2.1.191-loaderhook`。`refs/` 被 `.git/info/exclude` 的 `refs/` 规则整体忽略(任意深度的 `refs` 目录),所以这枚 229MB 专有衍生二进制**不入库**。再生(从干净 `.bak` 拷、绝不碰 live):

```bash
cd exp/patch-full-claude-binary
cp "$(readlink -f "$(command -v claude)").bak" refs/claude-2.1.191-loaderhook
node patch-loader-hook.mjs refs/claude-2.1.191-loaderhook   # 等长打桩、size 不变
chmod +x refs/claude-2.1.191-loaderhook

# 用:外部 bundle 由 CC_EXT 指定,在 main 之前执行
CC_EXT="$PWD/cc-ext.example.cjs" refs/claude-2.1.191-loaderhook --version
```

## thin-loader / 标准-bun 实验(实测)

**问 1:能不能清掉内置 bundle?** 不能直接删——现在的 loader-hook 是「加法」(跑在内置 bundle 顶层、main 之前),删了它 hook 和 main 一起没;物理删字节又会撞穿 TOC(下游 offset 全平移,要重写 TOC+footer);Bun 引擎本体不可删(实测纯 loader stub 编出来 **94,582,912 字节 ≈ 94MB**,这是地板)。要真瘦身只能走 recompile thin-loader 路、让 Bun 自动重算 TOC。实测一个 `require(process.env.CC_EXT)` 的 stub 编出 94MB,外部 app `process.exit(0)` 即**完全接管**、引擎只当加载器——证明「替换」机制成立。

**问 2:标准 `bun` + 提取资源 = 同效?** 是。这是本轮主结论,关键在于 claude 的**功能性资源极少**:

- **整个 app = 一份纯 JS**:`refs/claude-code-<ver>/app.js`(~17MB)。它是 `// @bun-cjs` 包的**函数表达式**(尾 `Sfm();})`,靠二进制 trailer 调用、不自调;外部跑法 = `(0,eval)(读到的源)` 取出工厂函数,再 `factory(module.exports, require, module, __filename, __dirname)` 调用。
- **Bun.embeddedFiles 仅 2 个原生件**:`audio-capture.node`(492,184 B)+ `image-processor.node`(1,464,760 B),都是可选音/图功能,均为真 ELF x86-64 共享对象。加载走相对路径 `./vendor/<name>/<platform>/<name>.node`(多候选回退)。
- 其余 229MB = 引擎(~94MB)+ 字节码缓存 + **第二份 bundle 拷贝** + `/$bunfs/root/sourcemap.json` 等,全是冗余/可弃。

**实测(标准 `bun` CLI,无任何嵌入资产,仅 app.js):**

| 命令 | 结果 |
|---|---|
| `--version` | ✓ `2.1.191 (Claude Code)` |
| `--help` | ✓ 完整 usage |
| `mcp list` | ✓ `No MCP servers configured.` |
| `doctor` | TUI 路径,管道下 124(交互/yoga 渲染,非资产缺失致命) |

所有非 TUI 子命令在「裸 bun + app.js」下即跑通。复刻配方:**`bun` + `app.js`(17MB)+ 2 个 `.node`(2MB)≈ 114MB 功能完整等价物**,vs 229MB 单体。运行器见 `run-with-standard-bun.sh`(自包含、tracked)。

**资源自提取(优雅办法):用 loader-hook 让 claude 自己吐。** 外部 bundle 跑在 claude 真实 bun 运行时里,`Bun.embeddedFiles` 已填充,遍历写盘即得 2 个 `.node`:

```bash
# ext-dump.cjs: 遍历 Bun.embeddedFiles,await f.arrayBuffer() 写到 DUMP_DIR,然后 process.exit(0)
CC_EXT="$PWD/ext-dump.cjs" DUMP_DIR=<dir> refs/claude-2.1.191-loaderhook --version
```

**实验产物**(thinbin 94MB、解包入口、dump 的 .node 等)落在 gitignored 的 `refs/thin-loader-exp/`,不入库。

## 完整复刻实验:标准 bun + 提取资源目录(实测达成完整功能等价)

不打包回二进制,而是在 `refs/standalone/` 把资源目录搭出来、把 native 接到 app 探测的真实路径,做全面验证。

**native 加载机制(app.pretty.js 实读):**

```js
var dqo = Q((..) => { ..exports = require("/$bunfs/root/image-processor.node"); });
var pqo = Q((..) => { ..exports = require("/$bunfs/root/audio-capture.node");   });
// 音频 loader:先试 pqo()(虚拟 FS),catch 后回退相对路径
let t3 = `x64-${platform}`;  // = "x64-linux"
let n = [`./vendor/audio-capture/${t3}/audio-capture.node`, `../audio-capture/${t3}/audio-capture.node`];
```

- 两 native 主路径都是 `require("/$bunfs/root/<name>.node")`;全仓**仅这 2 处** `/$bunfs/root/` 引用。
- `image-processor` **无相对回退**,`audio-capture` 有(`./vendor/audio-capture/x64-linux/`)。
- **最干净的接法 = 重定向**:eval app.js 前把源码里 `/$bunfs/root/` 整体替换成提取出的 `resources/`,一次解决两者(并覆盖无回退的 image-processor)。

**搭建的 `refs/standalone/` 布局:**

```
resources/audio-capture.node            # dump 出的原生件(重定向目标)
resources/image-processor.node
vendor/audio-capture/x64-linux/audio-capture.node   # 同时验 audio 的相对回退路径
run.cjs                                 # eval+redirect 入口
```

**全面 battery(标准 `bun`,无专有二进制):**

| 验证项 | 结果 |
|---|---|
| `--version` / `--help` / `mcp list` | ✓ |
| 两 native dlopen(bun 1.3.14) | ✓ audio 出 8 exports(startRecording/microphoneAuthorizationStatus…)、image 出 4(processImage/readClipboardImage/ImageProcessor) |
| 重定向后 app 原样 `require` 解析 | ✓ 两者各解析到 resources/ |
| audio 相对回退 `vendor/x64-linux/` | ✓ 解析 |
| **交互 TUI(PTY)** | ✓ 完整渲染 onboarding:主题选择、框线字符、语法高亮 diff、Monokai —— **yoga/Ink 内联在 app.js,零外部资产即渲染** |
| **`doctor`(PTY)** | ✓ 跑诊断:`Platform: linux-x64`、`Path: …/bun`、`Search: OK (/usr/bin/rg)`(ripgrep 走系统回退) |

上一版 `doctor` 管道下的 124 **纯属交互等待无 TTY**,非资产缺失。

**结论:`bun` + `app.js`(17MB)+ 2 个 redirect 的 `.node`(2MB)≈ 114MB,达成完整功能等价**——CLI、交互 TUI、doctor、原生音/图模块、ripgrep 系统回退全通。唯二未实测:真实模型 API 回合(需鉴权/网络/计费,域外)与实际录音/读剪贴板图(需硬件/交互),但其加载与渲染机制均已验证就绪。

**工具**:`run-with-standard-bun.sh`(自包含运行器,带 `/$bunfs/root/`→`RES_DIR` 重定向)、`dump-embedded-resources.cjs`(自提取 native)、`pty-probe.py`(TUI/交互探针)。`refs/standalone/` 产物 gitignored,不入库。

### 打包形态:claude-shim(极简入口 + 外置资源)

把上面的复刻固化成一个可发行布局:**极简 `claude-shim` 二进制 + 同行的 `claude-resources/`**。shim 只负责按序找 loader 并 `require`(`CC_EXT` → `<shim目录>/claude-resources/loader.js` → `<shim目录>/loader.js`,②③ 相对 `process.execPath` 解析,跨 cwd 可用),loader 加载 `app.js` 并重定向原生件。源码 + 生成脚本见 [`claude-shim/`](claude-shim/)(`claude-shim-entry.js`、`loader.js`、`build.sh`、README);实测 CLI/TUI(PTY)/三级解析/可移植全通,总量 ≈109MB,产物落 gitignored 的 `refs/shim-dist/`。


## 为什么差 115MB 却功能等价?——体积构成实测

分析脚本 `analyze-binary-layout.mjs`(读 ELF section + 扫 `.bun` 段内大可打印块)。2.1.191 实测:

| 构成 | 大小 | 说明 |
|---|---|---|
| 引擎 `.text`+`.rodata` | 76.6 MB | Bun/JavaScriptCore 本体(= `bun` 可执行) |
| `.bun` 段 JS 源码(**一份**) | 16.6 MB | 头部 `// @bun @bytecode @bun-cjs`,即 extract 出的 app.js |
| 2 个 `.node` 原生 | 2.0 MB | audio/image |
| **JSC 字节码** | **~127 MB** | `--bytecode` 预编译,**115MB 差额的主体** |
| 合计 | 228.3 MB | |

**关键洞见:那 115MB 几乎全是 JSC 字节码,它和那 16.6MB 源码是同一个程序的两种形态,不是额外功能。** Bun `--compile --bytecode` 把 JS 预编译成 JavaScriptCore 字节码,让启动跳过解析;但字节码远大于源码(此处 17MB 源 → ~127MB 字节码,膨胀 ~7×)。裸 bun 只带源码时,bun 启动时自己解析/JIT,**行为完全一致、只是冷启动略慢**。

**启动耗时实测(`--version`,三次取最快):**

| | 时间 |
|---|---|
| 原二进制(带字节码) | 0.12 s |
| 裸 bun + app.js 源码(每次解析) | 1.05 s |

即:那 115MB 字节码买的就是这 ~0.9s 冷启动,功能零差异。这就是「砍掉 115MB 功能不变」的根因。(上一轮猜的「第二份 bundle 拷贝」被实测推翻:源码只有一份,大头是字节码。)

> 用 `node analyze-binary-layout.mjs [binary]` 复现本节;默认量干净 `.bak` 副本。

## bun `--bytecode` 能否「只装字节码」做源码保护?——不能(实测)

承上:既然字节码这么大,能不能只留字节码、丢掉源码,顺带保护/混淆源码?**bun 1.3.14 实测:不能。** 脚本 `exp-bytecode-source-protection.sh`。

| 实验 | 做法 | 结果 |
|---|---|---|
| ① 源码是否内嵌 | grep `--bytecode` 二进制 | **是**,源码明文在内(我们也确实提取出来跑了) |
| ② 运行用源码还是字节码 | 改源码 `a*1000`→`a*9999`、字节码不动 | 输出 `40002`→**`399962`**,**跟着源码变 ⇒ 运行时用源码** |
| ③ 源码 load-bearing? | 把源码改成非法 JS(同长)、字节码完好 | **二进制直接启动失败**(`Expected CommonJS module to have a function wrapper`)⇒ 源码**不可剥离** |
| 旁证 | `--minify --bytecode` | 标识符被改名,但**逻辑/常量仍是可读 JS** |

**根因(JSC 惰性编译)**:`--bytecode` 缓存只覆盖**顶层/急切编译**的代码;**嵌套函数体在首次调用时才从源码解析**。所以字节码无法独立运行,bun 必须保留源码——`--bytecode` 是把解析从运行期挪到构建期的**启动缓存**,**不是源码保护**。bun 文档亦明示 `--bytecode` 不混淆源码。

**对「源码保护」的实际含义**:bun 目前给不了真·字节码-only / 加密。唯一能减弱可读性的是 `--bytecode`(无效)与 `--minify`(改名,不改逻辑)。真要保护得靠外部手段(打包加密 + 运行时解密、native 化关键逻辑等),不在 bun 自带能力内。这也回头解释了为何 claude 二进制**必须**含那份 16.6MB 源码——正因字节码不能独立站立。

> 复现:`bash exp-bytecode-source-protection.sh`(需 `bun` 在 PATH,产物落临时目录、跑完即弃)。





