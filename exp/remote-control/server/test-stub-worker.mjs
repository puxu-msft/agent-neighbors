#!/usr/bin/env node
// test-stub-worker.mjs — stands in for `claude` in the orchestrator isolation test.
// Records the argv + bridge-contract env it was spawned with to $STUB_OUT, then exits 0.
import { writeFileSync } from 'node:fs'
const keys = [
  'CLAUDE_CODE_ENVIRONMENT_KIND',
  'CLAUDE_CODE_USE_CCR_V2',
  'CLAUDE_CODE_WORKER_EPOCH',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'NODE_EXTRA_CA_CERTS',
]
const env = {}
for (const k of keys) env[k] = process.env[k]
writeFileSync(process.env.STUB_OUT, JSON.stringify({ argv: process.argv.slice(2), env }, null, 2))
