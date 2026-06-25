#!/usr/bin/env node
// bin/orchestrator.mjs — register with the control plane, poll /work/poll, spawn a real claude worker per
// work item (the `claude remote-control` server-mode role). The spawn contract comes from the ingress
// member's src/spawn.mjs. Start `bin/server.mjs` first, then `bin/drive.mjs queue-work` to make it spawn.
import { main } from '../src/orchestrator.mjs'
main().catch((e) => {
  console.error('[orchestrator] fatal', e)
  process.exit(1)
})
