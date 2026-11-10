/**
 * Smoke tests for the shipped bundle.
 *
 * `.mcp.json` starts `dist/server.mjs`, but every other test imports from `src/`.
 * Without these two tests a stale committed bundle would keep the whole suite green while Claude Code ran last week's code, and nothing would exercise the real registration, stdio framing, or tool dispatch.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundlePath = join(root, "dist", "server.mjs");

/**
 * Hash the bundle with esbuild's `// <path>` banners removed.
 *
 * Those banners record where each module was resolved from, not what the bundle does.
 * A checkout that reaches its dependencies through a symlink builds a byte-different but semantically identical bundle, and hashing the raw file would report that as a stale bundle - a false red for a perfectly ordinary isolated worktree.
 */
function semanticHash(path: string): string {
	const normalized = readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => !/^\/\/ \S+$/.test(line))
		.join("\n");
	return createHash("sha256").update(normalized).digest("hex");
}

test("the committed bundle matches what the current sources build", () => {
	const outfile = join(mkdtempSync(join(tmpdir(), "webiq-bundle-")), "server.mjs");
	const build = spawnSync(
		join(root, "node_modules", ".bin", "esbuild"),
		[
			join(root, "src", "main.ts"),
			"--bundle",
			"--platform=node",
			"--format=esm",
			"--target=node22",
			`--outfile=${outfile}`,
		],
		{ encoding: "utf8", cwd: root },
	);
	assert.equal(build.status, 0, build.stderr);
	assert.equal(
		semanticHash(outfile),
		semanticHash(bundlePath),
		"dist/server.mjs is out of date with src/ - run `npm run build` and commit the result",
	);
});

test("the shipped bundle serves initialize, tools/list and tools/call over stdio", async () => {
	const stub = createServer(async (req, res) => {
		for await (const _chunk of req) {
			// Drain the request body; the stub answers the same way regardless of it.
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				webResults: [{ url: "https://example.com/a", title: "Stub result", content: "stub passage" }],
			}),
		);
	});
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	const address = stub.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	const endpoint = `http://127.0.0.1:${address.port}`;

	const child = spawn(process.execPath, [bundlePath], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, CLAUDE_WEBIQ_ENDPOINT: endpoint },
	});

	const pending = new Map<number, (message: Record<string, unknown>) => void>();
	let buffer = "";
	let stderr = "";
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
				const message = JSON.parse(line) as { id?: number };
				if (typeof message.id === "number" && pending.has(message.id)) {
					pending.get(message.id)?.(message as Record<string, unknown>);
					pending.delete(message.id);
				}
			} catch {
				// A partial line; keep buffering.
			}
		}
	});

	let nextId = 1;
	const request = (method: string, params: unknown) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`${method} timed out; stderr: ${stderr.slice(0, 400)}`));
			}, 15_000);
			pending.set(id, (message) => {
				clearTimeout(timer);
				resolve(message);
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	try {
		const init = (await request("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "bundle-test", version: "0" },
		})) as { result?: { serverInfo?: { name?: string } } };
		assert.equal(init.result?.serverInfo?.name, "microsoft-webiq");
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

		const list = (await request("tools/list", {})) as { result?: { tools?: { name: string }[] } };
		const names = (list.result?.tools ?? []).map((tool) => tool.name).sort();
		assert.deepEqual(names, ["webiq_browse", "webiq_search"]);

		const call = (await request("tools/call", {
			name: "webiq_search",
			arguments: { query: "stub query" },
		})) as { result?: { isError?: boolean; content?: { text?: string }[] } };
		assert.notEqual(call.result?.isError, true, call.result?.content?.[0]?.text);
		const text = call.result?.content?.[0]?.text ?? "";
		assert.match(text, /Untrusted web content/);
		assert.match(text, /"url":"https:\/\/example\.com\/a"/);
	} finally {
		child.kill();
		await new Promise<void>((resolve) => stub.close(() => resolve()));
	}
});

test("the shipped bundle reads config.json, and the environment still wins over it", async () => {
	// The config file is the surface most people will actually configure, and it is only real if the built artifact honours it.
	const configFile = join(mkdtempSync(join(tmpdir(), "webiq-bundle-config-")), "config.json");
	writeFileSync(configFile, JSON.stringify({ verticals: ["web", "news"], browse: false }), "utf8");

	const fromFile = await listTools({ CLAUDE_WEBIQ_CONFIG: configFile });
	assert.deepEqual(fromFile, ["webiq_search"], "browse: false in the file was not honoured");

	const overridden = await listTools({ CLAUDE_WEBIQ_CONFIG: configFile, CLAUDE_WEBIQ_BROWSE: "true" });
	assert.deepEqual(overridden, ["webiq_browse", "webiq_search"], "the environment did not override the file");
});

/** Ask the shipped bundle for its tool list under a given environment. */
function listTools(env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<string[]> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [bundlePath], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:8313", ...env },
		});
		let buffer = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`no response within ${timeoutMs}ms; stderr: ${stderr.slice(0, 400)}`));
		}, timeoutMs);
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("exit", (code) => {
			if (code !== 0 && code !== null) {
				clearTimeout(timer);
				reject(new Error(stderr.trim() || `bundle exited with code ${code}`));
			}
		});
		child.stdout.on("data", (chunk) => {
			buffer += String(chunk);
			let index: number;
			while ((index = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (!line) continue;
				try {
					const message = JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } };
					if (message.id === 1) {
						child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
					} else if (message.id === 2) {
						clearTimeout(timer);
						child.kill();
						resolve((message.result?.tools ?? []).map((tool) => tool.name).sort());
						return;
					}
				} catch {
					// A partial line; keep buffering.
				}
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
