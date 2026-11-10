import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";
import {
	buildSearchDescription,
	buildSearchInputSchema,
	createBrowseHandler,
	createSearchHandler,
	SEARCH_TOOL,
	SERVER_NAME,
	SERVER_VERSION,
} from "../src/server.ts";
import type { SearchResponse } from "../src/search.ts";
import { settingsFor } from "./helpers.ts";

const entryPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:8313" });

test("the tool name is specific enough to survive alongside other MCP servers", () => {
	assert.equal(SEARCH_TOOL, "webiq_search");
});

test("the package, plugin and server versions agree", async () => {
	const { readFileSync } = await import("node:fs");
	const packageManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const pluginManifest = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
	assert.equal(SERVER_VERSION, packageManifest.version);
	assert.equal(pluginManifest.version, packageManifest.version);
});

test("a single-vertical install advertises a schema with no vertical property", () => {
	// An enum with one value tells the model nothing it can act on and costs context to read.
	// The expected value is written out in full: comparing property names only would let a changed description, bound or required list through.
	assert.deepEqual(z.toJSONSchema(buildSearchInputSchema(["web"])), {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: {
			query: {
				type: "string",
				minLength: 1,
				maxLength: 400,
				description: "A focused search-engine query. Resolve pronouns and conversation references first.",
			},
			max_results: {
				type: "integer",
				minimum: 1,
				maximum: 10,
				description: "How many ranked results to return (1-10).",
			},
		},
		required: ["query"],
		additionalProperties: false,
	});
});

test("enabling more verticals adds exactly those to the schema enum, in the configured order", () => {
	const schema = JSON.parse(JSON.stringify(z.toJSONSchema(buildSearchInputSchema(["news", "web", "classic"]))));
	assert.deepEqual(Object.keys(schema.properties).sort(), ["max_results", "query", "vertical"]);
	assert.deepEqual(schema.properties.vertical.enum, ["news", "web", "classic"]);
	assert.match(schema.properties.vertical.description, /Defaults to news/);
});

test("the search schema accepts only a focused query and a bounded result count", () => {
	const schema = buildSearchInputSchema(["web"]);
	assert.equal(schema.safeParse({ query: "latest node release" }).success, true);
	assert.equal(schema.safeParse({ query: "q", max_results: 10 }).success, true);
	assert.equal(schema.safeParse({ query: "" }).success, false);
	assert.equal(schema.safeParse({ query: "x".repeat(401) }).success, false);
	assert.equal(schema.safeParse({ query: "q", max_results: 11 }).success, false);
	assert.equal(schema.safeParse({ query: "q", extra: true }).success, false);
	// A vertical that is not enabled is refused by the schema itself, before any request goes out.
	assert.equal(schema.safeParse({ query: "q", vertical: "news" }).success, false);
});

test("the tool description follows the enabled verticals", () => {
	const web = buildSearchDescription(["web"]);
	assert.match(web, /site:example\.com/);

	// A single non-web vertical is the case where the description is all the model has: no `vertical` property exists to hint at what this instance searches.
	const news = buildSearchDescription(["news"]);
	assert.match(news, /news articles/);
	assert.equal(/site:/.test(news), false, "site: operators are documented for web search only");
	assert.equal(/public web/.test(news), false, "a news-only instance must not describe itself as web search");

	assert.match(buildSearchDescription(["news", "images"]), /news, images/);
});

test("the search handler forwards the vertical, the result count and the cancellation", async () => {
	let seen: { vertical?: string; maxResults?: number; signal?: AbortSignal } = {};
	const response: SearchResponse = {
		query: "latest node release",
		vertical: "web",
		elapsedMs: 10,
		records: [{ title: "Node.js", url: "https://nodejs.org", passage: "v24" }],
	};
	const handler = createSearchHandler(settings, async (_query, _settings, options) => {
		seen = { vertical: options?.vertical, maxResults: options?.maxResults, signal: options?.signal };
		return response;
	});

	const controller = new AbortController();
	const result = await handler(
		{ query: response.query, vertical: "web", max_results: 3 },
		{ mcpReq: { signal: controller.signal } },
	);
	assert.equal(seen.vertical, "web");
	assert.equal(seen.maxResults, 3);
	assert.equal(seen.signal, controller.signal);
	assert.equal(result.isError, undefined);
	assert.match(result.content[0].text, /"rank":1,"title":"Node\.js"/);
	assert.match(result.content[0].text, /Untrusted web content/);
});

