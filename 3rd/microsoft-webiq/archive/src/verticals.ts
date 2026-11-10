/**
 * What each Web IQ v3 search vertical accepts and returns.
 *
 * Each vertical owns both halves of its contract here - the request it sends and the shape it reads back.
 * Keeping them apart is how a table and a mapper drift: someone adds a field to one and not the other, and the mismatch only shows up as an empty passage in production.
 *
 * The request side matters more than it looks. ghc-api forwards request bytes untouched and Microsoft validates them, so a field a vertical does not document is not harmless: `maxResults` is meaningless to Classic, and `contentFormat` and `maxLength` are not part of the Images or Videos contract at all.
 * Every field list below comes from https://webiq.microsoft.ai/documentation/api-reference/ and is documentation, not something observed against the live service.
 */
import type { OutputRecord } from "./render.ts";
import { sourceUrl } from "./source-url.ts";
import { asLine, asScalarLine, asText, isRecord } from "./text.ts";

export type VerticalName = "web" | "news" | "images" | "videos" | "classic";

export const VERTICAL_NAMES: VerticalName[] = ["web", "news", "images", "videos", "classic"];

/** The settings a vertical needs to build its request body. */
export interface SearchTuning {
	maxLength: number;
	contentFormat: string;
	language?: string;
	region?: string;
	safeSearch?: string;
}

export interface VerticalSpec {
	name: VerticalName;
	path: string;
	/** Top-level array of primary results; Classic returns one array per answer type instead. */
	resultsKey?: string;
	/** A record with no usable http(s) URL is dropped, because a ranked web result exists to be cited. */
	requireUrl: boolean;
	/** Used in the tool description, so the model knows what this index is for. */
	summary: string;
	buildBody(query: string, maxResults: number, tuning: SearchTuning): Record<string, unknown>;
	normalize(item: Record<string, unknown>, tuning: SearchTuning): OutputRecord | undefined;
}

function shared(tuning: SearchTuning): Record<string, unknown> {
	return {
		...(tuning.language ? { language: tuning.language } : {}),
		...(tuning.region ? { region: tuning.region } : {}),
	};
}

function optional(key: string, value: string): Record<string, string> {
	return value ? { [key]: value } : {};
}

/** The fields every vertical publishes, plus the adult flag every result type carries. */
function common(item: Record<string, unknown>, url: string, details: Record<string, string> = {}): Omit<OutputRecord, "passage"> {
	// Only surfaced when true. It is the one signal that tells a caller running with safeSearch off which rows carry the label.
	if (item.isAdult === true) details.adult = "true";
	const updated = asLine(item.lastUpdatedAt, 100);
	const crawled = asLine(item.crawledAt, 100);
	const lang = asLine(item.language, 20);
	return {
		title: asLine(item.title ?? item.name, 300) || url || "(untitled)",
		...(url ? { url } : {}),
		...(Object.keys(details).length > 0 ? { details } : {}),
		...(updated ? { updated } : {}),
		...(crawled ? { crawled } : {}),
		...(lang ? { lang } : {}),
	};
}

/**
 * Pull out the one video moment Web IQ itself points at.
 *
 * The full `moments` array carries a title, description and time range each, which is more than a flat record can hold; the moment the service marks as best is the part that actually helps, because it links straight to the relevant span instead of the top of the video.
 */
function bestMoment(item: Record<string, unknown>): Record<string, string> {
	const moments = item.moments;
	if (!Array.isArray(moments) || moments.length === 0) return {};
	const index = typeof item.bestMomentIndex === "number" ? item.bestMomentIndex : 0;
	const moment = moments[index] ?? moments[0];
	if (!isRecord(moment)) return {};
	const title = asLine(moment.title ?? moment.description, 120);
	const start = asLine(moment.startTime, 20);
	const label = title && start ? `${title} @ ${start}` : title || start;
	return { ...optional("best_moment", label), ...optional("best_moment_url", sourceUrl(moment.momentUrl)) };
}

const web: VerticalSpec = {
	name: "web",
	path: "/v3/search/web",
	resultsKey: "webResults",
	requireUrl: true,
	summary: "ranked web pages with extracted passages",
	buildBody: (query, maxResults, tuning) => ({
		query,
		// Documented ceiling is 50; the tool's own limit is far below it.
		maxResults: Math.min(maxResults, 50),
		contentFormat: tuning.contentFormat,
		maxLength: tuning.maxLength,
		...shared(tuning),
		...(tuning.safeSearch ? { safeSearch: tuning.safeSearch } : {}),
	}),
	normalize(item, tuning) {
		const url = sourceUrl(item.url);
		if (!url) return undefined;
		return { ...common(item, url), passage: asText(item.content, tuning.maxLength) };
	},
};

