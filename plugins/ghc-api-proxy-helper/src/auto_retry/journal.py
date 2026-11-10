"""Append-only JSONL journal of the interrupted turns this server was told about."""

from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
from typing import Any


def append(path: Path, record: dict[str, Any]) -> None:
    """Append one record as a single JSONL line, whole.

    Each Claude Code session spawns its own copy of this server, so several processes share one journal file, and a `message` copied verbatim from an upstream failure has no length bound — an HTML error page arrives as one multi-kilobyte record. `O_APPEND` alone does not settle that: it makes each individual `write(2)` land at the current end of file, but nothing guarantees one record is one `write(2)` — a partial write, or a buffered text stream splitting a large payload, leaves a gap another process can append into. Holding an exclusive `flock` across the whole write loop removes the question instead of relying on a size argument, and every writer that goes through this function honours it.

    Measured on Linux/ext4, records of 200 KB from six concurrent writers stay intact even without the lock, so this is a guarantee rather than a fix for an observed tear.

    `fcntl.flock` is POSIX; this plugin runs under Claude Code on Linux and macOS, and no Windows path is supported. It has to be `flock` rather than `fcntl.lockf`: the MCP SDK dispatches tool calls onto a worker thread pool, and POSIX record locks are accounted per process, so two threads of one server would both "hold" a `lockf` lock and exclude nothing. `flock` binds to the open file description, and each call here opens its own.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")

    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        # os.write may write less than asked; the loop is what makes "one record, one line" true rather than merely likely.
        written = 0
        while written < len(payload):
            written += os.write(fd, payload[written:])
    finally:
        # Closing releases the lock, so an unlock call would be redundant. The unlock happens after the last write either way.
        os.close(fd)


def read_all(path: Path) -> list[dict[str, Any]]:
    """Parse the whole journal. For tests and for eyeballing a session after the fact."""
    if not path.exists():
        return []
    with path.open(encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]
