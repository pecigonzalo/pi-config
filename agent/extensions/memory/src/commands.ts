import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	addMemory,
	deriveDescription,
	deleteMemory,
	isMemoryType,
	MEMORY_TYPES,
	memoryRoot,
	readIndex,
	readMemory,
	updateMemory,
	type MemoryEntry,
	type MemoryType,
} from "./store.ts";

export type MemoryCommand =
	| { kind: "browse" }
	| { kind: "list" }
	| { kind: "show"; target: string }
	| { kind: "add" }
	| { kind: "edit"; target: string }
	| { kind: "delete"; target: string }
	| { kind: "error"; message: string };

export const MEMORY_COMMAND_COMPLETIONS = [
	{ value: "list", label: "list", description: "Print ids and one-line summaries" },
	{ value: "add", label: "add", description: "Record a memory" },
	{ value: "show ", label: "show <id>", description: "Print one memory by id" },
	{ value: "edit ", label: "edit <id>", description: "Change the index line or the body" },
	{ value: "delete ", label: "delete <id>", description: "Remove a memory by id" },
	{ value: "help", label: "help", description: "Show usage" },
];

const HELP = [
	"Usage:",
	"  /memory                browse, then show, edit, or delete",
	"  /memory list           print the index",
	"  /memory show <id>      print one memory",
	"  /memory add            record a memory",
	"  /memory edit <id>      change description or body",
	"  /memory delete <id>    remove a memory",
].join("\n");

export function parseMemoryCommand(args: string): MemoryCommand {
	const trimmed = args.trim();

	if (!trimmed) {
		return { kind: "browse" };
	}

	const [verb, ...rest] = trimmed.split(/\s+/);
	const target = rest.join(" ").trim();

	switch (verb) {
		case "list":
			return target ? { kind: "error", message: "list takes no arguments." } : { kind: "list" };
		case "add":
			return target ? { kind: "error", message: "add takes no arguments." } : { kind: "add" };
		case "show":
			return target
				? { kind: "show", target }
				: { kind: "error", message: "show needs an id. Run /memory list." };
		case "edit":
			return target
				? { kind: "edit", target }
				: { kind: "error", message: "edit needs an id. Run /memory list." };
		case "delete":
			return target
				? { kind: "delete", target }
				: { kind: "error", message: "delete needs an id. Run /memory list." };
		case "help":
			return { kind: "error", message: HELP };
		default:
			return { kind: "error", message: `Unknown command "${verb}".\n${HELP}` };
	}
}

export type EntryResolution = { ok: true; entry: MemoryEntry } | { ok: false; message: string };

function knownIds(entries: ReadonlyArray<MemoryEntry>): string {
	return entries.length > 0 ? entries.map((entry) => entry.id).join(", ") : "none";
}

export function resolveEntry(entries: ReadonlyArray<MemoryEntry>, target: string): EntryResolution {
	const query = target.trim();

	if (!query) {
		return { ok: false, message: "Give an id from /memory list." };
	}

	const lower = query.toLowerCase();
	const byId = entries.find((entry) => entry.id === lower);

	if (byId) {
		return { ok: true, entry: byId };
	}

	if (isMemoryType(lower)) {
		return { ok: false, message: `"${query}" is a tag, not an id. Ids: ${knownIds(entries)}.` };
	}

	const byTitle = entries.find((entry) => entry.title.toLowerCase() === lower);

	if (byTitle) {
		return { ok: true, entry: byTitle };
	}

	const byText = entries.filter((entry) => entry.id.includes(lower) || entry.title.toLowerCase().includes(lower));

	if (byText.length === 1 && byText[0]) {
		return { ok: true, entry: byText[0] };
	}

	if (byText.length > 1) {
		return {
			ok: false,
			message: `"${query}" matches ${byText.length}: ${byText.map((entry) => entry.id).join(", ")}.`,
		};
	}

	return { ok: false, message: `No memory "${query}". Ids: ${knownIds(entries)}.` };
}

export interface MemoryView {
	kind: string;
	title: string;
	lines: string[];
}

function rootFor(ctx: ExtensionContext): string {
	return memoryRoot(ctx.sessionManager.getSessionDir());
}

function view(kind: string, title: string, lines: string[], ctx: ExtensionContext): MemoryView {
	const header = `${title} · ${rootFor(ctx)}`;
	return { kind, title, lines: [header, ...lines] };
}

function resolveOrThrow(entries: ReadonlyArray<MemoryEntry>, target: string): MemoryEntry {
	const resolution = resolveEntry(entries, target);

	if (!resolution.ok) {
		throw new Error(resolution.message);
	}

	return resolution.entry;
}

async function showMemory(pi: ExtensionAPI, ctx: ExtensionContext, target: string): Promise<void> {
	const root = rootFor(ctx);
	const entries = await readIndex(root);
	const resolved = resolveOrThrow(entries, target);
	const { entry, body } = await readMemory(root, resolved.id);
	pi.appendEntry<MemoryView>("memory-view", view("show", `memory ${entry.id}`, body.split("\n"), ctx));
}

