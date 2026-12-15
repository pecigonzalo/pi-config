import {
	addMemory,
	bodyPath,
	deleteMemory,
	duplicatePairs,
	readIndex,
	memoryRoot,
	readMemory,
	updateMemory,
	type MemoryType,
} from "./store.ts";
import { budgetLine, buildDetails, renderIndexText } from "./presenters.ts";
import type { MemoryMutation, MemoryQuery } from "./types.ts";

function requireId(params: { id?: string }): string {
	if (!params.id) {
		throw new Error("id is required for this action.");
	}

	return params.id;
}

export async function runMutation(sessionDir: string, params: MemoryMutation) {
	const root = memoryRoot(sessionDir);

	switch (params.action) {
		case "add": {
			if (params.id !== undefined) {
				throw new Error("add does not accept id. The id comes from the title.");
			}
			if (!params.title || !params.description || !params.body || !params.type) {
				throw new Error("add requires title, description, body, and type.");
			}

			const added = await addMemory(root, {
				title: params.title,
				description: params.description,
				body: params.body,
				type: params.type as MemoryType,
				allowDuplicate: params.allowDuplicate,
			});

			return {
				content: [
					{
						type: "text" as const,
						text: [
							`Added [${added.entry?.type}] ${added.entry?.id}`,
							`wrote ${bodyPath(root, added.entry?.id ?? "unknown")}`,
							budgetLine(added.entries),
							...added.warnings,
						].join("\n"),
					},
				],
				details: buildDetails("add", added.entries, added.warnings),
			};
		}

		case "update": {
			const id = requireId(params);
			const hasChange =
				params.title !== undefined ||
				params.description !== undefined ||
				params.body !== undefined ||
				params.type !== undefined;

			if (!hasChange) {
				throw new Error("update requires at least one of title, description, body, type.");
			}

			const updated = await updateMemory(root, {
				id,
				title: params.title,
				description: params.description,
				body: params.body,
				type: params.type as MemoryType | undefined,
				allowDuplicate: params.allowDuplicate,
			});

			return {
				content: [
					{
						type: "text" as const,
						text: [`Updated ${id}`, budgetLine(updated.entries), ...updated.warnings].join("\n"),
					},
				],
				details: buildDetails("update", updated.entries, updated.warnings),
			};
		}

		case "delete": {
			const id = requireId(params);

			if (
				params.title !== undefined ||
				params.description !== undefined ||
				params.body !== undefined ||
				params.type !== undefined
			) {
				throw new Error("delete does not accept title, description, body, or type.");
			}

			const removed = await deleteMemory(root, id);

			return {
				content: [
					{
						type: "text" as const,
						text: [`Deleted ${id}`, `removed ${bodyPath(root, id)}`, budgetLine(removed.entries)].join(
							"\n",
						),
					},
				],
				details: buildDetails("delete", removed.entries),
			};
		}
	}

	throw new Error(`Unknown action "${params.action}".`);
}

export async function runQuery(sessionDir: string, params: MemoryQuery) {
	const root = memoryRoot(sessionDir);
	const all = await readIndex(root);

	if (params.action === "list") {
		if (params.id !== undefined) {
			throw new Error('list does not accept id. Use { action: "read", id }.');
		}

		const typed = params.type ? all.filter((entry) => entry.type === params.type) : all;

		if (params.duplicates === true) {
			const pairs = duplicatePairs(typed);
			const lines = pairs.map((pair) => `- ${pair.a.id} <-> ${pair.b.id} (score ${pair.score.toFixed(2)})`);

			return {
				content: [
					{
						type: "text" as const,
						text: [`memory duplicates (${pairs.length})`, ...lines, budgetLine(all)].join("\n"),
					},
				],
				details: {
					...buildDetails("list", all),
					duplicates: pairs.map((pair) => ({
						a: pair.a.id,
						b: pair.b.id,
						score: Number(pair.score.toFixed(2)),
					})),
				},
			};
		}

		return {
			content: [
				{
					type: "text" as const,
					text: [`memory (${typed.length})`, renderIndexText(typed), budgetLine(all)]
						.filter(Boolean)
						.join("\n"),
				},
			],
			details: buildDetails("list", all),
		};
	}

	const id = requireId(params);

	if (params.type !== undefined || params.duplicates !== undefined) {
		throw new Error("read accepts only id.");
	}

	const { entry, body } = await readMemory(root, id);

	return {
		content: [
			{
				type: "text" as const,
				text: [
					`id: ${entry.id} · type: ${entry.type} · updated: ${entry.modified.slice(0, 10)}`,
					"",
					body,
				].join("\n"),
			},
		],
		details: buildDetails("read", all),
	};
}
