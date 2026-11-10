/**
 * Executable entry point for the stdio MCP server.
 *
 * This file exists so that starting the server never depends on comparing `import.meta.url` with `process.argv[1]`.
 * Node resolves `import.meta.url` to the real path while `process.argv[1]` keeps the path as it was invoked, so a plugin root reached through a symlink makes such a guard false and the process then exits without ever connecting the transport - a failure with no error message anywhere.
 * A dedicated entry has nothing to detect: being run is the only thing it does.
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.ts";

async function main(): Promise<void> {
	const server = createServer();
	await server.connect(new StdioServerTransport());
}

main().catch((error) => {
	// A misconfiguration is the usual reason to land here, and for that a stack trace buries the one line that matters.
	// The stack is still available when something genuinely unexpected needs debugging.
	const debug = process.env.CLAUDE_WEBIQ_DEBUG;
	const message = error instanceof Error ? (debug ? (error.stack ?? error.message) : error.message) : String(error);
	process.stderr.write(`[webiq] ${message}\n`);
	if (!debug) process.stderr.write("[webiq] Set CLAUDE_WEBIQ_DEBUG=1 for the full stack trace.\n");
	process.exitCode = 1;
});
