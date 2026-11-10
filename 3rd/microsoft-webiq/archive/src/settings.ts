/**
 * Where the settings come from, and what counts as a usable value.
 *
 * There are two sources, in order: an optional `config.json` next to the plugin, then environment variables that override it.
 * The file exists because setting environment variables for a server Claude Code launches is awkward - you either export them from a shell profile or edit the plugin's own `.mcp.json` - while a file in the plugin directory is just a file you edit.
 *
 * Settings are read once at startup, not per call. The tool schema is built from `verticals` at registration time and cannot change afterwards, so a "reloads automatically" promise would only be half true, and a half-true promise about configuration is worse than none.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { type VerticalName, VERTICAL_NAMES, VERTICALS } from "./verticals.ts";

export const DEFAULT_BASE_URL = "http://127.0.0.1:8313";
export const SEARCH_PATH = "/v3/search/web";
export const BROWSE_PATH = "/v3/browse";

/** The tool's own result ceiling. The APIs allow far more, but the output budget is what actually limits how much can reach the model. */
export const RESULT_LIMIT = 10;
/** Longest query the tool accepts. The API allows 1000; a shorter cap nudges towards focused queries. */
export const MAX_QUERY_CHARS = 400;
/** How many bytes of tool output the model should ever be handed. */
export const MAX_TOOL_OUTPUT_BYTES = 48 * 1024;

const SEARCH_CONTENT_FORMATS = ["passage", "text", "html", "markdown"];
/** Browse has no `passage` format: passage is a query-relative extraction, and Browse has no query. */
const BROWSE_CONTENT_FORMATS = ["text", "html", "markdown"];

export interface Settings {
	/** Normalized search endpoint. Every other service path is derived from it. */
	endpoint: string;
	verticals: VerticalName[];
	browse: boolean;
	apiKey?: string;
	token?: string;
	maxResults: number;
	maxLength: number;
	contentFormat: string;
	browseContentFormat: string;
	language?: string;
	region?: string;
	safeSearch?: string;
	timeoutMs: number;
	classicTimeoutMs: number;
	browseTimeoutMs: number;
}

export type WarnFn = (message: string) => void;

const warnToStderr: WarnFn = (message) => {
	process.stderr.write(`[webiq] ${message}\n`);
};

/** Every setting, with the file key and the environment variable that reach it. Also the list an unknown key in `config.json` is checked against. */
const FIELDS = [
	["endpoint", "CLAUDE_WEBIQ_ENDPOINT"],
	["verticals", "CLAUDE_WEBIQ_VERTICALS"],
	["browse", "CLAUDE_WEBIQ_BROWSE"],
	["apiKey", "CLAUDE_WEBIQ_API_KEY"],
	["token", "CLAUDE_WEBIQ_TOKEN"],
	["maxResults", "CLAUDE_WEBIQ_MAX_RESULTS"],
	["maxLength", "CLAUDE_WEBIQ_MAX_LENGTH"],
	["contentFormat", "CLAUDE_WEBIQ_CONTENT_FORMAT"],
	["browseContentFormat", "CLAUDE_WEBIQ_BROWSE_CONTENT_FORMAT"],
	["language", "CLAUDE_WEBIQ_LANGUAGE"],
	["region", "CLAUDE_WEBIQ_REGION"],
	["safeSearch", "CLAUDE_WEBIQ_SAFE_SEARCH"],
	["timeoutMs", "CLAUDE_WEBIQ_TIMEOUT_MS"],
	["classicTimeoutMs", "CLAUDE_WEBIQ_CLASSIC_TIMEOUT_MS"],
	["browseTimeoutMs", "CLAUDE_WEBIQ_BROWSE_TIMEOUT_MS"],
] as const;

const FILE_KEYS = new Set(FIELDS.map(([key]) => key as string));

/** A value together with where it came from, so a complaint about it can name the thing the reader has to edit. */
interface Sourced {
	value: unknown;
	origin: string;
}

class Source {
	// Fields are declared and assigned explicitly: Node's type stripping runs without a code generator, so a TypeScript parameter property would be a syntax error at load time rather than sugar.
	private readonly file: Record<string, unknown>;
	private readonly env: NodeJS.ProcessEnv;
	private readonly warn: WarnFn;

	constructor(file: Record<string, unknown>, env: NodeJS.ProcessEnv, warn: WarnFn) {
		this.file = file;
		this.env = env;
		this.warn = warn;
	}

	/** The environment wins over the file, and the winner reports itself so warnings point at the right place. */
	private raw(key: string, envName: string): Sourced | undefined {
		const fromEnv = this.env[envName];
		if (fromEnv !== undefined && fromEnv.trim() !== "") return { value: fromEnv.trim(), origin: envName };
		const fromFile = this.file[key];
		if (fromFile !== undefined) return { value: fromFile, origin: `config.json ${key}` };
		return undefined;
	}

