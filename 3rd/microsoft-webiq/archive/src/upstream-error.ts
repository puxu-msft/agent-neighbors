/**
 * Reading the three error envelopes this client can meet.
 *
 * Microsoft's own schema uses `errorCode` / `errorCategory` / `userMessage` / `technicalDetails`.
 * ghc-api's route errors use `{"error": {"message", "type"}}`, and its auth gate uses `{"error": "<code>", "message": "<msg>"}`.
 * Deleting any one branch silently degrades a whole class of failure into a bare "HTTP <status>", which is exactly the kind of error that costs an afternoon.
 */
import { asLine, asScalarLine, isRecord } from "./text.ts";

export interface UpstreamError {
	message: string;
	/** Machine-readable code from Microsoft, such as `HandlerInvalidInput`. */
	code?: string;
	/** `UserError` (do not retry) or `SystemError` (retryable), when the upstream says. */
	category?: string;
	retryAfter?: string;
	/** ghc-api tags its own failures; upstream Microsoft errors never carry this. */
	proxyType?: string;
}

export function describeUpstreamError(body: unknown, raw: string, status: number): UpstreamError {
	const details: UpstreamError = { message: "" };

	if (isRecord(body)) {
		details.code = asScalarLine(body.errorCode, 100) || undefined;
		details.category = asScalarLine(body.errorCategory, 100) || undefined;
		details.retryAfter = asScalarLine(body.retryAfter, 50) || undefined;

		const nested = body.error;
		if (isRecord(nested)) {
			details.proxyType = asScalarLine(nested.type, 100) || undefined;
			details.message = asScalarLine(nested.message, 500);
		} else {
			details.message = asScalarLine(nested, 500);
		}

		if (!details.message) {
			const parts = [body.userMessage, body.technicalDetails, body.message]
				.map((part) => asScalarLine(part, 500))
				.filter((part) => part !== "");
			if (parts.length > 0) details.message = [...new Set(parts)].join(" - ").slice(0, 500);
		}
	}

	if (!details.message) details.message = asLine(raw, 500);
	if (!details.message) details.message = `HTTP ${status}`;
	return details;
}

/** Turn an upstream error into the sentence the model will read. */
export function formatUpstreamError(details: UpstreamError, status: number, what: string): string {
	const tags = [details.code, details.category, details.retryAfter && `retry after ${details.retryAfter}`].filter(
		(tag): tag is string => Boolean(tag),
	);
	const suffix = tags.length > 0 ? ` [${tags.join("; ")}]` : "";

	// ghc-api reports "upstream rejected this server's key" as a 503, which otherwise reads like a transient outage and invites a retry that can never succeed.
	const keyRejected = /rejected this server's API key/i.test(details.message);
	const hint = keyRejected ? " This is a credential failure on the proxy, not a transient outage; retrying will not help." : "";

	return `${what} failed (HTTP ${status}): ${details.message}${suffix}${hint}`;
}

/** Parse Web IQ's "60s" form and the plain-seconds `Retry-After` form into whole seconds. */
export function parseRetryAfterSeconds(value: unknown): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*s?$/i.exec(asScalarLine(value, 50));
	if (!match) return undefined;
	const seconds = Number(match[1]);
	return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}
