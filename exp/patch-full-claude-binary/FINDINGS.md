# patch-full-claude-binary — 让 claude 二进制加载外部 bundle js

**问题**:我们已经能把 `claude` 二进制里的 js 逆向提取出来(见 `refs/claude-code-<ver>/app.js`,提取器 `exp/remote-control/tools/extract-bundle.mjs`)。**反过来**——能不能实验性地修改二进制,注入逻辑、或让它直接执行磁盘上一份外部 bundle js?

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

