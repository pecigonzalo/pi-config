import { resolve } from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { MEMORY_COMMAND_COMPLETIONS, runMemoryCommand, type MemoryView } from "./src/commands.ts";
import { renderMemorySection } from "./src/prompt.ts";
import { isInside, memoryRoot, readIndex } from "./src/store.ts";
import { memoryQueryTool, memoryTool } from "./src/tools.ts";

export function memoryPathFromToolCall(toolName: string, input: unknown): string | undefined {
	if (toolName !== "write" && toolName !== "edit") {
		return undefined;
	}

	if (typeof input !== "object" || input === null) {
		return undefined;
	}

	const path = (input as { path?: unknown }).path;
	return typeof path === "string" ? path : undefined;
}

function renderMemoryView(entry: { data?: MemoryView }, expanded: boolean, theme: Theme): Text {
	const data = entry.data;
	const lines = Array.isArray(data?.lines) ? data.lines : [];
	const title = typeof data?.title === "string" ? data.title : "memory";

	if (lines.length === 0) {
		return new Text(theme.fg("dim", title), 0, 0);
	}

	const visible = expanded ? lines : lines.slice(0, 30);
	const rendered = [theme.fg("toolTitle", theme.bold(title)), ...visible.map((line) => theme.fg("muted", line))];

	if (!expanded && lines.length > visible.length) {
		rendered.push(theme.fg("dim", `… ${lines.length - visible.length} more lines`));
	}

	return new Text(rendered.join("\n"), 0, 0);
}

export default function memoryExtension(pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event, ctx) => {
		const sessionDir = ctx.sessionManager.getSessionDir();

		if (!sessionDir) {
			return;
		}

		const entries = await readIndex(memoryRoot(sessionDir));
		const section = renderMemorySection(entries);

		if (section) {
			event.systemPromptOptions.sections.memories = section;
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		const target = memoryPathFromToolCall(event.toolName, event.input);

		if (!target) {
			return;
		}

		const sessionDir = ctx.sessionManager.getSessionDir();

		if (sessionDir && isInside(memoryRoot(sessionDir), resolve(ctx.cwd, target))) {
			return {
				block: true,
				reason: 'Memory files are managed by the memory tool. Use { action: "add" | "update" | "delete" } instead of editing them.',
			};
		}
	});

	pi.registerTool(memoryTool);
	pi.registerTool(memoryQueryTool);

	pi.registerCommand("memory", {
		description:
			"Browse project memories: list ids, show one, add, edit, or delete. Usage: /memory [list|show <id>|add|edit <id>|delete <id>]",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trim();
			return MEMORY_COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(trimmed));
		},
		handler: async (args, ctx) => {
			await runMemoryCommand(pi, args, ctx);
		},
	});

	pi.registerEntryRenderer<MemoryView>("memory-view", (entry, { expanded }, theme) =>
		renderMemoryView(entry, expanded, theme),
	);
}

export const __test__ = {
	renderMemoryView,
};