	string(key: string, envName: string): string | undefined {
		const found = this.raw(key, envName);
		if (found === undefined) return undefined;
		if (typeof found.value !== "string") {
			this.warn(`${found.origin} must be a string; ignoring it.`);
			return undefined;
		}
		const trimmed = found.value.trim();
		return trimmed === "" ? undefined : trimmed;
	}

	enum(key: string, envName: string, allowed: string[], fallback: string): string;
	enum(key: string, envName: string, allowed: string[], fallback: undefined): string | undefined;
	enum(key: string, envName: string, allowed: string[], fallback: string | undefined): string | undefined {
		const found = this.raw(key, envName);
		if (found === undefined) return fallback;
		const value = typeof found.value === "string" ? found.value.trim() : String(found.value);
		if (allowed.includes(value)) return value;
		this.warn(`${found.origin}=${value} is not one of ${allowed.join("/")}; using ${fallback ?? "the service default"}.`);
		return fallback;
	}

	integer(key: string, envName: string, fallback: number, min: number, max: number): number {
		const found = this.raw(key, envName);
		if (found === undefined) return fallback;

		let candidate: number;
		if (typeof found.value === "number") {
			candidate = found.value;
		} else if (typeof found.value === "string" && /^[+-]?\d+$/.test(found.value)) {
			candidate = Number(found.value);
		} else {
			// Keep serving rather than refusing to start, but say so: a silently ignored value is the hardest kind of misconfiguration to notice from outside.
			this.warn(`${found.origin}=${String(found.value)} is not a whole number; using ${fallback}.`);
			return fallback;
		}

		if (!Number.isSafeInteger(candidate)) {
			this.warn(`${found.origin}=${candidate} is not a whole number; using ${fallback}.`);
			return fallback;
		}
		const clamped = Math.max(min, Math.min(max, candidate));
		if (clamped !== candidate) this.warn(`${found.origin}=${candidate} is outside ${min}-${max}; using ${clamped}.`);
		return clamped;
	}

	boolean(key: string, envName: string, fallback: boolean): boolean {
		const found = this.raw(key, envName);
		if (found === undefined) return fallback;
		if (typeof found.value === "boolean") return found.value;
		if (typeof found.value === "string") {
			const value = found.value.trim().toLowerCase();
			if (["1", "true", "yes", "on"].includes(value)) return true;
			if (["0", "false", "no", "off"].includes(value)) return false;
		}
		this.warn(`${found.origin}=${String(found.value)} is not a boolean; using ${fallback}.`);
		return fallback;
	}

	/** The vertical list, from a comma-separated variable or a JSON array. */
	verticals(key: string, envName: string): VerticalName[] {
		const found = this.raw(key, envName);
		if (found === undefined) return ["web"];

		let requested: string[];
		if (typeof found.value === "string") requested = found.value.split(",");
		else if (Array.isArray(found.value)) requested = found.value.map((item) => String(item));
		else throw new Error(`${found.origin} must be an array of vertical names, for example ["web", "news"].`);

		// The order the user wrote is preserved, because the first entry is what an unqualified search hits.
		const enabled: VerticalName[] = [];
		for (const item of requested.map((part) => part.trim().toLowerCase())) {
			if (item === "") continue;
			if ((VERTICAL_NAMES as string[]).includes(item)) {
				if (!enabled.includes(item as VerticalName)) enabled.push(item as VerticalName);
			} else {
				this.warn(`${found.origin} lists ${item}, which is not one of ${VERTICAL_NAMES.join("/")}; ignoring it.`);
			}
		}
		if (enabled.length === 0) {
			// Falling back to web here would quietly search an index the user did not ask for.
			throw new Error(
				`${found.origin} names no usable vertical. Valid values are ${VERTICAL_NAMES.join(", ")}; ` +
					`remove the setting entirely to search the web only.`,
			);
		}
		return enabled;
	}
}

/** Accept a full search endpoint URL or a bare server base URL, and refuse anything that is neither. */
export function normalizeEndpoint(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid Web IQ endpoint: ${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`The Web IQ endpoint must use http:// or https://, got ${url.protocol}//`);
	}

	const path = url.pathname.replace(/\/+$/, "");
	if (path === "" || path === "/") {
		url.pathname = SEARCH_PATH;
		return url.toString();
	}
	// Pointing this at a sibling service is a misconfiguration worth refusing at startup: browse would work, every search would fail closed, and the server would still advertise a search tool guaranteed to error on first use.
	const siblings = [BROWSE_PATH, ...Object.values(VERTICALS).map((spec) => spec.path)].filter(
		(candidate) => candidate !== SEARCH_PATH,
	);
	if (siblings.includes(path)) {
		throw new Error(
			`The Web IQ endpoint points at ${path}, which is a sibling service rather than the search endpoint. ` +
				`Point it at the server base URL, or at ${SEARCH_PATH}; the other services are derived from it.`,
		);
	}
	url.pathname = path;
	return url.toString();
}