test("the browse handler forwards the caller's cancellation to the client", async () => {
	// Deleting this wiring is invisible to every other test: the tool still answers, it just stops being cancellable.
	let seen: AbortSignal | undefined;
	const controller = new AbortController();
	const handler = createBrowseHandler(settings, async (_url, _settings, options) => {
		seen = options?.signal;
		return {
			url: "https://example.com/a",
			elapsedMs: 1,
			document: { title: "t", url: "https://example.com/a", passage: "c" },
		};
	});
	await handler({ url: "https://example.com/a" }, { mcpReq: { signal: controller.signal } });
	assert.equal(seen, controller.signal);
});

test("an upstream failure becomes a tool error the model can read, not a transport error", async () => {
	const handler = createSearchHandler(settings, async () => {
		throw new Error("proxy unavailable");
	});
	const result = await handler({ query: "q" });
	assert.equal(result.isError, true);
	assert.equal(result.content[0].text, "proxy unavailable");
});

interface ToolDescriptor {
	name: string;
	description?: string;
	annotations?: Record<string, unknown>;
}

/** Drive a spawned entry through initialize, then ask it for its tool list. */
function connect(entry: string, env: NodeJS.ProcessEnv = {}, timeoutMs = 20_000): Promise<{ name: string; tools: ToolDescriptor[] }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", entry], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:8313", CLAUDE_WEBIQ_CONFIG: "/nonexistent.json", ...env },
		});
		let buffer = "";
		let stderr = "";
		let serverName = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`no response within ${timeoutMs}ms; stderr: ${stderr.slice(0, 500)}`));
		}, timeoutMs);
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.stdout.on("data", (chunk) => {
			buffer += String(chunk);
			let index: number;
			while ((index = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (!line) continue;
				try {
					const message = JSON.parse(line) as {
						id?: number;
						result?: { serverInfo?: { name?: string }; tools?: ToolDescriptor[] };
					};
					if (message.id === 1) {
						serverName = message.result?.serverInfo?.name ?? "";
						child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
					} else if (message.id === 2) {
						clearTimeout(timer);
						child.kill();
						resolve({ name: serverName, tools: message.result?.tools ?? [] });
						return;
					}
				} catch {
					// A partial line; keep buffering.
				}
			}
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("exit", (code) => {
			// A server that refuses to start says why on stderr; surfacing that immediately beats waiting out the timeout.
			if (code !== 0 && code !== null) {
				clearTimeout(timer);
				reject(new Error(stderr.trim() || `entry exited with code ${code}`));
			}
		});
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
			})}\n`,
		);
	});
}

async function describeTools(entry: string, env: NodeJS.ProcessEnv = {}): Promise<ToolDescriptor[]> {
	return (await connect(entry, env)).tools;
}

async function listTools(entry: string, env: NodeJS.ProcessEnv = {}, timeoutMs = 20_000): Promise<{ name: string; tools: string[] }> {
	const result = await connect(entry, env, timeoutMs);
	return { name: result.name, tools: result.tools.map((tool) => tool.name).sort() };
}

test("browse does not claim to be read-only, because live_crawl is not", async () => {
	// Annotations are tool-wide and cannot follow the argument. With live_crawl the tool asks Web IQ to crawl a page on demand, which creates external state - the dedicated 430 "too many on-demand crawls" status is the evidence.
	const tools = await describeTools(entryPath);
	const browse = tools.find((tool) => tool.name === "webiq_browse");
	assert.ok(browse, "browse should be registered by default");
	assert.equal(browse.annotations?.readOnlyHint, false);
	assert.equal(browse.annotations?.idempotentHint, undefined, "a repeated live crawl has not been shown to be free");

	const search = tools.find((tool) => tool.name === "webiq_search");
	assert.equal(search?.annotations?.readOnlyHint, true);
});

test("the entry starts when invoked directly", async () => {
	const result = await listTools(entryPath);
	assert.equal(result.name, SERVER_NAME);
	assert.deepEqual(result.tools, ["webiq_browse", "webiq_search"]);
});

test("the entry also starts when invoked through a symlink", async () => {
	// Node resolves `import.meta.url` to the real path while `process.argv[1]` keeps the symlink, so an entry guarded by comparing the two would silently never connect here.
	const link = join(mkdtempSync(join(tmpdir(), "webiq-symlink-")), "entry.ts");
	symlinkSync(entryPath, link);
	assert.equal((await listTools(link)).name, SERVER_NAME);
});

test("browse is registered by default and can be switched off", async () => {
	assert.deepEqual((await listTools(entryPath, { CLAUDE_WEBIQ_BROWSE: "false" })).tools, ["webiq_search"]);
});

test("a misconfiguration stops startup with one readable line rather than a stack trace", async () => {
	// The usual reason to land in the entry's error path is a bad setting, and for that a stack buries the one line that matters.
	await assert.rejects(listTools(entryPath, { CLAUDE_WEBIQ_VERTICALS: "nwes" }, 8_000), /names no usable vertical/);
});
