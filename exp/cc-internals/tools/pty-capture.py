#!/usr/bin/env python3
# pty-capture.py — spawn `claude` on a real PTY we own, capture the RAW byte stream, and report
# every OSC (Operating System Command) escape it emits. Used to empirically verify that the
# interactive CLI signals busy/idle to the terminal via OSC 1337 (iTerm2 progress) and OSC 133
# (semantic prompt).
#
# Why a raw PTY (not tmux/script): tmux re-renders into a grid and `script` is awkward to drive.
# We open a PTY, give the slave to claude as its controlling terminal (so it renders the full TUI),
# and read the master side ourselves — the exact bytes claude writes toward the terminal.
#
# Usage:
#   python3 pty-capture.py --seconds 6 [--send "say hi\r" --send-after 2.5] [--cols 120 --rows 40]
#                          [-- claude args...]
# Output: writes raw capture to capture.raw and prints a decoded list of OSC sequences.

import argparse, os, pty, select, sys, time, re, fcntl, termios, struct, signal

ap = argparse.ArgumentParser()
ap.add_argument("--claude", default=os.path.expanduser("~/.local/bin/claude"))
ap.add_argument("--seconds", type=float, default=6.0, help="total capture window")
ap.add_argument("--send", action="append", default=[], help="input to type (repeatable)")
ap.add_argument("--send-after", action="append", default=[], help="delay before matching --send")
ap.add_argument("--cols", type=int, default=120)
ap.add_argument("--rows", type=int, default=40)
ap.add_argument("--out", default="capture.raw")
ap.add_argument("rest", nargs=argparse.REMAINDER, help="-- extra claude args")
args = ap.parse_args()

claude_args = [a for a in args.rest if a != "--"]
sends = list(zip([float(x) for x in args.send_after] + [1.0] * (len(args.send) - len(args.send_after)), args.send))

pid, master = pty.fork()
if pid == 0:  # child: become claude on the slave PTY
    os.execvp(args.claude, [args.claude] + claude_args)
    os._exit(127)

# parent: set window size so the TUI lays out, then read master raw
winsz = struct.pack("HHHH", args.rows, args.cols, 0, 0)
fcntl.ioctl(master, termios.TIOCSWINSZ, winsz)

buf = bytearray()
start = time.monotonic()
sent = [False] * len(sends)
try:
    while time.monotonic() - start < args.seconds:
        now = time.monotonic() - start
        for i, (delay, data) in enumerate(sends):
            if not sent[i] and now >= delay:
                os.write(master, data.encode().decode("unicode_escape").encode("latin1"))
                sent[i] = True
        r, _, _ = select.select([master], [], [], 0.2)
        if master in r:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
finally:
    try:
        os.kill(pid, signal.SIGINT)
        time.sleep(0.3)
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass

with open(args.out, "wb") as f:
    f.write(buf)

# decode OSC sequences: ESC ] ... (BEL | ESC \). Also catch DCS tmux-passthrough ESC P tmux; ...
ESC = 0x1b
osc = []
i = 0
n = len(buf)
while i < n:
    if buf[i] == ESC and i + 1 < n and buf[i + 1] == ord("]"):
        j = i + 2
        body = bytearray()
        while j < n:
            if buf[j] == 0x07:  # BEL terminator
                j += 1; break
            if buf[j] == ESC and j + 1 < n and buf[j + 1] == ord("\\"):  # ST terminator
                j += 2; break
            body.append(buf[j]); j += 1
        osc.append(bytes(body))
        i = j
    else:
        i += 1

# summarize
from collections import Counter
def classify(b):
    s = b.decode("latin1", "replace")
    code = s.split(";", 1)[0]
    label = {"0": "title", "1": "icon", "2": "title", "8": "hyperlink", "9": "iterm/notify",
             "133": "SEMANTIC_PROMPT", "1337": "iTerm2", "777": "ghostty", "21337": "tab_status",
             "99": "kitty-notify"}.get(code, "?")
    return code, label, s[:80]

print(f"[capture] {len(buf)} bytes -> {args.out};  {len(osc)} OSC sequences")
seen = Counter()
samples = {}
for b in osc:
    code, label, s = classify(b)
    key = f"OSC {code} ({label})"
    seen[key] += 1
    samples.setdefault(key, s)
for key, cnt in seen.most_common():
    print(f"  {key:32} x{cnt:<4}  e.g. ESC]{samples[key]}")
# explicit busy/idle verdict
codes = {classify(b)[0] for b in osc}
print("\n[verdict]")
print("  OSC 1337 (iTerm2 progress, busy indicator):", "PRESENT" if "1337" in codes else "absent (capability-gated)")
print("  OSC 133  (semantic prompt, waiting marker): ", "PRESENT" if "133" in codes else "absent (capability-gated)")

# OSC 0/2 title-glyph state channel (the universal, always-on busy/idle signal).
# Leading glyph: braille frame (U+2800..U+28FF) = BUSY/working; sparkle ✳ (U+2733) = IDLE/waiting.
titles = [b.decode("utf-8", "replace") for b in osc if b[:2] in (b"0;", b"2;")]
def title_state(t):
    body = t.split(";", 1)[1] if ";" in t else t
    g = body[:1]
    if "⠀" <= g <= "⣿":
        return "BUSY"
    if g == "✳":
        return "IDLE"
    return "?"
if titles:
    transitions = [title_state(t) for t in titles]
    print("  OSC 0/2 title-glyph channel:                 PRESENT")
    print(f"    states over capture: {' '.join(transitions)}")
    for t in titles:
        print(f"      title={t!r}  -> {title_state(t)}")
else:
    print("  OSC 0/2 title-glyph channel:                 absent")
