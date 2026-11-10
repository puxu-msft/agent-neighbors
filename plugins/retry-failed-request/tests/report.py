"""汇总 e2e.sh 的一次运行，Linux、macOS、Windows 通用，Python 3.9+，只用标准库。

后端日志：只看最后一段（后端启动或 /reset 之后），模型请求按（带不带标记，回了什么）计数，不带标记的逐条列出。
调试日志：摘出 mod 的灰字、API 错误、被跳过或超时的 hook、加载失败与压缩相关的行，前 12 条照列，其余只报条数和最后一条。
两个文件都逐行读，不整份载入。

用法：python -I -X utf8 report.py <server.log> <debug.log>
"""
import re
import sys
from collections import Counter

DEBUG_PATTERN = re.compile(r"ui\.log: |Error in API|turn\.step.*(expired|lingering|skipped)|hook skipped|failed to load|[Cc]ompact(ing|ion) ")
SHOW = 12
WIDTH = 260


def lines(path: str):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                yield line.rstrip("\r\n")
    except FileNotFoundError:
        print(f"  （没有 {path}）")


def server(path: str) -> None:
    print("==== server (since last start or reset)")
    header = ""
    counts: Counter[tuple[str, str]] = Counter()
    others: list[str] = []
    for line in lines(path):
        if line.startswith("--- "):
            header, counts, others = line, Counter(), []
        elif line.startswith("POST"):
            kind = "marked" if "marked=True" in line else "other"
            counts[(kind, line.rsplit("-> ", 1)[-1])] += 1
            if kind == "other":
                others.append(line)
    if header:
        print(header)
    for (kind, answer), n in sorted(counts.items()):
        print(f"  {kind:6} -> {answer}: {n}")
    for line in others:
        print("  other:", line)


def debug(path: str) -> None:
    print("==== mod / errors in debug log")
    n = 0
    last = ""
    for line in lines(path):
        if DEBUG_PATTERN.search(line):
            n += 1
            if n <= SHOW:
                print(line[:WIDTH])
            else:
                last = line[:WIDTH]
    if n > SHOW:
        print(f"  ... ({n - SHOW} more) last: {last}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("用法：report.py <server.log> <debug.log>")
    server(sys.argv[1])
    debug(sys.argv[2])
