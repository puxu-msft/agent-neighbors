import assert from "node:assert/strict";
import test from "node:test";
import { renderSearch, search } from "../src/search.ts";
import type { VerticalName } from "../src/verticals.ts";
import { jsonStub, settingsFor, withStub } from "./helpers.ts";

const ALL_VERTICALS = "web,news,images,videos,classic";

test("each vertical posts to its own path and sends exactly the fields it documents", async () => {
	// Comparing key sets alone let two real regressions through: dropping language and region from every non-web vertical, and lowering the per-vertical maxResults ceilings to 1.
	// Every shared optional knob is configured here and the whole body is compared, so a missing field and a wrong value both fail.
	const cases: { vertical: VerticalName; path: string; stub: unknown; body: Record<string, unknown> }[] = [
		{
			vertical: "web",
			path: "/v3/search/web",
			stub: { webResults: [] },
			body: { query: "hello", maxResults: 4, contentFormat: "passage", maxLength: 3000, language: "zh", region: "CN", safeSearch: "off" },
		},
		// News documents no safeSearch parameter.
		{
			vertical: "news",
			path: "/v3/search/news",
			stub: { newsResults: [] },
			body: { query: "hello", maxResults: 4, contentFormat: "passage", maxLength: 3000, language: "zh", region: "CN" },
		},
		// Images and Videos have no document body, so no contentFormat and no maxLength.
		{
			vertical: "images",
			path: "/v3/search/images",
			stub: { imageResults: [] },
			body: { query: "hello", maxResults: 4, language: "zh", region: "CN", safeSearch: "off" },
		},
		{
			vertical: "videos",
			path: "/v3/search/videos",
			stub: { videoResults: [] },
			body: { query: "hello", maxResults: 4, language: "zh", region: "CN", safeSearch: "off" },
		},
		// Classic counts answer types, not results, so maxResults would be meaningless to it.
		{
			vertical: "classic",
			path: "/v3/search/classic",
			stub: { webResults: [] },
			body: { query: "hello", maxLength: 3000, language: "zh", region: "CN" },
		},
	];

	for (const item of cases) {
		const stub = await jsonStub(item.stub);
		try {
			const settings = settingsFor({
				CLAUDE_WEBIQ_ENDPOINT: stub.base,
				CLAUDE_WEBIQ_VERTICALS: ALL_VERTICALS,
				CLAUDE_WEBIQ_SAFE_SEARCH: "off",
				CLAUDE_WEBIQ_LANGUAGE: "zh",
				CLAUDE_WEBIQ_REGION: "CN",
			});
			await search("hello", settings, { vertical: item.vertical, maxResults: 4 });
			assert.equal(stub.seen[0]?.path, item.path, `${item.vertical} used the wrong path`);
			// Every Web IQ v3 route requires POST, and nothing else in the suite would notice the verb changing.
			assert.equal(stub.seen[0]?.method, "POST", `${item.vertical} used the wrong HTTP method`);
			assert.deepEqual(stub.seen[0]?.body, item.body, `${item.vertical} sent the wrong body`);
		} finally {
			await stub.close();
		}
	}
});

