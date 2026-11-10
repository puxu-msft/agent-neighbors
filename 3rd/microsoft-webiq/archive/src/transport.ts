/**
 * One POST to Web IQ: sending it, bounding it, and turning failures into sentences a reader can act on.
 *
 * The two things worth knowing here are that cancellation is latched by which signal fired rather than inferred afterwards, and that a refused connection says the proxy is probably not running instead of "fetch failed".
 */
import { describeUpstreamError, formatUpstreamError } from "./upstream-error.ts";

/** Largest upstream body this client will read, so a runaway response cannot exhaust memory. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface RequestOptions {
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
}

export interface Credentials {
	/** Sent as `x-apikey`: authenticates against Microsoft directly. */
	apiKey?: string;
	/** Sent as `Authorization: Bearer`: what a proxy's own user-token gate checks. */
	token?: string;
}

export interface UpstreamCall {
	response: Response;
	rawBody: string;
	parsed: unknown;
}

interface AbortTracker {
	signal: AbortSignal;
	/** Which signal aborted first, latched when it fires rather than reconstructed later. */
	firstCause: () => "timeout" | "caller" | undefined;
}

/**
 * Combine the timeout and the caller's cancellation, and remember which one fired first.
 *
 * The cause is latched by **which signal fired**, not by what reason it carried: a caller is free to abort with a `TimeoutError` of its own, and then the reason says nothing about who produced it.
 * Deciding afterwards by looking at both signals is equally wrong, because it misreports the cause whenever the second one aborts before the rejection is observed.
 */
function trackAbort(timeoutSignal: AbortSignal, callerSignal?: AbortSignal): AbortTracker {
	const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
	let latched: "timeout" | "caller" | undefined;
	const latch = (cause: "timeout" | "caller") => () => {
		if (latched === undefined) latched = cause;
	};
	// Caller first: when both are already aborted, `AbortSignal.any` adopts the first entry of its array, which is the caller.
	if (callerSignal) {
		if (callerSignal.aborted) latch("caller")();
		else callerSignal.addEventListener("abort", latch("caller"), { once: true });
	}
	if (timeoutSignal.aborted) latch("timeout")();
	else timeoutSignal.addEventListener("abort", latch("timeout"), { once: true });
	return { signal, firstCause: () => latched };
}

/**
 * Pull the OS-level error code out of a failed fetch.
 *
 * Node wraps connection failures differently depending on how many addresses it tried: a single attempt puts the code on `cause`, while a multi-address attempt puts an AggregateError there and the codes end up on `cause.errors[]`.
 */
function causeCode(error: unknown): string | undefined {
	const cause = (error as { cause?: unknown } | undefined)?.cause;
	if (!cause || typeof cause !== "object") return undefined;
	const direct = (cause as { code?: unknown }).code;
	if (typeof direct === "string") return direct;
	const nested = (cause as { errors?: unknown }).errors;
	if (Array.isArray(nested)) {
		for (const item of nested) {
			const code = (item as { code?: unknown } | undefined)?.code;
			if (typeof code === "string") return code;
		}
	}
	return undefined;
}

/** "fetch failed" on its own does not say that the local proxy simply is not running, which is by far the most common way this plugin breaks. */
function transportError(error: unknown, endpoint: string, what: string): Error {
	const code = causeCode(error);
	const reason = error instanceof Error ? error.message : String(error);
	if (code === "ECONNREFUSED") {
		return new Error(
			`${what} could not reach ${endpoint}: connection refused. The proxy is most likely not running - ` +
				`start ghc-api (default port 8313), or point the endpoint somewhere else.`,
		);
	}
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
		return new Error(`${what} could not reach ${endpoint}: host lookup failed (${code}). Check the endpoint setting.`);
	}
	if (code) return new Error(`${what} could not reach ${endpoint}: ${reason} (${code}).`);
	return new Error(`${what} could not reach ${endpoint}: ${reason}`);
}

