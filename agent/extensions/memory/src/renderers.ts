import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { formatBytes } from "./store.ts";
import type { MemoryDetails } from "./types.ts";

const COLLAPSED_LINES = 14;
const COLLAPSED_LIST = 10;

function collapseLines(text: string, expanded: boolean): { visible: string; hidden: number } {
	if (expanded) {
		return { visible: text, hidden: 0 };
	}

	const lines = text.split("\n");

	if (lines.length <= COLLAPSED_LINES) {
		return { visible: text, hidden: 0 };
	}

	return { visible: lines.slice(0, COLLAPSED_LINES).join("\n"), hidden: lines.length - COLLAPSED_LINES };
}

function renderList(details: MemoryDetails, expanded: boolean, theme: Theme): Container {
	const container = new Container();
	const header = [
		theme.fg("toolTitle", theme.bold("memory_query")),
		theme.fg("muted", "list"),
		theme.fg(
			"dim",
			`${details.memories.length} entries · ${formatBytes(details.indexBytes)}/${formatBytes(details.indexLimitBytes)}`,
		),
	].join(" ");

	container.addChild(new Text(header, 0, 0));

	const visible = expanded ? details.memories : details.memories.slice(0, COLLAPSED_LIST);

	for (const entry of visible) {
		const line = [
			theme.fg("accent", entry.id),
			theme.fg("dim", `(${entry.type})`),
			theme.fg("muted", entry.description),
		].join(" ");
		container.addChild(new Text(line, 1, 0));
	}

	const hidden = details.memories.length - visible.length;

	if (hidden > 0) {
		container.addChild(new Text(theme.fg("dim", `… ${hidden} more`), 1, 0));
	}

	if (details.duplicates.length > 0) {
		container.addChild(new Text(theme.fg("warning", `${details.duplicates.length} duplicate pair(s)`), 0, 0));
	}

	return container;
}

export function renderQueryResult(
	result: { content: Array<{ type: string; text?: string }>; details?: unknown },
	expanded: boolean,
	theme: Theme,
): Container | Markdown | Text {
	const details = result.details as MemoryDetails | undefined;

	if (!details) {
		const text = result.content.find((item) => item.type === "text")?.text ?? "";
		return new Text(text, 0, 0);
	}

	if (details.action === "list") {
		return renderList(details, expanded, theme);
	}

	const text = result.content.find((item) => item.type === "text")?.text ?? "";
	const [first, ...rest] = text.split("\n");
	const meta = first?.startsWith("id: ") ? first : undefined;
	const body = meta ? rest.join("\n").replace(/^\n+/, "") : text;
	const { visible, hidden } = collapseLines(body, expanded);
	const container = new Container();

	if (meta) {
		container.addChild(new Text(theme.fg("dim", meta), 0, 0));
	}

	container.addChild(new Markdown(visible, 0, 1, getMarkdownTheme()));

	if (hidden > 0) {
		container.addChild(new Text(theme.fg("dim", `… ${hidden} more lines`), 0, 0));
	}

	return container;
}
