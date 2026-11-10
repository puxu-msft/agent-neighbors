/**
 * Fixtures for the child-process renderer checks.
 *
 * These live in a real module rather than inside the template string that builds the child script, because TypeScript cannot see into that string.
 * That blind spot has already produced two false greens: once a fixture was missing the required `vertical`, and once the passage field was misspelled, and in both cases the sweep that claimed to cover the budget loop was measuring something else entirely while staying green.
 */
import type { OutputRecord } from "../src/render.ts";
import type { SearchResponse } from "../src/search.ts";
import type { VerticalName } from "../src/verticals.ts";

export function recordFixture(index: number, passageChars: number, overrides: Partial<OutputRecord> = {}): OutputRecord {
	return {
		title: "t".repeat(300),
		url: `https://example.com/${"u".repeat(300)}${index}`,
		passage: "c".repeat(passageChars),
		...overrides,
	};
}

export function searchFixture(
	count: number,
	passageChars: number,
	vertical: VerticalName = "web",
	query = "q",
): SearchResponse {
	return {
		query,
		vertical,
		elapsedMs: 1,
		records: Array.from({ length: count }, (_, index) => recordFixture(index, passageChars)),
	};
}

/**
 * Prove a fixture is the shape the checks assume before anything is measured against it.
 *
 * A malformed fixture does not fail an assertion, it silently changes what is being measured, so it has to be caught rather than trusted.
 */
export function assertFixtureIsSound(response: SearchResponse): void {
	// The cast is deliberate: the point is to catch a fixture whose shape does not match the type, which is exactly what the type system cannot see once the fixture crosses into a template string.
	const shape = response as unknown as Record<string, unknown>;
	if (typeof shape.vertical !== "string" || shape.vertical === "") {
		throw new Error("fixture has no vertical, so the header under test is not the real one");
	}
	if (response.records.length === 0) throw new Error("fixture has no records");
	for (const record of response.records) {
		if (typeof record.passage !== "string" || record.passage.length === 0) {
			throw new Error("fixture record has no passage, so the shrink loop is never reached");
		}
		if (!record.url) throw new Error("fixture record has no url");
	}
}
