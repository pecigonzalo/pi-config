import { defineTool } from "@earendil-works/pi-coding-agent";
import { runMutation, runQuery } from "./engine.ts";
import { memoryCallSummary, memoryQueryCallSummary, renderCallLine } from "./presenters.ts";
import { renderQueryResult } from "./renderers.ts";
import {
	MemoryDetailsSchema,
	MemoryMutationParams,
	MemoryQueryParams,
	type MemoryMutation,
	type MemoryQuery,
} from "./types.ts";

export const memoryTool = defineTool({
	name: "memory",
	label: "Memory",
	description:
		"Add, update, or delete a durable project memory. Run memory_query list first so you update an entry instead of duplicating it.",
	promptSnippet: "Record, change, or remove a durable project memory.",
	promptGuidelines: [
		"Record a memory when the user corrects you or states a rule that must outlive the session. Run memory_query list first so you update an entry instead of duplicating it.",
		"Write the rule, then why it matters, then how to apply it. Keep each part to one or three sentences.",
		"Do not record what the code, README, or AGENTS.md already states, session-specific detail, or anything you have not confirmed.",
		"Memory holds user feedback and settled project decisions. A shared rule that belongs in review goes in AGENTS.md, not memory.",
		"Nothing worth saving is a valid result. Do not add an entry to look productive.",
	],
	parameters: MemoryMutationParams,
	annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
	outputSchema: MemoryDetailsSchema,
	renderCall(args, theme) {
		return renderCallLine("memory", memoryCallSummary(args as MemoryMutation), theme);
	},
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		return runMutation(ctx.sessionManager.getSessionDir(), params as MemoryMutation);
	},
});

export const memoryQueryTool = defineTool({
	name: "memory_query",
	label: "Memory Query",
	description: "Read durable project memories. Actions: list (ids and one-line summaries), read (one body by id).",
	promptSnippet: "List memory ids, read one, or find entries that should be merged.",
	promptGuidelines: [
		'Run { action: "list" } to get ids, then { action: "read", id } before relying on an entry. The injected index carries only one line per entry.',
		'After recording an entry, run { action: "list", duplicates: true } to find entries that should be merged.',
	],
	parameters: MemoryQueryParams,
	annotations: { readOnlyHint: true, openWorldHint: false },
	outputSchema: MemoryDetailsSchema,
	renderCall(args, theme) {
		return renderCallLine("memory_query", memoryQueryCallSummary(args as MemoryQuery), theme);
	},
	renderResult(result, { expanded }, theme) {
		return renderQueryResult(result, expanded, theme);
	},
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		return runQuery(ctx.sessionManager.getSessionDir(), params as MemoryQuery);
	},
});
