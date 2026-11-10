/** Searching one Web IQ vertical, and turning the answer into tool output. */
import { type Document, type OutputRecord, render, safeJson, traceIdOf, UNTRUSTED_NOTE } from "./render.ts";
import { endpointFor, MAX_TOOL_OUTPUT_BYTES, RESULT_LIMIT, type Settings } from "./settings.ts";
import { Attempt, type RequestOptions } from "./transport.ts";
import { isRecord } from "./text.ts";
import { CLASSIC_KNOWN_KINDS, type VerticalName, VERTICAL_NAMES, VERTICALS } from "./verticals.ts";

export interface SearchResponse {
	query: string;
	vertical: VerticalName;
	records: OutputRecord[];
	traceId?: string;
	elapsedMs: number;
}

export interface SearchOptions extends RequestOptions {
	vertical?: VerticalName;
	maxResults?: number;
}

/**
 * Flatten Classic's per-answer-type arrays into one list, tagging each row with where it came from.
 *
 * Rows are taken one per answer type in rotation rather than array by array.
 * Walking the arrays in order lets a single long one consume the whole budget - ten web results with a limit of three hide the news and time-zone answers entirely, which defeats the only reason to call Classic.
 * The rotation order is fixed here rather than taken from the JSON, because key order is not part of the contract: two responses carrying identical content in a different field order would otherwise show the caller different answers.
 */
function flattenClassic(payload: Record<string, unknown>, settings: Settings, limit: number): OutputRecord[] {
	const buckets: { kind: string; items: unknown[]; vertical: VerticalName }[] = [];
	for (const [key, value] of Object.entries(payload)) {
		if (!key.endsWith("Results") || !Array.isArray(value) || value.length === 0) continue;
		buckets.push({
			kind: key.slice(0, -"Results".length),
			items: value,
			vertical: CLASSIC_KNOWN_KINDS[key] ?? "classic",
		});
	}
	// Documented answer types first, in the order this plugin lists its verticals; anything undocumented follows in a stable alphabetical order.
	// The priority is looked up by the vertical the array maps to, not by the kind label: `imageResults` yields the kind `image` while the vertical is `images`, so comparing the label against the vertical names quietly sorted images and videos in with the undocumented types.
	const priority = (bucket: { kind: string; vertical: VerticalName }) => {
		if (bucket.vertical === "classic") return VERTICAL_NAMES.length;
		return VERTICAL_NAMES.indexOf(bucket.vertical);
	};
	buckets.sort((a, b) => priority(a) - priority(b) || a.kind.localeCompare(b.kind));

	const records: OutputRecord[] = [];
	const deepest = buckets.reduce((most, bucket) => Math.max(most, bucket.items.length), 0);
	for (let depth = 0; depth < deepest && records.length < limit; depth += 1) {
		for (const bucket of buckets) {
			if (records.length >= limit) break;
			const item = bucket.items[depth];
			if (!isRecord(item)) continue;
			const record = VERTICALS[bucket.vertical].normalize(item, settings);
			if (record) records.push({ ...record, kind: bucket.kind });
		}
	}
	return records;
}

export async function search(query: string, settings: Settings, options: SearchOptions = {}): Promise<SearchResponse> {
	const trimmed = query.trim();
	if (!trimmed) throw new Error("Web IQ search requires a non-empty query.");

	const vertical = options.vertical ?? settings.verticals[0] ?? "web";
	if (!settings.verticals.includes(vertical)) {
		throw new Error(
			`The ${vertical} vertical is not enabled on this server. Enabled: ${settings.verticals.join(", ")}. ` +
				`Change the verticals setting to add it.`,
		);
	}

	const spec = VERTICALS[vertical];
	const endpoint = endpointFor(settings.endpoint, spec.path);
	const requested = options.maxResults ?? settings.maxResults;
	const maxResults = Number.isFinite(requested)
		? Math.max(1, Math.min(RESULT_LIMIT, Math.trunc(requested)))
		: settings.maxResults;

	const what = vertical === "web" ? "Web IQ search" : `Web IQ ${vertical} search`;
	const timeoutMs = vertical === "classic" ? settings.classicTimeoutMs : settings.timeoutMs;
	const attempt = new Attempt(what, timeoutMs, settings, options);
	const started = Date.now();

	const call = await attempt.post(endpoint, JSON.stringify(spec.buildBody(trimmed, maxResults, settings)));
	if (!call.response.ok) throw attempt.failure(call);
	if (!isRecord(call.parsed)) throw new Error(`${what} returned an unexpected payload.`);

	let records: OutputRecord[];
	if (spec.resultsKey === undefined) {
		records = flattenClassic(call.parsed, settings, maxResults);
	} else {
		const raw = call.parsed[spec.resultsKey];
		if (!Array.isArray(raw)) throw new Error(`${what} returned an unexpected payload: no ${spec.resultsKey} array.`);
		records = [];
		// The slice happens before validation on purpose: maxResults limits the ranked candidates considered, not the number that survive.
		for (const item of raw.slice(0, maxResults)) {
			if (!isRecord(item)) continue;
			const record = spec.normalize(item, settings);
			if (record) records.push(record);
		}
	}

	return { query: trimmed, vertical, records, traceId: traceIdOf(call.parsed), elapsedMs: Date.now() - started };
}

export function renderSearch(response: SearchResponse, maxBytes: number = MAX_TOOL_OUTPUT_BYTES): string {
	const document: Document = {
		lead: `Web IQ ${response.vertical} search: ${safeJson(response.query)}\n${UNTRUSTED_NOTE}`,
		promise:
			response.vertical === "classic"
				? "\nEach subsequent line is one JSON record. The kind field names the answer type; rank is presentation order, not a ranking across types."
				: "\nEach subsequent line is one JSON result record.",
		records: response.records,
		empty: `No ${response.vertical} results for ${safeJson(response.query)}.`,
	};
	return render(document, maxBytes, MAX_TOOL_OUTPUT_BYTES);
}
