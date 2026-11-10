/** Reading one page through Web IQ Browse, and turning the answer into tool output. */
import { type Document, type OutputRecord, render, safeJson, traceIdOf, UNTRUSTED_NOTE } from "./render.ts";
import { BROWSE_PATH, endpointFor, MAX_TOOL_OUTPUT_BYTES, type Settings } from "./settings.ts";
import { MAX_URL_CHARS, sourceUrl } from "./source-url.ts";
import { asLine, asText, isRecord } from "./text.ts";
import { describeUpstreamError, formatUpstreamError, parseRetryAfterSeconds } from "./upstream-error.ts";
import { Attempt, type RequestOptions } from "./transport.ts";

/** Floor for the wait between browse retries, whatever the upstream advertises. */
export const MIN_RETRY_DELAY_MS = 1_000;

export interface BrowseResponse {
	url: string;
	/** Present on a 200. Absent while the upstream is still crawling. */
	document?: OutputRecord;
	/** Present on a 202: the crawl is still running and the caller should retry later. */
	retryAfterSeconds?: number;
	traceId?: string;
	elapsedMs: number;
}

export interface BrowseOptions extends RequestOptions {
	liveCrawl?: boolean;
}

/** Web IQ's own status codes for browse, said in terms the caller can act on. */
function browseFailure(call: { response: Response; rawBody: string; parsed: unknown }, liveCrawl: boolean): Error {
	const status = call.response.status;
	const base = formatUpstreamError(describeUpstreamError(call.parsed, call.rawBody, status), status, "Web IQ browse");
	if (status === 404 && !liveCrawl) {
		return new Error(`${base} The document is not in the Web IQ index; retry with live_crawl=true to fetch it on demand.`);
	}
	if (status === 403) {
		return new Error(`${base} Web IQ refused this URL (policy block or filtered content); another source is needed.`);
	}
	if (status === 430) {
		return new Error(`${base} Too many on-demand crawls are already running; wait before requesting another live crawl.`);
	}
	return new Error(base);
}

export async function browse(targetUrl: string, settings: Settings, options: BrowseOptions = {}): Promise<BrowseResponse> {
	const url = targetUrl.trim();
	if (!sourceUrl(url)) {
		throw new Error(`Web IQ browse requires an http(s) URL of at most ${MAX_URL_CHARS} characters.`);
	}

	const endpoint = endpointFor(settings.endpoint, BROWSE_PATH);
	const liveCrawl = options.liveCrawl === true;
	const body = JSON.stringify({
		url,
		maxLength: settings.maxLength,
		contentFormat: settings.browseContentFormat,
		liveCrawl: liveCrawl ? "fallback" : "none",
		...(settings.language ? { language: settings.language } : {}),
		...(settings.region ? { region: settings.region } : {}),
	});

	const attempt = new Attempt("Web IQ browse", settings.browseTimeoutMs, settings, options);
	const started = Date.now();
	const deadline = started + settings.browseTimeoutMs;

	// A 202 means an on-demand crawl is still running.
	// Wait out the advertised delay while the budget allows, then hand the caller an actionable message rather than polling without bound.
	for (;;) {
		const call = await attempt.post(endpoint, body);

		if (call.response.status === 202) {
			const payload = isRecord(call.parsed) ? call.parsed : {};
			const retryAfterSeconds =
				parseRetryAfterSeconds(payload.retryAfter) ??
				parseRetryAfterSeconds(call.response.headers.get("retry-after")) ??
				5;
			// The caller is told what the upstream actually said, but the polling itself never goes faster than the floor: an upstream answering "0s" would otherwise turn one browse into hundreds of requests.
			const waitMs = Math.max(MIN_RETRY_DELAY_MS, retryAfterSeconds * 1000);
			if (Date.now() + waitMs >= deadline) {
				return { url, retryAfterSeconds, traceId: traceIdOf(payload), elapsedMs: Date.now() - started };
			}
			await attempt.sleep(waitMs);
			const interrupted = attempt.interruption(endpoint);
			if (interrupted) throw interrupted;
			continue;
		}

		if (!call.response.ok) throw browseFailure(call, liveCrawl);
		if (!isRecord(call.parsed)) throw new Error("Web IQ browse returned an unexpected payload.");

		const payload = call.parsed;
		const updated = asLine(payload.lastUpdatedAt, 100);
		const crawled = asLine(payload.crawledAt, 100);
		return {
			url,
			document: {
				title: asLine(payload.title, 300) || url,
				url: sourceUrl(payload.url) || url,
				passage: asText(payload.content, settings.maxLength),
				...(payload.isAdult === true ? { details: { adult: "true" } } : {}),
				...(updated ? { updated } : {}),
				...(crawled ? { crawled } : {}),
			},
			traceId: traceIdOf(payload),
			elapsedMs: Date.now() - started,
		};
	}
}

export function renderBrowse(response: BrowseResponse, maxBytes: number = MAX_TOOL_OUTPUT_BYTES): string {
	if (!response.document) {
		const seconds = response.retryAfterSeconds ?? 60;
		const message =
			`Web IQ is still crawling ${safeJson(response.url)} and has not returned the document yet. ` +
			`Retry in about ${seconds}s, or use another source.`;
		return render({ lead: "", promise: "", records: [], empty: message }, maxBytes, MAX_TOOL_OUTPUT_BYTES);
	}

	const document: Document = {
		lead: `Browsed page: ${safeJson(response.document.url ?? response.url)}\n${UNTRUSTED_NOTE}`,
		promise: "\nThe line below is one JSON document record.",
		records: [response.document],
		empty: `No content returned for ${safeJson(response.url)}.`,
	};
	return render(document, maxBytes, MAX_TOOL_OUTPUT_BYTES);
}
