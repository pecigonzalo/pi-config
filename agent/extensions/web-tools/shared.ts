import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationResult,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_TIMEOUT_SECONDS = 15;
export const MAX_TIMEOUT_SECONDS = 120;
export const DEFAULT_FETCH_USER_AGENT = "pi-web-tools/0.1";
export const OUTPUT_MAX_LINES = Math.min(DEFAULT_MAX_LINES, 700);
export const OUTPUT_MAX_BYTES = Math.min(DEFAULT_MAX_BYTES, 30 * 1024);
export const DEFAULT_RETRY_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 250;

export type ContentKind = "html" | "text" | "json" | "xml" | "unknown";

/**
 * Shared namespace so codemode groups both tools and `describeNamespace("web-tools")` returns the
 * same usage guidance that each tool carries in its promptGuidelines.
 */
export const WEB_TOOLS_NAMESPACE = {
	name: "web-tools",
	description: "Read-only web access: fetch one URL or search the public web",
	instructions:
		"webfetch reads a single URL and normalizes it to markdown, text, or html. websearch finds candidate URLs with snippets; follow up with webfetch to read the best result. webfetch returns fullOutputPath with the normalized text so codemode scripts can read, grep, or slice it. Both are read-only, bounded, and never modify files.",
};

export interface TimedSignal {
	signal: AbortSignal;
	cleanup: () => void;
	didTimeout: () => boolean;
}

export interface ContentTypeInfo {
	mime: string;
	raw: string;
	charset?: string;
}

/**
 * Clamp to the documented 1..120 range instead of rejecting. The tool schemas deliberately omit
 * numeric constraints, matching Pi's built-in tools (bash validates its timeout in code), so an
 * out-of-range value stays forgiving rather than failing argument validation.
 */
export function clampTimeout(timeout: number | undefined): number {
	if (typeof timeout !== "number" || !Number.isFinite(timeout)) return DEFAULT_TIMEOUT_SECONDS;
	return Math.max(1, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(timeout)));
}

export function validateHttpUrl(rawUrl: string, label = "URL"): URL {
	const trimmed = rawUrl.trim();
	if (!trimmed) throw new Error(`${label} must not be empty`);

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`Invalid ${label.toLowerCase()}: ${rawUrl}`);
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`${label} must use http or https (got ${parsed.protocol})`);
	}
	return parsed;
}

export function normalizeWhitespace(text: string): string {
	return text
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function clipText(text: string, maxChars: number): string {
	const normalized = normalizeWhitespace(text);
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function parseContentType(headerValue: string | null): ContentTypeInfo {
	if (!headerValue) return { mime: "", raw: "" };
	const raw = headerValue.trim();
	const [mimePart = "", ...parts] = raw.split(";");
	const mime = mimePart.trim().toLowerCase();

	let charset: string | undefined;
	for (const part of parts) {
		const [key, value] = part.split("=");
		if (key?.trim().toLowerCase() === "charset" && value) {
			charset = value.trim().replace(/^"|"$/g, "");
			break;
		}
	}

	return { mime, raw, charset };
}

export function detectContentKind(mime: string): ContentKind {
	if (!mime) return "unknown";
	if (mime.includes("html")) return "html";
	if (mime.includes("json") || mime.endsWith("+json")) return "json";
	if (mime.includes("xml") || mime.endsWith("+xml")) return "xml";
	if (mime.startsWith("text/")) return "text";
	return "unknown";
}

export function isTextLikeMime(mime: string): boolean {
	if (!mime) return true;
	if (mime.startsWith("text/")) return true;
	if (mime.includes("json") || mime.endsWith("+json")) return true;
	if (mime.includes("xml") || mime.endsWith("+xml")) return true;
	if (mime === "application/javascript" || mime === "application/x-javascript") return true;
	if (mime === "application/xhtml+xml") return true;
	if (mime === "image/svg+xml") return true;
	return false;
}

export function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function sleepWithSignal(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}

		let timer: ReturnType<typeof setTimeout>;
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		timer = setTimeout(finish, delayMs);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

export interface RetryOptions {
	maxAttempts?: number;
	delayMs?: number;
	signal?: AbortSignal;
	shouldRetry?: (error: unknown, attempt: number) => boolean;
	onRetry?: (attempt: number, error: unknown) => void;
}

/**
 * Retry an async operation with linear backoff until it succeeds, the attempt limit is reached,
 * the caller aborts, or `shouldRetry` returns false.
 */
export async function retryWithSignal<T>(operation: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
	const maxAttempts = options.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS;
	const delayMs = options.delayMs ?? DEFAULT_RETRY_DELAY_MS;
	let lastError: Error | undefined;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await operation();
		} catch (error) {
			lastError = error instanceof Error ? error : new Error(String(error));
			if (attempt >= maxAttempts || options.signal?.aborted) break;
			if (options.shouldRetry && !options.shouldRetry(error, attempt)) break;
			options.onRetry?.(attempt, error);
			await sleepWithSignal(delayMs * attempt, options.signal);
			if (options.signal?.aborted) break;
		}
	}

	throw lastError ?? new Error("retry operation did not run");
}

