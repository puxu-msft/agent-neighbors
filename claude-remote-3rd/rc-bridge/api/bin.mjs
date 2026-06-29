#!/usr/bin/env bun
// api/bin.mjs — start the control-plane bridge server (the protocol observatory). The data plane is now ccr-ingress (ADR-016).
//   bun api/bin.mjs          (listens on http://127.0.0.1:8787)
//   Env: PORT (default 8787), RC_VERBOSE=1 (dump bodies), RC_DATAPLANE_WSS (data-plane base for spawn fields)
import { listen } from './server.mjs'
import { logger } from './log.mjs'
import { installLifecycle } from '../../shared/lifecycle.mjs'

const server = listen()
installLifecycle({ logger, shutdown: async () => { await new Promise((r) => server.close(r)) } })
