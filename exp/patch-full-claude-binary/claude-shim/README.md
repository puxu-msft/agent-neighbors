# claude-shim — 极简入口 + 外置资源的可运行 claude

把 229MB 专有二进制拆成「**极简 shim 二进制 + 同行的 `claude-resources/` 目录**」:shim 只负责找到并 `require` 一个 loader,loader 加载提取出的 `app.js` 并把嵌入原生件的虚拟路径重定向到资源目录。改 loader/资源无需重编 shim。

详见上级 [FINDINGS.md](../FINDINGS.md)(提取 / 注入 / thin-loader / 标准 bun 复刻 / 体积构成 / 字节码不保护源码)。

## 文件(本目录,tracked 源)

| 文件 | 作用 |
|---|---|
| `claude-shim-entry.js` | 编译入口源码。`bun build --compile` 它得到 `claude-shim`。三级 loader 解析 |
| `loader.js` | 外部 loader。进 `claude-resources/`,eval `app.js` + `/$bunfs/root/`→资源目录重定向 |
| `build.sh` | 生成发行布局到 gitignored 的 `../refs/shim-dist/` |

## loader 解析顺序(claude-shim-entry.js)

1. `process.env.CC_EXT` —— 覆盖,指向任意 loader(相对 cwd)
2. `<shim 目录>/claude-resources/loader.js` —— 默认发行布局
3. `<shim 目录>/loader.js` —— 扁平布局回退

②③ 相对 **shim 二进制自身**(`process.execPath`)解析,故从任意 cwd 调用都能找到自带资源(已实测)。

## 发行布局(build.sh 产物,gitignored)

```
shim-dist/
  claude-shim                     # ≈94.6MB(bun 引擎地板,不可再小)
  claude-resources/
    loader.js
    app.js                        # ≈17MB,提取的 bundle
    audio-capture.node            # ≈0.5MB
    image-processor.node          # ≈1.5MB
```

总计 ≈109MB(vs 原 229MB;差额是原二进制的 ~127MB JSC 字节码,纯启动缓存、非功能——见 FINDINGS)。

## 构建 / 运行

```bash
# 前置:refs/claude-code-<ver>/app.js(extract-bundle.mjs)+ 两个 .node(dump-embedded-resources.cjs)
./build.sh
./../refs/shim-dist/claude-shim --version      # 从任意 cwd 调用绝对路径亦可
```

## 实测

- CLI:`--version` / `--help` / `mcp list` ✓(跨 cwd、整体移动后仍 ✓)
- 交互 TUI(PTY):onboarding 完整渲染 ✓
- 三级解析 + 优先级(CC_EXT > claude-resources/loader.js > ./loader.js)✓
- 缺资源:友好报错列出尝试过的路径

**权衡**:shim 不含字节码,`app.js` 每次启动现解析(`--version` ~1.05s vs 原二进制 ~0.12s);功能完全一致。这是「外置源码、薄二进制」与「内嵌字节码、厚二进制」的取舍。
