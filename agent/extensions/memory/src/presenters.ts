import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	duplicatePairs,
	formatBytes,
	indexMetrics,
	INDEX_LIMIT_BYTES,
	INDEX_LIMIT_LINES,
	renderEntryLine,
	type MemoryEntry,
} from "./store.ts";
import type { MemoryDetails, MemoryMutation, MemoryQuery } from "./types.ts";

function summarize(entry: MemoryEntry) {
	return {
		id: entry.id,
		title: entry.title,
		description: entry.description,
		type: entry.type,
		modified: entry.modified,
		bytes: entry.bytes,
	};
}

export function buildDetails(
	action: string,
	entries: ReadonlyArray<MemoryEntry>,
	warnings: string[] = [],
): MemoryDetails {
	const metrics = indexMetrics(entries);

	return {
		action,
		memories: entries.map(summarize),
		duplicates: duplicatePairs(entries).map((pair) => ({
			a: pair.a.id,
			b: pair.b.id,
			score: Number(pair.score.toFixed(2)),
		})),
		warnings,
		indexLines: metrics.lines,
		indexBytes: metrics.bytes,
		indexLimitLines: INDEX_LIMIT_LINES,
		indexLimitBytes: INDEX_LIMIT_BYTES,
	};
}

export function budgetLine(entries: ReadonlyArray<MemoryEntry>): string {
	const metrics = indexMetrics(entries);

	return `index ${metrics.lines} lines / ${formatBytes(metrics.bytes)} of ${INDEX_LIMIT_LINES} lines / ${formatBytes(INDEX_LIMIT_BYTES)}`;
}

export function renderIndexText(entries: ReadonlyArray<MemoryEntry>): string {
	return entries
		.map((entry) =>
			renderEntryLine({ id: entry.id, title: entry.title, description: entry.description, type: entry.type }),
		)
		.join("\n");
}

export function memoryCallSummary(args: MemoryMutation): string {
	if (args.action === "add") {
		return args.title ? `add "${args.title}"` : "add";
	}

	const target = args.id ?? "…";

	if (args.action === "delete") {
		return `delete ${target}`;
	}

	const changed = [
		args.title === undefined ? undefined : "title",
		args.description === undefined ? undefined : "line",
		args.body === undefined ? undefined : "body",
		args.type === undefined ? undefined : "type",
	].filter(Boolean);

	return changed.length > 0 ? `update ${target} (${changed.join(", ")})` : `update ${target}`;
}

export function memoryQueryCallSummary(args: MemoryQuery): string {
	if (args.action === "read") {
		return `read ${args.id ?? "…"}`;
	}

	const filters = [args.type, args.duplicates === true ? "duplicates" : undefined].filter(Boolean);

	return filters.length > 0 ? `list (${filters.join(", ")})` : "list";
}

export function renderCallLine(name: string, summary: string, theme: Theme): Text {
	return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("muted", summary)}`, 0, 0);
}