const news: VerticalSpec = {
	name: "news",
	path: "/v3/search/news",
	resultsKey: "newsResults",
	requireUrl: true,
	summary: "news articles with their publisher",
	// Documented parameters are query, maxResults, language, region, location, contentFormat and maxLength; safeSearch is not among them.
	buildBody: (query, maxResults, tuning) => ({
		query,
		maxResults: Math.min(maxResults, 20),
		contentFormat: tuning.contentFormat,
		maxLength: tuning.maxLength,
		...shared(tuning),
	}),
	normalize(item, tuning) {
		const url = sourceUrl(item.url);
		if (!url) return undefined;
		const details = optional("source", asLine(item.source, 120));
		return { ...common(item, url, details), passage: asText(item.content, tuning.maxLength) };
	},
};

const images: VerticalSpec = {
	name: "images",
	path: "/v3/search/images",
	resultsKey: "imageResults",
	requireUrl: true,
	summary: "image URLs with captions and dimensions (the images themselves are not fetched)",
	// Images has no contentFormat and no maxLength: there is no document body to format.
	buildBody: (query, maxResults, tuning) => ({
		query,
		maxResults: Math.min(maxResults, 30),
		...shared(tuning),
		...(tuning.safeSearch ? { safeSearch: tuning.safeSearch } : {}),
	}),
	normalize(item, tuning) {
		const url = sourceUrl(item.url);
		if (!url) return undefined;
		const width = asScalarLine(item.width, 10);
		const height = asScalarLine(item.height, 10);
		const details = {
			...optional("host_page", sourceUrl(item.hostPageUrl)),
			...(width && height ? { size: `${width}x${height}` } : {}),
		};
		return { ...common(item, url, details), passage: asText(item.caption, tuning.maxLength) };
	},
};

const videos: VerticalSpec = {
	name: "videos",
	path: "/v3/search/videos",
	resultsKey: "videoResults",
	requireUrl: true,
	summary: "videos with an AI summary, publisher and length",
	buildBody: (query, maxResults, tuning) => ({
		query,
		maxResults: Math.min(maxResults, 30),
		...shared(tuning),
		...(tuning.safeSearch ? { safeSearch: tuning.safeSearch } : {}),
	}),
	normalize(item, tuning) {
		const url = sourceUrl(item.url);
		if (!url) return undefined;
		const details = {
			...optional("published_by", asLine(item.publishedBy, 120)),
			...optional("length", asLine(item.length, 20)),
			...optional("views", asScalarLine(item.viewCount, 20)),
			...bestMoment(item),
		};
		return { ...common(item, url, details), passage: asText(item.summary ?? item.description, tuning.maxLength) };
	},
};

const classic: VerticalSpec = {
	name: "classic",
	path: "/v3/search/classic",
	// Classic returns one array per answer type rather than a single results array.
	resultsKey: undefined,
	// Some answer types (time zone, prayer time) are answers rather than citable pages, so a missing URL is not a reason to drop them.
	requireUrl: false,
	summary: "several answer types at once (web, news, images, videos and whatever else the account enables)",
	// Classic's own count parameter is `maxAnswerTypes`, not `maxResults`; leaving it unset asks for everything the account is entitled to.
	buildBody: (query, _maxResults, tuning) => ({ query, maxLength: tuning.maxLength, ...shared(tuning) }),
	normalize(item, tuning) {
		// Answer types other than the four documented ones have no published field list, so only the fields every shape shares are read.
		const url = sourceUrl(item.url);
		return {
			...common(item, url),
			passage: asText(item.content ?? item.description ?? item.summary, tuning.maxLength),
		};
	},
};

export const VERTICALS: Record<VerticalName, VerticalSpec> = { web, news, images, videos, classic };

/**
 * Answer-type arrays Classic may return, mapped to the vertical that knows how to read them.
 *
 * Only four of the nine documented types have a published field list; the rest fall back to Classic's own generic reader, which is why those rows can be thinner than the same content fetched from its own vertical.
 */
export const CLASSIC_KNOWN_KINDS: Record<string, VerticalName> = {
	webResults: "web",
	newsResults: "news",
	imageResults: "images",
	videoResults: "videos",
};
