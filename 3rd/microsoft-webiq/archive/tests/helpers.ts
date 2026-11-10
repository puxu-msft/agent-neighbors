/** Shared fixtures for the test suite: a stub upstream, a quiet settings loader, and a child-process runner for assertions that must be killable. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { loadSettings, type Settings } from "../src/settings.ts";

export const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
export const testsDir = fileURLToPath(new URL("./", import.meta.url));

export interface StubReply {
	status: number;
	body: string;
	headers?: Record<string, string>;
}

export interface Stub {
	base: string;
	/** Every request the stub received, in order. */
	seen: { method: string; path: string; body: unknown; headers: Record<string, string | string[] | undefined> }[];
	close: () => Promise<void>;
	server: Server;
}

/** Start a one-off HTTP server that answers with whatever the handler returns. */
export async function withStub(handler: (body: string, path: string) => StubReply | Promise<StubReply>): Promise<Stub> {
	const seen: Stub["seen"] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw || "{}");
		} catch {
			parsed = raw;
		}
		// The method is recorded because every Web IQ v3 route requires POST, and nothing else would notice it changing.
		seen.push({ method: req.method ?? "", path: req.url ?? "", body: parsed, headers: req.headers });
		const reply = await handler(raw, req.url ?? "");
		res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
		res.end(reply.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("stub did not bind");
	return {
		base: `http://127.0.0.1:${address.port}`,
		seen,
		server,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

/** A stub that always answers with the same JSON payload. */
export function jsonStub(payload: unknown, status = 200): Promise<Stub> {
	return withStub(() => ({ status, body: JSON.stringify(payload) }));
}

/** Settings without the config file and without stderr noise, so a test describes its configuration in one place. */
export function settingsFor(env: NodeJS.ProcessEnv = {}, warnings: string[] = []): Settings {
	return loadSettings({ env, file: {}, warn: (message) => warnings.push(message) });
}

/**
 * Run assertions in a killable child process.
 *
 * Anything that exercises the renderer's budget loop belongs here. If that loop ever stops terminating again, calling it in the test runner's own process would seize the event loop and the suite would hang instead of failing - and a suite that hangs has to be killed from outside, which produces no usable result.
 *
 * The fixtures come from `./fixtures.ts` rather than from this template string, and the preamble proves one is well formed before anything is measured.
 * TypeScript cannot see into a string, and a fixture that is quietly missing a field does not fail an assertion - it changes what is being measured while everything stays green.
 */
export function runInChild(body: string): void {
	const script = `
		import assert from "node:assert/strict";
		import { renderSearch } from "${srcDir}search.ts";
		import { assertFixtureIsSound, recordFixture, searchFixture } from "${testsDir}fixtures.ts";

		const search = searchFixture;
		const records = (n, passageChars) => Array.from({ length: n }, (_, i) => recordFixture(i, passageChars));
		// If this ever stops holding, every measurement below is about something other than what it claims.
		assertFixtureIsSound(search(2, 100));
		assertFixtureIsSound(search(1, 5000, "classic"));

		${body}
		process.stdout.write("ok");
	`;
	const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
		timeout: 30_000,
		encoding: "utf8",
	});
	assert.equal(run.signal, null, `child did not terminate within 30s: ${run.stderr}`);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout, "ok");
}
