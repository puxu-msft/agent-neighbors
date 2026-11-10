/**
 * Byte and character primitives for building output that must fit a hard size cap.
 *
 * These are the innermost loops of this plugin: the renderer measures and trims every record it emits, and a passage can be twenty thousand characters long.
 * That is why nothing here allocates per character - `Buffer.byteLength` measures without encoding, and a code point's UTF-8 size is arithmetic rather than a round trip through a TextEncoder.
 */

/** UTF-8 size of a string, without encoding it. */
export function utf8Length(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

/** UTF-8 size of a single code point. */
function codePointBytes(codePoint: number): number {
	if (codePoint < 0x80) return 1;
	if (codePoint < 0x800) return 2;
	if (codePoint < 0x10000) return 3;
	return 4;
}

/**
 * Cut a string to a UTF-8 byte budget, never splitting a code point.
 *
 * The scan walks code points and slices once at the end; building the result character by character would allocate a new string per character and turn trimming a long passage into quadratic work.
 */
export function truncateToBytes(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (utf8Length(value) <= maxBytes) return value;

	let used = 0;
	let index = 0;
	while (index < value.length) {
		const codePoint = value.codePointAt(index);
		if (codePoint === undefined) break;
		const size = codePointBytes(codePoint);
		if (used + size > maxBytes) break;
		used += size;
		index += codePoint > 0xffff ? 2 : 1;
	}
	return value.slice(0, index);
}

/**
 * Cut a string to a length budget, never leaving half of a surrogate pair behind.
 *
 * A plain `slice` can end on a high surrogate whose low half was cut away. The result is a broken code point that survives all the way into the model's view of the text, because `JSON.stringify` happily encodes a lone surrogate as `\udXXX`.
 */
export function truncateToChars(value: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (value.length <= maxChars) return value;
	const cut = value.slice(0, maxChars);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** C0 and C1 control characters. */
const CONTROL_CHARS = /\p{Cc}+/gu;

/** Read a value as text, cut to a character budget. Non-strings become their `String()` form; null and undefined become "". */
export function asText(value: unknown, maxChars: number): string {
	if (typeof value === "string") return truncateToChars(value, maxChars);
	if (value === null || value === undefined) return "";
	return truncateToChars(String(value), maxChars);
}

/** Read a value as a single line of text: control characters and runs of whitespace collapse to one space. */
export function asLine(value: unknown, maxChars: number): string {
	const collapsed = asText(value, maxChars).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
	return truncateToChars(collapsed, maxChars);
}

/**
 * Like `asLine`, but only for fields whose contract says they hold a scalar.
 *
 * Objects and arrays return "" instead of `String(value)`, which would render a structured field as the useless literal "[object Object]" and stop the caller from falling through to a sibling field that does carry something readable.
 */
export function asScalarLine(value: unknown, maxChars: number): string {
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return asLine(value, maxChars);
	}
	return "";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
