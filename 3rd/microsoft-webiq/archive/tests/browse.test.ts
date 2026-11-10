import assert from "node:assert/strict";
import test from "node:test";
import { browse, MIN_RETRY_DELAY_MS, renderBrowse } from "../src/browse.ts";
import { settingsFor, withStub } from "./helpers.ts";

test("browse returns the document and frames it as untrusted", async () => {
	const stub = await withStub((_body, path) => {
		assert.equal(path, "/v3/browse");
		return {
			status: 200,
			body: JSON.stringify({
				url: "https://example.com/page",
				title: "Example",
				content: "# Heading\n\nBody.",
				crawledAt: "2026-08-30T12:00:00Z",
			}),
		};
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const response = await browse("https://example.com/page", settings);
		assert.equal(response.document?.title, "Example");
		const sent = stub.seen[0]?.body as Record<string, unknown>;
		assert.equal(sent.liveCrawl, "none");
		assert.equal(sent.contentFormat, "markdown");
		const rendered = renderBrowse(response);
		assert.match(rendered, /Untrusted web content/);
		assert.match(rendered, /"passage":"# Heading/);
	} finally {
		await stub.close();
	}
});

test("browse refuses a URL it cannot use rather than sending it", async () => {
	const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:9" });
	await assert.rejects(browse("not a url", settings), /requires an http\(s\) URL/);
	await assert.rejects(browse(`https://example.test/${"a".repeat(2100)}`, settings), /at most 2048 characters/);
});

test("browse fails closed when the endpoint has a custom path", async () => {
	// Silently POSTing a browse body at a route that was never advertised is worse than refusing the tool.
	const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:8313/proxy/search" });
	await assert.rejects(browse("https://example.com/", settings), /is unavailable/);
});

test("browse turns a 202 into an actionable retry message instead of polling forever", async () => {
	const stub = await withStub(() => ({
		status: 202,
		body: JSON.stringify({ url: "https://example.com/page", retryAfter: "45s" }),
	}));
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_BROWSE_TIMEOUT_MS: "1000" });
		const response = await browse("https://example.com/page", settings, { liveCrawl: true });
		assert.equal(response.document, undefined);
		assert.equal(response.retryAfterSeconds, 45);
		assert.match(renderBrowse(response), /still crawling.*Retry in about 45s/s);
	} finally {
		await stub.close();
	}
});

test("browse retries a 202 within the time budget and returns the finished document", async () => {
	let hits = 0;
	const stub = await withStub(() => {
		hits += 1;
		if (hits === 1) return { status: 202, body: JSON.stringify({ retryAfter: "1s" }) };
		return { status: 200, body: JSON.stringify({ url: "https://example.com/page", title: "Done", content: "body" }) };
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const started = Date.now();
		const response = await browse("https://example.com/page", settings, { liveCrawl: true });
		assert.equal(response.document?.title, "Done");
		assert.equal(stub.seen[0]?.method, "POST");
		assert.ok(Date.now() - started >= 1_000, "the advertised delay was not honoured");
	} finally {
		await stub.close();
	}
});

test("a zero-second retryAfter does not turn one browse into a request storm", async () => {
	let hits = 0;
	const stub = await withStub(() => {
		hits += 1;
		if (hits < 3) return { status: 202, body: JSON.stringify({ retryAfter: "0s" }) };
		return { status: 200, body: JSON.stringify({ url: "https://example.com/page", title: "Done", content: "body" }) };
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const started = Date.now();
		const response = await browse("https://example.com/page", settings, { liveCrawl: true });
		assert.equal(response.document?.title, "Done");
		assert.equal(hits, 3);
		// The threshold is a literal rather than the production constant: importing that constant would let it be lowered to zero and this assertion would move with it.
		assert.equal(MIN_RETRY_DELAY_MS, 1_000, "the documented floor changed; update this test deliberately");
		assert.ok(Date.now() - started >= 2_000, "the minimum backoff was ignored");
	} finally {
		await stub.close();
	}
});

test("cancelling during a 202 wait takes effect immediately, not after the advertised delay", async () => {
	// The wait used to be a bare timer, so a cancelled browse stayed alive for the whole advertised delay, and the configurable ceiling for that is ten minutes.
	const stub = await withStub(() => ({
		status: 202,
		body: JSON.stringify({ url: "https://example.com/page", retryAfter: "30s" }),
	}));
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_BROWSE_TIMEOUT_MS: "600000" });
		const controller = new AbortController();
		const started = Date.now();
		const pending = browse("https://example.com/page", settings, { liveCrawl: true, signal: controller.signal });
		setTimeout(() => controller.abort(), 50);
		await assert.rejects(pending, /cancelled/);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 5_000, `cancellation took ${elapsed}ms, so the wait is not observing the signal`);
	} finally {
		await stub.close();
	}
});

test("browse explains 404, 403 and 430 in terms the caller can act on", async () => {
	const cases: { status: number; expect: RegExp }[] = [
		{ status: 404, expect: /not in the Web IQ index; retry with live_crawl=true/ },
		{ status: 403, expect: /policy block or filtered content/ },
		{ status: 430, expect: /Too many on-demand crawls/ },
	];
	for (const item of cases) {
		const stub = await withStub(() => ({
			status: item.status,
			body: JSON.stringify({ errorCode: "X", errorCategory: "UserError", userMessage: "upstream said no" }),
		}));
		try {
			const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
			await assert.rejects(browse("https://example.com/page", settings), item.expect);
		} finally {
			await stub.close();
		}
	}
});

test("a browse result flagged as adult says so", async () => {
	const stub = await withStub(() => ({
		status: 200,
		body: JSON.stringify({ url: "https://example.com/page", title: "T", content: "c", isAdult: true }),
	}));
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const response = await browse("https://example.com/page", settings);
		assert.equal(response.document?.details?.adult, "true");
	} finally {
		await stub.close();
	}
});
