import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { endpointFor, loadSettings, normalizeEndpoint, SEARCH_PATH, BROWSE_PATH } from "../src/settings.ts";
import { settingsFor } from "./helpers.ts";

/** Write a config.json into a scratch directory and return the path. */
function configFile(contents: string): string {
	const path = join(mkdtempSync(join(tmpdir(), "webiq-config-")), "config.json");
	writeFileSync(path, contents, "utf8");
	return path;
}

test("the defaults point at a local ghc-api with no credentials", () => {
	const settings = settingsFor();
	assert.equal(settings.endpoint, `http://127.0.0.1:8313${SEARCH_PATH}`);
	assert.equal(settings.apiKey, undefined);
	assert.equal(settings.token, undefined);
	assert.equal(settings.timeoutMs, 30_000);
	assert.equal(settings.classicTimeoutMs, 60_000);
	assert.equal(settings.browseTimeoutMs, 120_000);
	assert.equal(settings.maxResults, 5);
	assert.equal(settings.maxLength, 3_000);
	assert.equal(settings.contentFormat, "passage");
	assert.equal(settings.browseContentFormat, "markdown");
	assert.deepEqual(settings.verticals, ["web"]);
	assert.equal(settings.browse, true);
});

test("a bare base URL becomes the search endpoint, and a nonsense one is refused", () => {
	assert.equal(normalizeEndpoint("http://127.0.0.1:8313"), `http://127.0.0.1:8313${SEARCH_PATH}`);
	assert.equal(normalizeEndpoint("https://api.microsoft.ai/"), `https://api.microsoft.ai${SEARCH_PATH}`);
	assert.equal(normalizeEndpoint(`https://host${SEARCH_PATH}`), `https://host${SEARCH_PATH}`);
	assert.throws(() => normalizeEndpoint("not a url"), /Invalid Web IQ endpoint/);
	assert.throws(() => normalizeEndpoint("ftp://host/path"), /http:\/\/ or https:\/\//);
});

test("pointing the endpoint at a sibling service is refused at startup", () => {
	// Browse would work and every search would fail closed, leaving a server that advertises a search tool guaranteed to error on first use.
	assert.throws(() => normalizeEndpoint(`http://127.0.0.1:8313${BROWSE_PATH}`), /sibling service/);
	assert.throws(() => normalizeEndpoint("http://127.0.0.1:8313/v3/search/news"), /sibling service/);
});

test("every service endpoint is derived from the search endpoint, and a custom path fails closed", () => {
	const base = `http://127.0.0.1:8313${SEARCH_PATH}`;
	assert.equal(endpointFor(base, BROWSE_PATH), `http://127.0.0.1:8313${BROWSE_PATH}`);
	assert.equal(endpointFor(base, "/v3/search/news"), "http://127.0.0.1:8313/v3/search/news");
	// A proxy may expose a custom search route that says nothing about where the other services live.
	assert.throws(() => endpointFor("http://127.0.0.1:8313/proxy/search", BROWSE_PATH), /is unavailable/);
});

test("environment variables are read and clamped, and nonsense is reported", () => {
	const warnings: string[] = [];
	const settings = settingsFor(
		{
			CLAUDE_WEBIQ_ENDPOINT: "https://api.microsoft.ai",
			CLAUDE_WEBIQ_API_KEY: " secret ",
			CLAUDE_WEBIQ_TOKEN: "user-token",
			CLAUDE_WEBIQ_MAX_RESULTS: "99",
			CLAUDE_WEBIQ_TIMEOUT_MS: "1",
			CLAUDE_WEBIQ_MAX_LENGTH: "10",
			CLAUDE_WEBIQ_CONTENT_FORMAT: "html",
		},
		warnings,
	);
	assert.equal(settings.endpoint, `https://api.microsoft.ai${SEARCH_PATH}`);
	assert.equal(settings.apiKey, "secret");
	assert.equal(settings.token, "user-token");
	assert.equal(settings.maxResults, 10);
	assert.equal(settings.timeoutMs, 1_000);
	assert.equal(settings.maxLength, 200);
	assert.equal(settings.contentFormat, "html");
	// A silently clamped value is the hardest kind of misconfiguration to notice from outside, and the warning names the thing the reader has to edit.
	assert.match(warnings.join("\n"), /CLAUDE_WEBIQ_MAX_RESULTS=99 is outside 1-10/);
});

test("a malformed integer falls back to the default and says so", () => {
	const warnings: string[] = [];
	const settings = settingsFor(
		{ CLAUDE_WEBIQ_MAX_RESULTS: "5junk", CLAUDE_WEBIQ_TIMEOUT_MS: "1.5", CLAUDE_WEBIQ_MAX_LENGTH: "Infinity" },
		warnings,
	);
	assert.equal(settings.maxResults, 5);
	assert.equal(settings.timeoutMs, 30_000);
	assert.equal(settings.maxLength, 3_000);
	assert.equal(warnings.length, 3, warnings.join("\n"));
});

test("an invalid enum is reported and replaced with the default", () => {
	const warnings: string[] = [];
	const settings = settingsFor(
		{
			CLAUDE_WEBIQ_SAFE_SEARCH: "sometimes",
			CLAUDE_WEBIQ_CONTENT_FORMAT: "bogus",
			// `passage` is a real Web IQ format, but Browse does not accept it: passage is a query-relative extraction and Browse has no query.
			CLAUDE_WEBIQ_BROWSE_CONTENT_FORMAT: "passage",
		},
		warnings,
	);
	assert.equal(settings.safeSearch, undefined);
	assert.equal(settings.contentFormat, "passage");
	assert.equal(settings.browseContentFormat, "markdown");
	assert.match(warnings.join("\n"), /SAFE_SEARCH=sometimes/);
	assert.match(warnings.join("\n"), /CONTENT_FORMAT=bogus/);
	assert.match(warnings.join("\n"), /BROWSE_CONTENT_FORMAT=passage/);
});

test("the configured vertical order is preserved, because the first entry is the default", () => {
	// Sorting the list into a hardcoded priority would silently change which index an unqualified search hits.
	assert.deepEqual(settingsFor({ CLAUDE_WEBIQ_VERTICALS: "news,web" }).verticals, ["news", "web"]);
	assert.deepEqual(settingsFor({ CLAUDE_WEBIQ_VERTICALS: "images,news" }).verticals, ["images", "news"]);
	assert.deepEqual(settingsFor({ CLAUDE_WEBIQ_VERTICALS: "WEB, News, web" }).verticals, ["web", "news"]);
});

test("unknown vertical names are reported, and a setting naming none at all fails fast", () => {
	const warnings: string[] = [];
	assert.deepEqual(settingsFor({ CLAUDE_WEBIQ_VERTICALS: "web, news, telepathy" }, warnings).verticals, ["web", "news"]);
	assert.match(warnings.join("\n"), /telepathy/);

	// Falling back to web here would quietly search an index the user did not ask for.
	assert.throws(() => settingsFor({ CLAUDE_WEBIQ_VERTICALS: "nwes" }), /names no usable vertical/);
	assert.throws(() => settingsFor({ CLAUDE_WEBIQ_VERTICALS: ",,," }), /names no usable vertical/);
	// An unset or empty variable is not a configuration error, it is the default.
	assert.deepEqual(settingsFor({ CLAUDE_WEBIQ_VERTICALS: "   " }).verticals, ["web"]);
});

test("browse can be switched off through configuration", () => {
	assert.equal(settingsFor({ CLAUDE_WEBIQ_BROWSE: "false" }).browse, false);
	assert.equal(settingsFor({ CLAUDE_WEBIQ_BROWSE: "0" }).browse, false);
	assert.equal(settingsFor({ CLAUDE_WEBIQ_BROWSE: "yes" }).browse, true);
	const warnings: string[] = [];
	assert.equal(settingsFor({ CLAUDE_WEBIQ_BROWSE: "maybe" }, warnings).browse, true);
	assert.match(warnings.join("\n"), /is not a boolean/);
});

test("config.json supplies settings, and environment variables win over it", () => {
	const path = configFile(JSON.stringify({ verticals: ["web", "news"], maxResults: 7, language: "zh", browse: false }));
	const fromFile = loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: path }, warn: () => {} });
	assert.deepEqual(fromFile.verticals, ["web", "news"]);
	assert.equal(fromFile.maxResults, 7);
	assert.equal(fromFile.language, "zh");
	assert.equal(fromFile.browse, false);

	const overridden = loadSettings({
		env: { CLAUDE_WEBIQ_CONFIG: path, CLAUDE_WEBIQ_MAX_RESULTS: "2", CLAUDE_WEBIQ_VERTICALS: "images" },
		warn: () => {},
	});
	assert.equal(overridden.maxResults, 2);
	assert.deepEqual(overridden.verticals, ["images"]);
	// A setting the environment does not mention still comes from the file.
	assert.equal(overridden.language, "zh");
});

