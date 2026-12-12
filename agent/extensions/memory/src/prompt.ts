import { renderEntryLine, type MemoryEntry } from "./store.ts";

export function renderMemorySection(entries: ReadonlyArray<MemoryEntry>): string | undefined {
	if (entries.length === 0) {
		return undefined;
	}

	const lines = entries.map((entry) =>
		renderEntryLine({ id: entry.id, title: entry.title, description: entry.description, type: entry.type }),
	);

	return [
		...lines,
		"",
		'Read an entry with memory_query { action: "read", id } before relying on it. Record a memory only for a rule the user sets or a correction the user makes.',
	].join("\n");
}
