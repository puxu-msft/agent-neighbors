import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { McpCodexManager, formatBody } from "../src/mcp/manager.mjs";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { CodexSession } from "../src/codex/session.mjs";
import { EVENT, CATEGORY, CLAUDE_SENTINEL } from "../src/codex/events.mjs";
import { NOTIFY, METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient, attachSession } from "./_lib.mjs";
let failures = 0;
function check(label, cond){ const ok=!!cond; console.log(`${ok?"✓":"✗"} ${label}`); if(!ok) failures++; }
const settle = () => new Promise((r)=>setTimeout(r,5));
const CH = "notifications/claude/channel";
const STEER_OK = { [METHOD.THREAD_START]:()=>({thread:{id:"thr_1"}}), [METHOD.TURN_START]:()=>({turn:{id:"t1",status:"inProgress"}}), [METHOD.TURN_STEER]:(p)=>({turn:{id:p.expectedTurnId}}), [METHOD.TURN_INTERRUPT]:()=>({}) };
async function makeOracle(){ const frames=[]; const transport={async start(){},async send(m){frames.push(m);},async close(){},onmessage:null,onclose:null,onerror:null}; const manager=new McpCodexManager({}); const {server}=buildServer(manager); await server.connect(transport); manager.notify=makeNotify(server); return {manager,frames}; }
async function makeHandle(manager,opts={}){ const client=new FakeCodexClient({responses:STEER_OK}); const session=new CodexSession(client,{}); attachSession(client,session); await session.start(); const handle=new McpCodexHandle(session,{ handleId:"h1", emitPush:true, pushFn:(p)=>manager._pushNudge(p), bodyFn:(p)=>manager._pushBody(p), categories:[CATEGORY.TEXT], ...opts }); return {client,handle}; }
// formatBody carries the body + handle + seq; truncated adds a poll hint
{
  const full = formatBody({ handle:"h1", reason:"message", seq:3, text:"hello world", truncated:false });
  check("formatBody carries handle", /h1/.test(full));
  check("formatBody carries the codex body", /hello world/.test(full));
  const cut = formatBody({ handle:"h1", reason:"message", seq:4, text:"loooong", truncated:true });
  check("truncated formatBody appends a ll_poll hint", /ll_poll/.test(cut) && /truncated/i.test(cut));
}
// mid-turn agentMessage pushes a body frame
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager);
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"working on it" } });
  await settle();
  const bodyFrames = frames.filter(f=>f.method===CH && /working on it/.test(f.params?.content??""));
  check("mid-turn agentMessage pushes a body frame with the text (before turn-completed)", bodyFrames.length===1);
  check("body-push meta.seq is a STRING (CC zod record<string,string>)", typeof bodyFrames[0]?.params?.meta?.seq === "string");
}
// PUSH_BODY=false -> nudge only (no body)
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager, { pushBody:false });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"secret body" } });
  await settle();
  check("pushBody=false never leaks the body into a push frame", !frames.some(f=>/secret body/.test(f.params?.content??"")));
}
// truncation at pushBodyMax
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager, { pushBodyMax:8 });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"0123456789ABCDEF" } });
  await settle();
  const f = frames.find(x=>x.method===CH && /truncated/i.test(x.params?.content??""));
  check("a body over pushBodyMax is truncated with a poll hint", !!f && !/ABCDEF/.test(f.params.content));
}
// A compaction lifecycle event uses the unified event seam, not the message/text body seam.
{
  const { manager, frames } = await makeOracle();
  const { client } = await makeHandle(manager);
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"contextCompaction" } });
  await settle();
  check("a compaction event triggers no message/text body frame", !frames.some(f=>/<(?:message|text)\b/.test(f.params?.content??"")));
}
// PUSH_BODY_MAX is a UTF-8 byte ceiling and never cuts a multibyte code point.
{
  const { manager, frames } = await makeOracle();
  const { client, handle } = await makeHandle(manager, { pushBodyMax:7 });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:"中😀文" } });
  await settle();
  const bodyEvent = handle.buffer.find((event)=>event.kind==="message" && event.text==="中😀文");
  const f = frames.find(x=>x.method===CH && /truncated/i.test(x.params?.content??""));
  check("UTF-8 byte truncation keeps the complete Chinese+emoji prefix", !!f && /中😀/.test(f.params.content));
  check("UTF-8 byte truncation excludes the code point beyond the byte ceiling", !/中😀文/.test(f?.params?.content??""));
  check("UTF-8 byte truncation never emits a replacement character", !/�/.test(f?.params?.content??""));
  check("a truncated body does not write a full-push de-dup ack", !!bodyEvent && !handle.pushedFullSeqs.has(bodyEvent.seq));
  check("a UTF-8 byte-truncated body remains available in full through poll", handle.poll().some(e=>e.kind==="message" && e.text==="中😀文"));
}
// MAJOR-1: a fully-pushed MESSAGE is NOT re-delivered by a later poll; a truncated one IS
{
  const { manager } = await makeOracle();
  const { client, handle } = await makeHandle(manager);           // categories include text, pushBody default
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:`${CLAUDE_SENTINEL} short msg` } }); // full push
  await settle();
  const polled = handle.poll();
  check("a fully body-pushed MESSAGE is NOT re-delivered by poll (no double-投)", !polled.some(e=>e.kind==="message" && e.text===`${CLAUDE_SENTINEL} short msg`));
  check("but a NON-message buffered event (turn-started) is still delivered by poll", polled.some(e=>e.kind==="turn-started"));
}
{
  const { manager } = await makeOracle();
  const { client, handle } = await makeHandle(manager, { pushBodyMax:4 });
  client.emitNotification(NOTIFY.TURN_STARTED, { turn:{id:"t1"} });
  client.emitNotification(NOTIFY.ITEM_COMPLETED, { item:{ type:"agentMessage", text:`${CLAUDE_SENTINEL} truncateme` } }); // truncated push
  await settle();
  const polled = handle.poll();
  check("a TRUNCATED body-pushed MESSAGE IS delivered in full by poll", polled.some(e=>e.kind==="message" && e.text===`${CLAUDE_SENTINEL} truncateme`));
}
console.log(failures===0 ? "\nPASS" : `\nFAIL: ${failures}`);
if (failures>0) process.exit(1);