test("a config file that cannot be used is reported instead of ignored", () => {
	// A setting that appears to have no effect is the worst outcome, so a broken file stops startup rather than being skipped.
	const broken = configFile("{ not json");
	assert.throws(() => loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: broken }, warn: () => {} }), /is not valid JSON/);

	const array = configFile("[]");
	assert.throws(() => loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: array }, warn: () => {} }), /must contain a JSON object/);

	// An absent file is the normal case, because every setting has a default.
	const missing = join(mkdtempSync(join(tmpdir(), "webiq-none-")), "config.json");
	assert.deepEqual(loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: missing }, warn: () => {} }).verticals, ["web"]);
});

test("an unknown key in config.json is reported, because a typo there is silent otherwise", () => {
	const warnings: string[] = [];
	const path = configFile(JSON.stringify({ verticals: ["web"], maxresults: 3 }));
	loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: path }, warn: (message) => warnings.push(message) });
	assert.match(warnings.join("\n"), /unknown setting maxresults/);
});

test("a config value of the wrong type is reported and the default is used", () => {
	const warnings: string[] = [];
	// A string that plainly means a boolean is accepted; a value with no reading at all is not.
	const path = configFile(JSON.stringify({ maxResults: "seven", browse: "maybe", token: 42 }));
	const settings = loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: path }, warn: (message) => warnings.push(message) });
	assert.equal(settings.maxResults, 5);
	assert.equal(settings.browse, true);
	assert.equal(settings.token, undefined);
	// The warning names where the value came from, so the reader knows whether to edit the file or the environment.
	assert.match(warnings.join("\n"), /config\.json maxResults=seven is not a whole number/);
	assert.match(warnings.join("\n"), /config\.json browse=maybe is not a boolean/);
	assert.match(warnings.join("\n"), /config\.json token must be a string/);
	// A comma-separated string is a fine way to write the list in JSON too; a value with no reading at all is not.
	assert.deepEqual(
		loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: configFile(JSON.stringify({ verticals: "web,news" })) }, warn: () => {} })
			.verticals,
		["web", "news"],
	);
	assert.throws(
		() => loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: configFile(JSON.stringify({ verticals: 7 })) }, warn: () => {} }),
		/must be an array of vertical names/,
	);
});

test("a boolean written as a plain word in config.json is accepted", () => {
	const path = configFile(JSON.stringify({ browse: "off" }));
	assert.equal(loadSettings({ env: { CLAUDE_WEBIQ_CONFIG: path }, warn: () => {} }).browse, false);
});

test("a warning names the environment variable when the value came from there", () => {
	const warnings: string[] = [];
	const path = configFile(JSON.stringify({ maxResults: 3 }));
	loadSettings({
		env: { CLAUDE_WEBIQ_CONFIG: path, CLAUDE_WEBIQ_MAX_RESULTS: "99" },
		warn: (message) => warnings.push(message),
	});
	assert.match(warnings.join("\n"), /CLAUDE_WEBIQ_MAX_RESULTS=99 is outside/);
	assert.equal(/config\.json maxResults/.test(warnings.join("\n")), false);
});