test("news results keep the publisher and read their text from the documented field", async () => {
	const stub = await jsonStub({
		newsResults: [
			{ url: "https://news.example/a", title: "Headline", content: "Body text.", source: "Example Times", language: "en" },
		],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,news" });
		const response = await search("q", settings, { vertical: "news" });
		assert.equal(response.vertical, "news");
		assert.equal(response.records[0]?.details?.source, "Example Times");
		// The main text has to be pinned too: reading it from the wrong field leaves the publisher assertion green and the passage empty.
		assert.equal(response.records[0]?.passage, "Body text.");
		assert.match(renderSearch(response), /"source":"Example Times"/);
	} finally {
		await stub.close();
	}
});

test("image results carry the host page and dimensions, and their text is the caption", async () => {
	const stub = await jsonStub({
		imageResults: [
			{
				url: "https://img.example/a.png",
				title: "A picture",
				caption: "A generated caption",
				hostPageUrl: "https://host.example/page",
				width: 800,
				height: 600,
			},
		],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,images" });
		const record = (await search("q", settings, { vertical: "images" })).records[0];
		assert.equal(record?.details?.size, "800x600");
		assert.equal(record?.details?.host_page, "https://host.example/page");
		assert.equal(record?.passage, "A generated caption");
	} finally {
		await stub.close();
	}
});

test("video results carry the publisher, length, views and the moment Web IQ points at", async () => {
	const stub = await jsonStub({
		videoResults: [
			{
				url: "https://video.example/a",
				title: "A talk",
				summary: "An AI summary.",
				publishedBy: "Example Channel",
				length: "00:12:34",
				viewCount: 4321,
				isAdult: true,
				bestMomentIndex: 1,
				moments: [
					{ title: "Intro", startTime: "0.00:00:05", momentUrl: "https://video.example/a?t=5" },
					{ title: "The answer", startTime: "0.00:04:10", momentUrl: "https://video.example/a?t=250" },
				],
			},
		],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,videos" });
		const record = (await search("q", settings, { vertical: "videos" })).records[0];
		assert.equal(record?.details?.published_by, "Example Channel");
		assert.equal(record?.details?.length, "00:12:34");
		assert.equal(record?.details?.views, "4321");
		assert.equal(record?.passage, "An AI summary.");
		// The moment Web IQ itself points at links to the relevant span rather than the top of the video.
		assert.equal(record?.details?.best_moment, "The answer @ 0.00:04:10");
		assert.equal(record?.details?.best_moment_url, "https://video.example/a?t=250");
		// With safeSearch off the caller has to be able to tell which rows carry the label.
		assert.equal(record?.details?.adult, "true");
	} finally {
		await stub.close();
	}
});

test("a video with no summary falls back to its description", async () => {
	const stub = await jsonStub({
		videoResults: [{ url: "https://video.example/b", title: "B", description: "Only a description." }],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,videos" });
		assert.equal((await search("q", settings, { vertical: "videos" })).records[0]?.passage, "Only a description.");
	} finally {
		await stub.close();
	}
});

test("every vertical drops a result whose URL cannot be used, except classic", async () => {
	// A ranked web result exists to be cited; an answer such as a time zone lookup does not have a page to cite.
	const arrayKeys: Record<string, string> = {
		web: "webResults",
		news: "newsResults",
		images: "imageResults",
		videos: "videoResults",
	};
	for (const vertical of ["web", "news", "images", "videos"] as VerticalName[]) {
		const stub = await jsonStub({ [arrayKeys[vertical] as string]: [{ url: "javascript:alert(1)", title: "bad" }] });
		try {
			const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: ALL_VERTICALS });
			assert.deepEqual((await search("q", settings, { vertical })).records, [], `${vertical} kept an unusable URL`);
		} finally {
			await stub.close();
		}
	}

	const classic = await jsonStub({ timeZoneResults: [{ title: "Tokyo", description: "UTC+9" }] });
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: classic.base, CLAUDE_WEBIQ_VERTICALS: ALL_VERTICALS });
		const records = (await search("q", settings, { vertical: "classic" })).records;
		assert.equal(records.length, 1);
		assert.equal(records[0]?.url, undefined);
		assert.equal(records[0]?.title, "Tokyo");
	} finally {
		await classic.close();
	}
});

test("a vertical that is not enabled is refused with an actionable message", async () => {
	const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:9" });
	await assert.rejects(search("q", settings, { vertical: "news" }), /not enabled.*verticals setting/s);
});