export function createTimedSignal(parentSignal: AbortSignal | undefined, timeoutSeconds: number): TimedSignal {
	const controller = new AbortController();
	let timedOut = false;

	const timeoutId = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutSeconds * 1000);

	const onAbort = () => controller.abort();
	if (parentSignal) {
		if (parentSignal.aborted) controller.abort();
		else parentSignal.addEventListener("abort", onAbort, { once: true });
	}

	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timeoutId);
			parentSignal?.removeEventListener("abort", onAbort);
		},
		didTimeout: () => timedOut,
	};
}

export async function readBodyWithLimit(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	signal: AbortSignal,
): Promise<{ buffer: Buffer; truncated: boolean }> {
	if (!body) return { buffer: Buffer.alloc(0), truncated: false };

	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	let truncated = false;
	let completed = false;

	try {
		while (true) {
			if (signal.aborted) throw new Error("aborted");
			const { done, value } = await reader.read();
			if (done || !value) {
				completed = true;
				break;
			}

			if (bytes + value.byteLength <= maxBytes) {
				chunks.push(value);
				bytes += value.byteLength;
				continue;
			}

			const remaining = maxBytes - bytes;
			if (remaining > 0) {
				chunks.push(value.slice(0, remaining));
				bytes += remaining;
			}

			truncated = true;
			break;
		}
	} finally {
		// Cancel on truncation or abort so the underlying stream is released; a completed stream
		// must not be cancelled.
		if (!completed) {
			try {
				await reader.cancel();
			} catch {
				// The stream may already be errored or aborted.
			}
		}
		reader.releaseLock();
	}

	return { buffer: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), truncated };
}

// Bun's TextDecoder types restrict the label to a known union; the runtime accepts any WHATWG
// encoding label and throws for unknown ones, which decodeBuffer already falls back from.
const TextDecoderWithLabel = TextDecoder as unknown as new (label?: string) => TextDecoder;

export function decodeBuffer(buffer: Buffer, charset: string | undefined): string {
	if (buffer.length === 0) return "";

	if (charset) {
		try {
			return new TextDecoderWithLabel(charset).decode(buffer);
		} catch {
			// Fall back to utf-8.
		}
	}

	return new TextDecoder("utf-8").decode(buffer);
}

export function truncateToolText(
	content: string,
	options?: { maxLines?: number; maxBytes?: number },
): TruncationResult {
	return truncateHead(content, {
		maxLines: options?.maxLines ?? OUTPUT_MAX_LINES,
		maxBytes: options?.maxBytes ?? OUTPUT_MAX_BYTES,
	});
}

/**
 * Write the complete pre-truncation text to a temp file so the model can read what was omitted,
 * matching how the built-in bash and grep tools report truncated output. Returns undefined when the
 * file cannot be written, so truncation reporting never fails the tool.
 */
export async function persistFullOutput(content: string, prefix: string): Promise<string | undefined> {
	try {
		const directory = await mkdtemp(join(tmpdir(), `pi-${prefix}-`));
		const file = join(directory, "output.txt");
		await withFileMutationQueue(file, async () => {
			await writeFile(file, content, "utf8");
		});
		return file;
	} catch {
		return undefined;
	}
}

export function formatTruncationNotice(truncation: TruncationResult): string {
	if (!truncation.truncated) return "";
	const omittedLines = truncation.totalLines - truncation.outputLines;
	const omittedBytes = truncation.totalBytes - truncation.outputBytes;
	return `[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). ${omittedLines} lines (${formatSize(omittedBytes)}) omitted.]`;
}

export function createToolUserAgent(toolName: string): string {
	return `${DEFAULT_FETCH_USER_AGENT} ${toolName}`;
}

export function normalizeDomainFilters(domains: string[] | undefined): string[] {
	if (!domains) return [];
	const normalized = new Set<string>();

	for (const domain of domains) {
		const trimmed = domain.trim().toLowerCase();
		if (!trimmed) continue;

		const host = trimmed
			.replace(/^https?:\/\//, "")
			.split("/")[0]
			?.replace(/:\d+$/, "");
		if (!host || !/^[a-z0-9.-]+$/.test(host) || !host.includes(".")) {
			throw new Error(`Invalid domain filter: ${domain}`);
		}
		normalized.add(host);
	}

	return [...normalized];
}
