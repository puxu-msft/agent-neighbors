import { buildThreadOptions } from "../src/mcp/manager.mjs";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
{
  const o = buildThreadOptions({ config: { "features.default_mode_request_user_input": true }, cwd: "/tmp" });
  check("buildThreadOptions passes the feature dotted key through into config", o.config && o.config["features.default_mode_request_user_input"] === true);
}
console.log(failures===0?"\nPASS":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