test("classic gives every answer type a turn instead of letting the first array take the budget", async () => {
	// Walking the arrays in order let a long first array hide every other answer type, which defeats the only reason to call classic.
	const stub = await jsonStub({
		webResults: Array.from({ length: 10 }, (_, i) => ({ url: `https://a.example/${i}`, title: `Web ${i}`, content: "w" })),
		newsResults: [{ url: "https://n.example/1", title: "News hit", content: "n", source: "N" }],
		timeZoneResults: [{ title: "Tokyo", description: "UTC+9" }],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,classic" });
		const kinds = (await search("q", settings, { vertical: "classic" })).records.map((record) => record.kind);
		assert.equal(new Set(kinds).size, 3, `expected all three answer types, got ${kinds.join(", ")}`);
		assert.deepEqual(kinds.slice(0, 3), ["web", "news", "timeZone"]);
	} finally {
		await stub.close();
	}
});

test("classic puts the documented answer types first, in the plugin's own vertical order", async () => {
	// The priority has to be looked up by the vertical the array maps to, not by the kind label: `imageResults` yields the kind `image` while the vertical is `images`, and comparing the label against the vertical names sorted images and videos in with the undocumented types.
	const stub = await jsonStub({
		timeZoneResults: [{ title: "Tokyo", description: "UTC+9" }],
		videoResults: [{ url: "https://v.example/1", title: "V", summary: "v" }],
		appResults: [{ title: "An app" }],
		imageResults: [{ url: "https://i.example/1.png", title: "I", caption: "i" }],
		newsResults: [{ url: "https://n.example/1", title: "N", content: "n" }],
		webResults: [{ url: "https://w.example/1", title: "W", content: "w" }],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,classic" });
		const kinds = (await search("q", settings, { vertical: "classic", maxResults: 10 })).records.map((r) => r.kind);
		assert.deepEqual(kinds, ["web", "news", "image", "video", "app", "timeZone"]);
	} finally {
		await stub.close();
	}
});

test("classic ordering does not depend on the order of the JSON keys", async () => {
	// Two responses carrying identical content in a different field order must show the caller the same answers.
	const contents = {
		webResults: [{ url: "https://a.example/1", title: "Web hit", content: "w" }],
		newsResults: [{ url: "https://n.example/1", title: "News hit", content: "n" }],
		timeZoneResults: [{ title: "Tokyo", description: "UTC+9" }],
	};
	const seen: string[][] = [];
	for (const body of [
		{ ...contents },
		{ timeZoneResults: contents.timeZoneResults, newsResults: contents.newsResults, webResults: contents.webResults },
	]) {
		const stub = await jsonStub(body);
		try {
			const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,classic" });
			seen.push((await search("q", settings, { vertical: "classic" })).records.map((record) => record.kind ?? ""));
		} finally {
			await stub.close();
		}
	}
	assert.deepEqual(seen[0], seen[1]);
});

test("classic output says that rank is presentation order rather than a ranking", async () => {
	const stub = await jsonStub({ webResults: [{ url: "https://a.example/1", title: "Web hit", content: "w" }] });
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: "web,classic" });
		const rendered = renderSearch(await search("q", settings, { vertical: "classic" }));
		assert.match(rendered, /Web IQ classic search/);
		assert.match(rendered, /not a ranking across types/);
		assert.match(rendered, /"kind":"web"/);
	} finally {
		await stub.close();
	}
});

test("an unexpected payload shape is reported rather than rendered as nothing", async () => {
	const stub = await jsonStub({ results: [] });
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		await assert.rejects(search("q", settings), /no webResults array/);
	} finally {
		await stub.close();
	}
	await assert.rejects(search("   ", settingsFor({ CLAUDE_WEBIQ_ENDPOINT: "http://127.0.0.1:9" })), /non-empty query/);
});