/**
 * Derive one service endpoint from the configured search endpoint.
 *
 * Fails closed on any non-standard path rather than guessing. A proxy may expose a custom search route that says nothing about where the other services live, and silently POSTing a browse body at the wrong route is worse than refusing.
 * ghc-api reached the same conclusion about its own Web-Search-only endpoint setting, and for the same reason: guessing can spend real quota against the wrong upstream.
 */
export function endpointFor(searchEndpoint: string, servicePath: string): string {
	const url = new URL(searchEndpoint);
	const path = url.pathname.replace(/\/+$/, "");
	if (path === servicePath) return url.toString();
	if (path !== SEARCH_PATH) {
		throw new Error(
			`${servicePath} is unavailable: the configured endpoint resolves to ${url.toString()}, whose path is not ` +
				`${SEARCH_PATH}, so the matching route cannot be derived. Point the endpoint at the server base URL to enable it.`,
		);
	}
	url.pathname = servicePath;
	return url.toString();
}

/** Where `config.json` lives: an explicit path, or the plugin directory one level above this module. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.CLAUDE_WEBIQ_CONFIG?.trim();
	if (explicit) return explicit;
	return join(dirname(dirname(fileURLToPath(import.meta.url))), "config.json");
}

function readConfigFile(path: string, warn: WarnFn): Record<string, unknown> {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		// An absent file is the normal case: everything has a default.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Could not read ${path}: ${(error as Error).message}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		// A config file that exists but cannot be parsed must not be silently ignored; that is how a setting appears to have no effect.
		throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${path} must contain a JSON object.`);
	}

	for (const key of Object.keys(parsed)) {
		if (!FILE_KEYS.has(key)) warn(`${path} has an unknown setting ${key}; it is ignored. Known settings: ${[...FILE_KEYS].join(", ")}.`);
	}
	return parsed as Record<string, unknown>;
}

export interface LoadOptions {
	env?: NodeJS.ProcessEnv;
	warn?: WarnFn;
	/** Skip the config file entirely. Tests use this to describe a configuration in one place. */
	file?: Record<string, unknown>;
}

export function loadSettings(options: LoadOptions = {}): Settings {
	const env = options.env ?? process.env;
	const warn = options.warn ?? warnToStderr;
	const file = options.file ?? readConfigFile(configPath(env), warn);
	const source = new Source(file, env, warn);

	return {
		endpoint: normalizeEndpoint(source.string("endpoint", "CLAUDE_WEBIQ_ENDPOINT") ?? DEFAULT_BASE_URL),
		verticals: source.verticals("verticals", "CLAUDE_WEBIQ_VERTICALS"),
		browse: source.boolean("browse", "CLAUDE_WEBIQ_BROWSE", true),
		apiKey: source.string("apiKey", "CLAUDE_WEBIQ_API_KEY"),
		token: source.string("token", "CLAUDE_WEBIQ_TOKEN"),
		maxResults: source.integer("maxResults", "CLAUDE_WEBIQ_MAX_RESULTS", 5, 1, RESULT_LIMIT),
		maxLength: source.integer("maxLength", "CLAUDE_WEBIQ_MAX_LENGTH", 3_000, 200, 20_000),
		contentFormat: source.enum("contentFormat", "CLAUDE_WEBIQ_CONTENT_FORMAT", SEARCH_CONTENT_FORMATS, "passage"),
		browseContentFormat: source.enum(
			"browseContentFormat",
			"CLAUDE_WEBIQ_BROWSE_CONTENT_FORMAT",
			BROWSE_CONTENT_FORMATS,
			"markdown",
		),
		// language and region are deliberately unchecked: the legal set is a list Microsoft publishes and this plugin does not carry, and rejecting a value it simply does not know about would be worse than forwarding it.
		language: source.string("language", "CLAUDE_WEBIQ_LANGUAGE"),
		region: source.string("region", "CLAUDE_WEBIQ_REGION"),
		safeSearch: source.enum("safeSearch", "CLAUDE_WEBIQ_SAFE_SEARCH", ["off", "strict"], undefined),
		timeoutMs: source.integer("timeoutMs", "CLAUDE_WEBIQ_TIMEOUT_MS", 30_000, 1_000, 300_000),
		// Classic aggregates several verticals in one call and is correspondingly slower.
		classicTimeoutMs: source.integer("classicTimeoutMs", "CLAUDE_WEBIQ_CLASSIC_TIMEOUT_MS", 60_000, 1_000, 600_000),
		// Browse may run an on-demand crawl, so it gets the same budget ghc-api gives it.
		browseTimeoutMs: source.integer("browseTimeoutMs", "CLAUDE_WEBIQ_BROWSE_TIMEOUT_MS", 120_000, 1_000, 600_000),
	};
}
