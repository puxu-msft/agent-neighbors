/**
 * push-filter-contract.mjs — independent assertion of the three-valued push_filter
 * behavior (P2). Drives a real McpCodexHandle over a FakeCodexClient with the push
 * seam wired to a recording transport, then asserts which completed agentMessages
 * trigger a server body-push (notifications/claude/channel):
 *   all        -> every mid-turn agentMessage pushes
 *   tagged     -> ONLY messages codex prefixes with the ⟦to-claude⟧ sentinel
 *   gated-only -> no agentMessage pushes (gates still nudge; not exercised here)
 * The sentinel oracle is imported (CLAUDE_SENTINEL) rather than re-spelled, so the
 * test and the code under test share one source of truth for the tag.
 */
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { McpCodexHandle, CLAUDE_SENTINEL } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
const settle=()=>new Promise(r=>setTimeout(r,5)); const CH="notifications/claude/channel";
const STEER_OK={ [METHOD.THREAD_START]:()=>({thread:{id:"thr_1"}}), [METHOD.TURN_START]:()=>({turn:{id:"t1"}}), [METHOD.TURN_STEER]:(p)=>({turn:{id:p.expectedTurnId}}), [METHOD.TURN_INTERRUPT]:()=>({}) };
async function makeOracle(){const frames=[];const transport={async start(){},async send(m){frames.push(m);},async close(){},onmessage:null,onclose:null,onerror:null};const manager=new McpCodexManager({});const {server}=buildServer(manager);await server.connect(transport);manager.notify=makeNotify(server);return {manager,frames};}
async function handleWith(manager,pushFilter){const client=new FakeCodexClient({responses:STEER_OK});const session=new CodexSession(client,{});attachSession(client,session);await session.start();new McpCodexHandle(session,{handleId:"h1",emitPush:true,pushFn:(p)=>manager._pushNudge(p),bodyFn:(p)=>manager._pushBody(p),pushFilter});return client;}
async function emitTwoMsgs(client){ client.emitNotification(NOTIFY.TURN_STARTED,{turn:{id:"t1"}}); client.emitNotification(NOTIFY.ITEM_COMPLETED,{item:{type:"agentMessage",text:"plain narration"}}); client.emitNotification(NOTIFY.ITEM_COMPLETED,{item:{type:"agentMessage",text:`${CLAUDE_SENTINEL} hey supervisor`}}); await settle(); }
const bodyCount=(frames)=>frames.filter(f=>f.method===CH && /codex h1/.test(f.params?.content??"")).length;
// all -> both
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"all"); await emitTwoMsgs(c); check("all: both agentMessages push", bodyCount(frames)===2); }
// tagged -> only the sentinel-tagged one
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"tagged"); await emitTwoMsgs(c); check("tagged: only the ⟦to-claude⟧-tagged message pushes", bodyCount(frames)===1); check("tagged: the pushed one carries the supervisor line", frames.some(f=>/hey supervisor/.test(f.params?.content??""))); check("tagged: plain narration is NOT pushed", !frames.some(f=>/plain narration/.test(f.params?.content??""))); }
// gated-only -> none
{ const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"gated-only"); await emitTwoMsgs(c); check("gated-only: no agentMessage pushes", bodyCount(frames)===0); }
// AC-filter-2: high fan-out under "all" -> every message pushes 1:1 (no silent swallow / coalesce)
{ const N=7; const {manager,frames}=await makeOracle(); const c=await handleWith(manager,"all");
  c.emitNotification(NOTIFY.TURN_STARTED,{turn:{id:"t1"}});
  for(let i=0;i<N;i++) c.emitNotification(NOTIFY.ITEM_COMPLETED,{item:{type:"agentMessage",text:`msg ${i}`}});
  await settle();
  check(`all(fan-out N=${N}): push count == N (no swallow/coalesce)`, bodyCount(frames)===N); }
console.log(failures===0?"\nPASS":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
