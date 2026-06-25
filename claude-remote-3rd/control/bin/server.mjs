#!/usr/bin/env node
// bin/server.mjs — start the control-plane + data-plane bridge server (the protocol observatory + driver).
//   node bin/server.mjs          (listens on http://127.0.0.1:8787)
//   Env: PORT (default 8787), RC_VERBOSE=1 (dump bodies), RC_DATAPLANE_WSS (data-plane base for spawn fields)
import { listen } from '../src/server.mjs'
listen()