test("maxResults limits the ranked candidates considered, not the surviving results", async () => {
	// The slice happens before validation, so an unusable candidate in the first slot costs a slot rather than being replaced by the next one.
	// This is the intended contract - the same maxResults was already sent upstream, and a search may legitimately return fewer usable results than requested - so it is pinned here rather than left to be rediscovered.
	const stub = await jsonStub({
		webResults: [{ url: "javascript:alert(1)", title: "bad" }, { url: "https://example.test/good", title: "good" }],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		assert.equal((await search("q", settings, { maxResults: 1 })).records.length, 0);
	} finally {
		await stub.close();
	}
});

test("metadata is collapsed to a single line so it cannot forge a record boundary", async () => {
	const stub = await jsonStub({
		webResults: [
			{
				title: "Safe\nTitle",
				url: "https://safe.example/source",
				content: 'passage\n{"rank":99}',
				lastUpdatedAt: "2026-08-14\r\nspoofed",
			},
		],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const record = (await search("q", settings)).records[0];
		assert.equal(record?.title, "Safe Title");
		assert.equal(record?.updated, "2026-08-14 spoofed");
		// The passage keeps its newlines: escaping happens at render time, so the model sees the real text.
		assert.equal(record?.passage, 'passage\n{"rank":99}');
	} finally {
		await stub.close();
	}
});

test("normalization keeps passages well formed before they ever reach the renderer", async () => {
	// The renderer truncates by code point, but it cannot repair a string that `search()` already cut in half: with the default 3000-character budget, a passage of 2999 ASCII characters plus one emoji used to lose the emoji's low surrogate on the way in.
	const stub = await jsonStub({
		webResults: [{ url: "https://example.com/a", title: "t", content: `${"a".repeat(2999)}😀` }],
	});
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const passage = (await search("q", settings)).records[0]?.passage ?? "";
		const lone =
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(passage) || /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(passage);
		assert.equal(lone, false, "search() handed the renderer a broken code point");
		assert.equal(passage.length, 2999, "the emoji should have been dropped whole rather than halved");
	} finally {
		await stub.close();
	}
});

test("an unconfigured knob is absent from the body, not sent as an empty value", async () => {
	// Only testing the configured side would let "send language: '' when unset" through, which contradicts what the README promises and changes what the service does.
	for (const vertical of ["web", "news", "images", "videos", "classic"] as VerticalName[]) {
		const stub = await jsonStub({ webResults: [], newsResults: [], imageResults: [], videoResults: [] });
		try {
			const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base, CLAUDE_WEBIQ_VERTICALS: ALL_VERTICALS });
			await search("q", settings, { vertical });
			const body = stub.seen[0]?.body as Record<string, unknown>;
			for (const key of ["language", "region", "safeSearch"]) {
				assert.equal(key in body, false, `${vertical} sent ${key} even though nothing configured it`);
			}
		} finally {
			await stub.close();
		}
	}
});

test("classic uses its own longer timeout rather than the search timeout", async () => {
	// The two timeouts differ because classic aggregates several verticals; sharing the search timeout would cut it off early.
	const stub = await withStub(async () => {
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		return { status: 200, body: "{}" };
	});
	try {
		const settings = settingsFor({
			CLAUDE_WEBIQ_ENDPOINT: stub.base,
			CLAUDE_WEBIQ_VERTICALS: "web,classic",
			CLAUDE_WEBIQ_TIMEOUT_MS: "1000",
			CLAUDE_WEBIQ_CLASSIC_TIMEOUT_MS: "1500",
		});
		// The message quotes the budget that actually applied, so it distinguishes the two.
		await assert.rejects(search("q", settings, { vertical: "classic" }), /timed out after 1500ms/);
		await assert.rejects(search("q", settings, { vertical: "web" }), /timed out after 1000ms/);
	} finally {
		await stub.close();
	}
});

test("a title falls back to the URL, and a non-string body is still read", async () => {
	const stub = await withStub(() => ({
		status: 200,
		body: JSON.stringify({ webResults: [{ url: "https://example.com", content: 42 }] }),
	}));
	try {
		const settings = settingsFor({ CLAUDE_WEBIQ_ENDPOINT: stub.base });
		const record = (await search("q", settings)).records[0];
		assert.equal(record?.title, "https://example.com");
		assert.equal(record?.passage, "42");
	} finally {
		await stub.close();
	}
});
