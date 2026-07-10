import { buildServer, makeNotify } from "../src/mcp/server.mjs";
import { McpCodexManager, formatBody } from "../src/mcp/manager.mjs";
let failures = 0;
function check(label, cond){ const ok=!!cond; console.log(`${ok?"✓":"✗"} ${label}`); if(!ok) failures++; }
// formatBody carries the body + handle + seq; truncated adds a poll hint
{
  const full = formatBody({ handle:"h1", reason:"message", seq:3, text:"hello world", truncated:false });
  check("formatBody carries handle", /h1/.test(full));
  check("formatBody carries the codex body", /hello world/.test(full));
  const cut = formatBody({ handle:"h1", reason:"message", seq:4, text:"loooong", truncated:true });
  check("truncated formatBody appends a codex_poll hint", /codex_poll/.test(cut) && /truncated/i.test(cut));
}
console.log(failures===0 ? "\nPASS" : `\nFAIL: ${failures}`);
if (failures>0) process.exit(1);
