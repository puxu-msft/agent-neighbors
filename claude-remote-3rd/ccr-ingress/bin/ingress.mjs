#!/usr/bin/env bun
// bin/ingress.mjs — 被动 ingress 入口(env-旗标驱动,**向后兼容**原 server.mjs)。
//
// 这是 E2E 联调用的入口:`CCR_TLS=1 CCR_PORT=8788 bun bin/ingress.mjs`(或经 server.mjs shim)。
// 读 env 旗标(CCR_AUTO_APPROVE / CCR_REGISTER_HOOK / CCR_MCP_SERVER / CCR_STOP_HOOK / CCR_REWRITE_BASH / CCR_FAKE_INFERENCE)→ 启用对应能力,行为与重构前逐字一致(由 test-selfcheck 字节级守门)。
//
// 顶层裸 import 副作用即 listen——l1.sh/inject.sh 依赖 `bun server.mjs` 立即起监听。

import { startIngress } from "../src/transport.mjs";
import { createWireLog } from "../src/wire-log.mjs";
import { capabilitiesFromEnv } from "../src/capabilities/index.mjs";
import { createLogger } from "../../shared/log.mjs";
import { installLifecycle } from "../../shared/lifecycle.mjs";

const PORT = Number(process.env.CCR_PORT ?? 8787);
const HOST = process.env.CCR_BIND ?? "127.0.0.1"; // loopback by default; set CCR_BIND=0.0.0.0 to expose
const USE_TLS = process.env.CCR_TLS === "1";
const FINDINGS = new URL("../findings/", import.meta.url).pathname;
const CERT_DIR = new URL("../certs/", import.meta.url).pathname;

const { appendWire, wireLogPath } = createWireLog(FINDINGS);
const capabilities = capabilitiesFromEnv(process.env);

const ingress = startIngress({ port: PORT, host: HOST, useTls: USE_TLS, certDir: CERT_DIR, capabilities, appendWire });
installLifecycle({ logger: createLogger("ccr-ingress"), shutdown: async () => { ingress.stop(); } });

appendWire({ dir: "server-up", tls: USE_TLS, url: `${USE_TLS ? "https" : "http"}://${HOST}:${PORT}` });
console.error(`[ccr] fake CCR ingress listening on ${USE_TLS ? "https" : "http"}://${HOST}:${PORT}  (TLS=${USE_TLS}, Ctrl-C to stop)`);
console.error(`[ccr] wire log → ${wireLogPath}`);
