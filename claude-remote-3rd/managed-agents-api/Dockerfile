# managed-agents-api — local Anthropic-compatible Managed Agents backend (Role-4 impersonator).
#
# The standalone entrypoint (managed-agents-api/main.ts) imports ../shared, so the BUILD CONTEXT
# must be the repo root, not the module dir:
#
#   docker build -f managed-agents-api/Dockerfile -t ma-backend .        # run from the repo root
#   docker run --rm -p 8787:8787 -v ma-data:/data ma-backend
#
# This image ships only the MA backend. The model/inference channel — the `claude` binary — is
# operator-supplied and user-owned (Role-4 scope boundary): mount or install it so it is on PATH
# inside the container (e.g. -v /usr/local/bin/claude:/usr/local/bin/claude:ro), or set
# CCM_CLAUDE_ARGV to your launcher. Without it the backend still starts and /healthz is ok, but
# /readyz reports not_ready and sessions cannot execute a turn.
FROM oven/bun:1

WORKDIR /app
# Zero runtime dependencies (bun:sqlite is built in; ULID is hand-rolled) — no `bun install` needed.
# Copy shared/ first (changes rarely) then the module, preserving the ../shared relative import.
COPY shared ./shared
COPY managed-agents-api ./managed-agents-api
WORKDIR /app/managed-agents-api

# Persistence on by default; mount a volume at /data so the catalog survives container recreation.
# Bind 0.0.0.0 because the container is the isolation boundary and the port is published deliberately
# (the loopback perimeter of ADR-018 is provided by not publishing the port / by the orchestrator).
ENV MA_DATA_DIR=/data \
    MA_BIND=0.0.0.0 \
    PORT=8787
VOLUME ["/data"]
EXPOSE 8787

# Container liveness: is the process serving? Readiness (claude resolvable + data dir writable) is at
# /readyz for an orchestrator to gate traffic — it needs the operator-supplied claude, so it is NOT
# the container HEALTHCHECK (which would flap on a claude-less image).
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "run", "main.ts"]
