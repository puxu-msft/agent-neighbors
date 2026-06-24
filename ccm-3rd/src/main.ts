import { buildServer } from "./server";

const claudeArgv = process.env.CCM_CLAUDE_ARGV
  ? JSON.parse(process.env.CCM_CLAUDE_ARGV)
  : ["claude", "--print", "--output-format", "stream-json", "--input-format", "stream-json"];

const app = buildServer({ claudeArgv });
const port = Number(process.env.PORT ?? "8787");
Bun.serve({ port, fetch: app.fetch });
console.log(`ccm-3rd MA backend on http://localhost:${port}  (claude: ${claudeArgv[0]})`);
