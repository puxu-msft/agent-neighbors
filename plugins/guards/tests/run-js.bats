#!/usr/bin/env bats
# Tests for scripts/run-js.sh — the bun-or-node launcher.
#
# Run:  scripts/tests/vendor/bats-core/bin/bats my/guards/tests/run-js.bats
#
# Runtime selection is exercised with stub `bun`/`node` executables on a
# controlled PATH, so the tests don't depend on what's actually installed.
# (The waiting-for-you plugin ships a byte-identical run-js.sh.)

setup() {
    bats_require_minimum_version 1.5.0
    LAUNCHER="$BATS_TEST_DIRNAME/../scripts/run-js.sh"
    BIN="$BATS_TEST_TMPDIR/bin"
    mkdir -p "$BIN"
}

# mkstub <name> <body> — a fake runtime on PATH.
mkstub() {
    printf '#!/usr/bin/env bash\n%s\n' "$2" > "$BIN/$1"
    chmod +x "$BIN/$1"
}

@test "prefers bun when available" {
    mkstub bun 'echo BUN'
    mkstub node 'echo NODE'
    PATH="$BIN:$PATH" run bash "$LAUNCHER" /dummy.mjs
    [ "$status" -eq 0 ]
    [ "$output" = "BUN" ]
}

@test "falls back to node when bun is absent" {
    mkstub node 'echo NODE'   # no bun stub; PATH excludes the real bun dir
    PATH="$BIN:/usr/bin:/bin" run bash "$LAUNCHER" /dummy.mjs
    [ "$status" -eq 0 ]
    [ "$output" = "NODE" ]
}

@test "falls back to node when bun is present but not executable" {
    mkstub bun 'echo BUN'
    chmod -x "$BIN/bun"       # command -v finds it (rc 0) but exec would fail
    mkstub node 'echo NODE'
    # PATH excludes the real bun dir so the non-executable stub is the ONLY bun.
    # --separate-stderr keeps the failed-exec "Permission denied" noise out of $output.
    PATH="$BIN:/usr/bin:/bin" run --separate-stderr bash "$LAUNCHER" /dummy.mjs
    [ "$status" -eq 0 ]
    [ "$output" = "NODE" ]    # execfail → fell through to node
}

@test "preserves the script's exit code (block via exit 2)" {
    mkstub bun 'exit 2'
    PATH="$BIN:$PATH" run bash "$LAUNCHER" /dummy.mjs
    [ "$status" -eq 2 ]
}

@test "preserves exit 2 on the node fallback path too" {
    mkstub node 'exit 2'      # no bun → node branch
    PATH="$BIN:/usr/bin:/bin" run bash "$LAUNCHER" /dummy.mjs
    [ "$status" -eq 2 ]
}

@test "passes stdin through to the runtime" {
    mkstub bun 'cat'   # echo stdin back
    run bash -c "printf 'PAYLOAD' | PATH='$BIN:$PATH' bash '$LAUNCHER' /dummy.mjs"
    [ "$output" = "PAYLOAD" ]
}

@test "passes the script path and extra args through" {
    mkstub bun 'echo "$@"'   # exec runs: bun <script> <args...>
    PATH="$BIN:$PATH" run bash "$LAUNCHER" /the/script.mjs a b
    [ "$output" = "/the/script.mjs a b" ]
}
