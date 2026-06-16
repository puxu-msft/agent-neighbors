#!/usr/bin/env bash
# exp/win-fs-poc/run.sh — 在所有可达执行面跑 poc.mjs，原始结果归档到 ./results/
#
# 三个面：
#   ext4   : WSL 原生 node（POSIX 基线/对照）           —— 总是跑
#   ntfs   : Windows 原生 node.exe（真 NTFS via libuv）  —— 若发现 node.exe 则跑（真正目标）
#   drvfs  : WSL node 操作 /mnt/c（9p 翻译层，文档禁区）  —— 若 /mnt/c 可达则跑
#
# 在真 Windows 机上单独验 NTFS：把本目录拷过去，`node poc.mjs run C:\some\scratch ntfs-win32`。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/results"; mkdir -p "$OUT"
strip_unc() { tr -d '\r' | grep -vE "UNC paths are not supported|CMD.EXE was started|^'\\\\\\\\wsl"; }

echo "######## 1) ext4 (WSL 原生 node, POSIX 基线) ########"
node "$HERE/poc.mjs" run "$HERE/.scratch-ext4" ext4 | tee "$OUT/log.ext4.txt"
cp -f "$HERE/.scratch-ext4/results/result.ext4.json" "$OUT/" 2>/dev/null

# ── 发现 Windows node.exe ──
WINNODE=""
for c in "/mnt/c/Program Files/Volta/node.exe" "/mnt/c/Program Files/nodejs/node.exe"; do
  [ -x "$c" ] && WINNODE="$c" && break
done
if [ -z "$WINNODE" ] && command -v cmd.exe >/dev/null 2>&1; then
  p="$(cmd.exe /c "where node" 2>/dev/null | tr -d '\r' | head -1)"
  [ -n "$p" ] && WINNODE="$(printf '%s' "$p" | sed 's#\\#/#g; s#^C:#/mnt/c#')"
fi

if [ -n "$WINNODE" ] && [ -x "$WINNODE" ]; then
  echo; echo "######## 2) ntfs-win32 (Windows 原生 node.exe, 真 NTFS) ########"
  # WIN tmp 目录（node.exe 视角的 Windows 路径）+ 其 WSL 映射
  WINTMP_W="$("$WINNODE" -e "process.stdout.write(require('os').tmpdir())" 2>/dev/null | strip_unc)"
  WINTMP_WSL="$(printf '%s' "$WINTMP_W" | sed 's#\\#/#g; s#^\([A-Za-z]\):#/mnt/\L\1#')"
  STAGE_WSL="$WINTMP_WSL/neighbors-fs-poc"; STAGE_W="$WINTMP_W\\neighbors-fs-poc"
  mkdir -p "$STAGE_WSL"; cp -f "$HERE/poc.mjs" "$STAGE_WSL/poc.mjs"
  "$WINNODE" "$STAGE_W\\poc.mjs" run "$STAGE_W\\scratch" ntfs-win32 2>&1 | strip_unc | tee "$OUT/log.ntfs-win32.txt"
  cp -f "$STAGE_WSL/scratch/results/result.ntfs-win32.json" "$OUT/" 2>/dev/null
else
  echo; echo "######## 2) ntfs-win32 跳过：未发现 Windows node.exe ########"
fi

# ── DrvFs /mnt/c（9p 禁区）──
if [ -d /mnt/c ]; then
  echo; echo "######## 3) drvfs (WSL node on /mnt/c, 9p 翻译层·文档禁区) ########"
  DRV="/mnt/c/Users/${USER:-Public}/AppData/Local/Temp/neighbors-fs-poc-drvfs"
  [ -d "/mnt/c/Users/${USER:-}" ] || DRV="/mnt/c/temp/neighbors-fs-poc-drvfs"
  mkdir -p "$DRV" 2>/dev/null && \
    node "$HERE/poc.mjs" run "$DRV/scratch" drvfs 2>&1 | tee "$OUT/log.drvfs.txt" && \
    cp -f "$DRV/scratch/results/result.drvfs.json" "$OUT/" 2>/dev/null
else
  echo; echo "######## 3) drvfs 跳过：/mnt/c 不可达 ########"
fi

echo; echo "完成。原始结果 + 日志在 $OUT/"
