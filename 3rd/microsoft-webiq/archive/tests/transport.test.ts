import assert from "node:assert/strict";
import test from "node:test";
import { search } from "../src/search.ts";
import { MAX_RESPONSE_BYTES } from "../src/transport.ts";
import { describeUpstreamError, formatUpstreamError, parseRetryAfterSeconds } from "../src/upstream-error.ts";
import { settingsFor, withStub } from "./helpers.ts";

test("credentials go out in the header each one belongs to", async () => {
	const stub = await withStub(() => ({ status: 200, body: JSON.stringify({ webResults: [] }) }));
	try {
		const settings = settingsFor({
			CLAUDE_WEBIQ_ENDPOINT: stub.base,
			CLAUDE_WEBIQ_API_KEY: "key-1",
			CLAUDE_WEBIQ_TOKEN: "token-1",
		});
		await search("q", settings);
		assert.equal(stub.seen[0]?.headers["x-apikey"], "key-1");
		assert.equal(stub.seen[0]?.headers.authorization, "Bearer token-1");
	} finally {
		await stub.close();
	}
});

test("no credential header is sent when none is configured", async () => {
	const stub = await withStub(() => ({ status: 200, body: JSON.stringify({ webResults: [] }) }));
	try {
		await search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base }));
		assert.equal(stub.seen[0]?.headers["x-apikey"], undefined);
		assert.equal(stub.seen[0]?.headers.authorization, undefined);
	} finally {
		await stub.close();
	}
});

test("an oversized response is refused, whether it is advertised or merely delivered", async () => {
	const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "https://example.test" });
	await assert.rejects(
		search("q", settings, { fetchImpl: async () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1)) }),
		/exceeded the 1048576-byte limit/,
	);
	await assert.rejects(
		search("q", settings, {
			fetchImpl: async () => new Response("{}", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
		}),
		/exceeded the 1048576-byte limit/,
	);
});

test("a refused connection is recognized even when Node wraps it in an AggregateError", async () => {
	// Node reports a connection failure differently depending on how many addresses it tried: one attempt puts the code on `cause`, several put an AggregateError there with the codes on `cause.errors[]`.
	// Only reading `cause.code` would leave the useful message unreachable for any host that resolves to more than one address, which is what "localhost" usually does.
	const aggregate = new TypeError("fetch failed");
	const inner = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
	(aggregate as { cause?: unknown }).cause = Object.assign(new AggregateError([inner], "all attempts failed"), {
		errors: [inner],
	});
	await assert.rejects(
		search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "https://example.test" }), {
			fetchImpl: async () => {
				throw aggregate;
			},
		}),
		/connection refused.*not running/s,
	);
});

test("a refused connection names the likely cause instead of only 'fetch failed'", async () => {
	// Bind an ephemeral port and release it again, so the address is real, unblocked and certain to refuse.
	// A hard-coded low port would not do: fetch rejects ports such as 1 as "bad port" before it ever tries to connect, which is a different failure entirely.
	const probe = await withStub(() => ({ status: 200, body: "{}" }));
	const closedBase = probe.base;
	await probe.close();
	await assert.rejects(
		search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: closedBase, CLAUDE_WEBIQ_TIMEOUT_MS: "5000" })),
		/connection refused.*not running/s,
	);
});

test("a caller that aborts with a TimeoutError reason is still reported as cancelled", async () => {
	// The cause has to be latched by which signal fired. Reading the combined signal's reason instead would blame the plugin's own timeout for a deadline the caller imposed, and quote a duration that never elapsed.
	const stub = await withStub(async () => {
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		return { status: 200, body: "{}" };
	});
	try {
		const controller = new AbortController();
		setTimeout(() => controller.abort(new DOMException("caller deadline", "TimeoutError")), 30);
		await assert.rejects(
			search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_TIMEOUT_MS: "60000" }), {
				signal: controller.signal,
			}),
			/was cancelled/,
		);
	} finally {
		await stub.close();
	}
});

