/**
 * Source URL policy.
 *
 * A ranked web result exists to be cited, so a URL is either passed through exactly as the provider sent it or the whole result is dropped.
 * Nothing is trimmed or normalized first: `String.prototype.trim` removes Unicode whitespace such as U+00A0, which `new URL()` would have percent-encoded rather than ignored, so trimming can hand back a different URL - and it can also pull an over-long URL under the length cap instead of rejecting it.
 * A truncated or canonicalized URL still parses while pointing somewhere else, and a wrong citation is worse than a missing one.
 */

/** Longer than this and the result is dropped rather than shortened. */
export const MAX_URL_CHARS = 2_048;

/**
 * Control characters and the ASCII space, which is the set the WHATWG URL parser itself would strip or choke on.
 * Deliberately not `\s`: that also matches U+00A0, U+2000-U+200A and U+3000, all of which `new URL()` accepts and percent-encodes, so rejecting them would drop legitimate results over a character the parser is happy with.
 */
const REJECTED_CHARS = /[\p{Cc} ]/u;

/** Return the URL exactly as given, or "" to drop the result that carried it. */
export function sourceUrl(value: unknown): string {
	if (typeof value !== "string" || value === "" || value.length > MAX_URL_CHARS) return "";
	if (!/^https?:\/\//i.test(value) || REJECTED_CHARS.test(value)) return "";
	try {
		const url = new URL(value);
		if (!url.hostname || url.username || url.password) return "";
		return value;
	} catch {
		return "";
	}
}