export function formatListLines(entries: ReadonlyArray<MemoryEntry>): string[] {
	if (entries.length === 0) {
		return ["no memories yet"];
	}

	return entries.map((entry) => `- ${entry.id} (${entry.type}) · ${entry.description}`);
}

async function listMemory(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const entries = await readIndex(rootFor(ctx));
	const lines = formatListLines(entries);

	pi.appendEntry<MemoryView>("memory-view", view("list", `memory (${entries.length})`, lines, ctx));
}

function entryLabel(entry: MemoryEntry): string {
	return `[${entry.type}] ${entry.title} · ${entry.description}`;
}

async function addFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const root = rootFor(ctx);
	const title = (
		await ctx.ui.input("Memory title", "Short, imperative, for example No measurements in code comments")
	)?.trim();

	if (!title) {
		return;
	}

	const type = (await ctx.ui.select("Memory type", [...MEMORY_TYPES])) as MemoryType | undefined;

	if (!type) {
		return;
	}

	const body = await ctx.ui.editor("Memory body", `# ${title}\n\nWhy: \n\nHow to apply: \n`);
	if (body === undefined) {
		return;
	}

	const description = await ctx.ui.editor("Index line", deriveDescription(body));
	if (description === undefined) {
		return;
	}

	const result = await addMemory(root, { title, description, body, type });
	const warnings = result.warnings.length > 0 ? `\n${result.warnings.join("\n")}` : "";
	pi.appendEntry<MemoryView>("memory-view", view("add", `added ${result.entry?.id}`, [], ctx));
	ctx.ui.notify(`Added ${result.entry?.id}.${warnings}`, "info");
}

async function editFlow(pi: ExtensionAPI, ctx: ExtensionContext, target: string): Promise<void> {
	const root = rootFor(ctx);
	const entries = await readIndex(root);
	const resolved = resolveOrThrow(entries, target);
	const current = await readMemory(root, resolved.id);
	const description = await ctx.ui.editor(`Index line for ${resolved.id}`, current.entry.description);

	if (description === undefined) {
		return;
	}

	const body = await ctx.ui.editor(`Body for ${resolved.id}`, current.body);
	if (body === undefined) {
		return;
	}

	const result = await updateMemory(root, { id: resolved.id, description, body });
	pi.appendEntry<MemoryView>("memory-view", view("edit", `updated ${resolved.id}`, [], ctx));
	ctx.ui.notify(
		`Updated ${resolved.id}.${result.warnings.length > 0 ? `\n${result.warnings.join("\n")}` : ""}`,
		"info",
	);
}

async function deleteFlow(pi: ExtensionAPI, ctx: ExtensionContext, target: string): Promise<void> {
	const root = rootFor(ctx);
	const entries = await readIndex(root);
	const resolved = resolveOrThrow(entries, target);
	const confirmed = await ctx.ui.confirm(`Delete ${resolved.id}?`, resolved.title);

	if (!confirmed) {
		return;
	}

	await deleteMemory(root, resolved.id);
	pi.appendEntry<MemoryView>("memory-view", view("delete", `deleted ${resolved.id}`, [], ctx));
	ctx.ui.notify(`Deleted ${resolved.id}.`, "info");
}

async function browseFlow(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const entries = await readIndex(rootFor(ctx));
	const labels = entries.map(entryLabel);
	const picked = await ctx.ui.select(`Memory (${entries.length})`, [...labels, "Add new memory"]);

	if (picked === undefined) {
		return;
	}

	if (picked === "Add new memory") {
		await addFlow(pi, ctx);
		return;
	}

	const index = labels.indexOf(picked);
	const entry = entries[index];

	if (!entry) {
		return;
	}

	const action = await ctx.ui.select(entry.title, ["Show", "Edit", "Delete"]);

	switch (action) {
		case "Show":
			await showMemory(pi, ctx, entry.id);
			return;
		case "Edit":
			await editFlow(pi, ctx, entry.id);
			return;
		case "Delete":
			await deleteFlow(pi, ctx, entry.id);
			return;
		default:
			return;
	}
}

export async function runMemoryCommand(pi: ExtensionAPI, args: string, ctx: ExtensionContext): Promise<void> {
	const command = parseMemoryCommand(args);

	if (!ctx.hasUI && command.kind !== "list") {
		ctx.ui.notify("The /memory command needs an interactive session. Use the memory tool instead.", "error");
		return;
	}

	try {
		switch (command.kind) {
			case "browse":
				await browseFlow(pi, ctx);
				return;
			case "list":
				await listMemory(pi, ctx);
				return;
			case "show":
				await showMemory(pi, ctx, command.target);
				return;
			case "add":
				await addFlow(pi, ctx);
				return;
			case "edit":
				await editFlow(pi, ctx, command.target);
				return;
			case "delete":
				await deleteFlow(pi, ctx, command.target);
				return;
			case "error":
				ctx.ui.notify(command.message, "error");
				return;
		}
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}