test("a request that outlives its own timeout says so, with the duration that elapsed", async () => {
	const stub = await withStub(async () => {
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		return { status: 200, body: "{}" };
	});
	try {
		await assert.rejects(
			search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_TIMEOUT_MS: "1000" })),
			/timed out after 1000ms/,
		);
	} finally {
		await stub.close();
	}
});

test("every upstream error envelope produces a readable message", async () => {
	const cases: { status: number; body: unknown; expect: RegExp }[] = [
		// Microsoft's own schema.
		{
			status: 400,
			body: { userMessage: "Invalid input provided.", technicalDetails: "query is required" },
			expect: /HTTP 400.*Invalid input provided\. - query is required/s,
		},
		// ghc-api's route errors, where `error` is an object.
		{ status: 503, body: { error: { message: "Web IQ is not configured on this server." } }, expect: /HTTP 503.*not configured/s },
		// ghc-api's auth gate, where `error` is a bare code string.
		{ status: 401, body: { error: "invalid_token", message: "token rejected" }, expect: /HTTP 401.*invalid_token/s },
	];
	for (const item of cases) {
		const stub = await withStub(() => ({ status: item.status, body: JSON.stringify(item.body) }));
		try {
			await assert.rejects(search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base })), item.expect);
		} finally {
			await stub.close();
		}
	}
});

test("a proxy key rejection is reported as non-retryable rather than as an outage", async () => {
	// ghc-api rewrites the upstream 401 into a 503, which otherwise reads like a transient outage and invites a retry that can never succeed.
	const stub = await withStub(() => ({
		status: 503,
		body: JSON.stringify({
			error: {
				message: "Web IQ rejected this server's API key (upstream HTTP 401). Check webiq_api_key in config.yaml.",
				type: "webiq_search_error",
			},
		}),
	}));
	try {
		await assert.rejects(search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base })), /retrying will not help/);
	} finally {
		await stub.close();
	}
});

test("structured error fields do not collapse to [object Object]", () => {
	// Accepting the default String() form would also stop the caller falling through to a sibling field that does carry a readable message.
	assert.equal(describeUpstreamError({ error: { message: { text: "nested" } }, userMessage: "useful" }, "", 500).message, "useful");
	assert.equal(describeUpstreamError({ technicalDetails: { reason: "x" }, message: "fallback" }, "", 500).message, "fallback");
	assert.equal(describeUpstreamError({ error: {} }, "raw body", 500).message, "raw body");
	assert.equal(describeUpstreamError(undefined, "boom", 500).message, "boom");
	assert.equal(describeUpstreamError({}, "", 500).message, "HTTP 500");
	assert.equal(describeUpstreamError({ error: "nope" }, "", 500).message, "nope");
	assert.equal(describeUpstreamError({ error: { message: "bad\nspoofed" } }, "", 500).message, "bad spoofed");
});

test("the Microsoft error schema is surfaced, not just its prose", () => {
	const details = describeUpstreamError(
		{
			errorCode: "HandlerInvalidInput",
			errorCategory: "UserError",
			userMessage: "Invalid input provided.",
			technicalDetails: "maxResults=100 exceeds maximum=50",
			retryAfter: "60s",
		},
		"",
		400,
	);
	assert.equal(details.code, "HandlerInvalidInput");
	assert.equal(details.category, "UserError");
	assert.equal(details.retryAfter, "60s");
	// The category is what tells a caller whether retrying could ever work.
	assert.match(formatUpstreamError(details, 400, "Web IQ search"), /\[HandlerInvalidInput; UserError; retry after 60s\]/);
});

test("retryAfter is read in both the forms the wire uses", () => {
	assert.equal(parseRetryAfterSeconds("60s"), 60);
	assert.equal(parseRetryAfterSeconds("30"), 30);
	assert.equal(parseRetryAfterSeconds("1.2s"), 2);
	assert.equal(parseRetryAfterSeconds("soon"), undefined);
	assert.equal(parseRetryAfterSeconds(undefined), undefined);
});

test("a body that is not JSON is reported as such", async () => {
	const stub = await withStub(() => ({ status: 200, body: "this is not json", headers: { "content-type": "text/plain" } }));
	try {
		await assert.rejects(search("q", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base })), /not JSON/);
	} finally {
		await stub.close();
	}
});
