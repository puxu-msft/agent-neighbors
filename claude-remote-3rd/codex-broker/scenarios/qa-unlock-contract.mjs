import { buildThreadOptions, envBool, envPosInt } from "../src/mcp/manager.mjs";
let failures=0; function check(l,c){const ok=!!c;console.log(`${ok?"✓":"✗"} ${l}`);if(!ok)failures++;}
{
  const o = buildThreadOptions({ config: { "features.default_mode_request_user_input": true }, cwd: "/tmp" });
  check("buildThreadOptions passes the feature dotted key through into config", o.config && o.config["features.default_mode_request_user_input"] === true);
}
// F2 empty-string trap: an UNSET userConfig expands to "" in .mcp.json env (the
// `${user_config.X}` no-fallback rule, cc-plugin-runtime-deps). PUSH_NUDGES/PUSH_BODY/
// PUSH_BODY_MAX are now wired, so envBool/envPosInt MUST treat "" as unset and return
// the safe default — else wiring the knob would silently flip a defaulted-ON feature OFF.
// These call the REAL manager helpers (the same ones the DEFAULT_PUSH_* consts use).
{
  process.env.__QA_EMPTY_BOOL = "";
  process.env.__QA_EMPTY_INT = "";
  check("envBool('' ) falls back to default true (unset PUSH_BODY/PUSH_NUDGES stays ON)", envBool("__QA_EMPTY_BOOL", true) === true);
  check("envBool('' , false) still falls back (default preserved, not coerced)", envBool("__QA_EMPTY_BOOL", false) === false);
  check("envPosInt('' ) falls back to default 2048 (unset PUSH_BODY_MAX stays 2048)", envPosInt("__QA_EMPTY_INT", 2048) === 2048);
  check("envBool(missing var) falls back to default", envBool("__QA_NEVER_SET", true) === true);
  delete process.env.__QA_EMPTY_BOOL;
  delete process.env.__QA_EMPTY_INT;
}
console.log(failures===0?"\nPASS":`\nFAIL: ${failures}`); if(failures>0)process.exit(1);
