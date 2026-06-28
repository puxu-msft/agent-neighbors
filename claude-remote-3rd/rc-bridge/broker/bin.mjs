#!/usr/bin/env bun
// broker/bin.mjs — register with the control plane, poll /work/poll, spawn a real claude worker per work item (the `claude remote-control` server-mode role). The spawn contract comes from the ccr-ingress member's src/spawn.mjs. Start the api server first, then `broker/drive.mjs queue-work` to make it spawn.
import { main } from './orchestrator.mjs'
main().catch((e) => {
  console.error('[orchestrator] fatal', e)
  process.exit(1)
})