/** A bounded reader, so an upstream server cannot exhaust this process's memory. */
async function readBody(response: Response, maxBytes: number = MAX_RESPONSE_BYTES): Promise<string> {
	const contentLength = response.headers.get("content-length");
	if (contentLength && /^\d+$/.test(contentLength)) {
		const advertised = Number(contentLength);
		if (Number.isSafeInteger(advertised) && advertised > maxBytes) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`Web IQ response exceeded the ${maxBytes}-byte limit.`);
		}
	}
	if (!response.body) return "";

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let bytesRead = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytesRead += value.byteLength;
			if (bytesRead > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`Web IQ response exceeded the ${maxBytes}-byte limit.`);
			}
			chunks.push(decoder.decode(value, { stream: true }));
		}
		chunks.push(decoder.decode());
		return chunks.join("");
	} finally {
		reader.releaseLock();
	}
}

/**
 * A call in flight: the shared abort signal plus a way to send requests that observe it.
 *
 * Browse needs this shape because a 202 makes it send more than one request under a single deadline and a single cancellation.
 */
export class Attempt {
	// Fields are declared and assigned explicitly: Node's type stripping runs without a code generator, so a TypeScript parameter property would be a syntax error at load time rather than sugar.
	private readonly tracker: AbortTracker;
	private readonly what: string;
	private readonly timeoutMs: number;
	private readonly credentials: Credentials;
	private readonly options: RequestOptions;

	constructor(what: string, timeoutMs: number, credentials: Credentials, options: RequestOptions) {
		this.what = what;
		this.timeoutMs = timeoutMs;
		this.credentials = credentials;
		this.options = options;
		this.tracker = trackAbort(AbortSignal.timeout(timeoutMs), options.signal);
	}

	get signal(): AbortSignal {
		return this.tracker.signal;
	}

	/** The error to throw when the request was interrupted, or undefined when it was not. */
	interruption(endpoint: string): Error | undefined {
		const cause = this.tracker.firstCause();
		if (cause === "timeout") return new Error(`${this.what} timed out after ${this.timeoutMs}ms (${endpoint}).`);
		if (cause === "caller") return new Error(`${this.what} was cancelled.`);
		return undefined;
	}

	/** Wait, but stop waiting as soon as the call is cancelled. */
	sleep(ms: number): Promise<void> {
		const signal = this.tracker.signal;
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			const finish = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				resolve();
			};
			const timer = setTimeout(finish, ms);
			signal.addEventListener("abort", finish, { once: true });
		});
	}

	async post(endpoint: string, body: string): Promise<UpstreamCall> {
		const headers: Record<string, string> = {
			accept: "application/json",
			"content-type": "application/json",
		};
		if (this.credentials.apiKey) headers["x-apikey"] = this.credentials.apiKey;
		if (this.credentials.token) headers.authorization = `Bearer ${this.credentials.token}`;

		const send = this.options.fetchImpl ?? fetch;
		let response: Response;
		try {
			response = await send(endpoint, { method: "POST", headers, body, signal: this.tracker.signal });
		} catch (error) {
			throw this.interruption(endpoint) ?? transportError(error, endpoint, this.what);
		}

		let rawBody: string;
		try {
			rawBody = await readBody(response);
		} catch (error) {
			throw this.interruption(endpoint) ?? error;
		}

		let parsed: unknown;
		try {
			parsed = rawBody ? JSON.parse(rawBody) : {};
		} catch {
			if (!response.ok) throw new Error(`${this.what} failed (HTTP ${response.status}): ${rawBody.slice(0, 500)}`);
			throw new Error(`${this.what} returned a body that is not JSON.`);
		}
		return { response, rawBody, parsed };
	}

	/** The error for a non-OK response, described in whichever envelope the upstream used. */
	failure(call: UpstreamCall): Error {
		return new Error(
			formatUpstreamError(
				describeUpstreamError(call.parsed, call.rawBody, call.response.status),
				call.response.status,
				this.what,
			),
		);
	}
}
