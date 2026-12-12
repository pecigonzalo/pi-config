import { Type, type Static } from "typebox";
import { StringEnum } from "../../shared/string-enum";
import { MEMORY_TYPES } from "./store.ts";

const MemoryTypeSchema = StringEnum(MEMORY_TYPES, {
	description:
		"user: who the user is. feedback: a correction or a rule. project: settled project knowledge. reference: where to find something.",
});

const MemoryIdSchema = Type.String({
	description: "Stable id from memory_query list or /memory, for example no-measurements-in-code-comments",
	pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
});

export const MemoryMutationParams = Type.Object(
	{
		action: StringEnum(["add", "update", "delete"]),
		id: Type.Optional(MemoryIdSchema),
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		description: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		body: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
		type: Type.Optional(MemoryTypeSchema),
		allowDuplicate: Type.Optional(
			Type.Boolean({
				description: "Write even when a similar entry exists. Use only for a genuinely different rule.",
			}),
		),
	},
	{ additionalProperties: false },
);

export const MemoryQueryParams = Type.Object(
	{
		action: StringEnum(["list", "read"]),
		id: Type.Optional(MemoryIdSchema),
		type: Type.Optional(MemoryTypeSchema),
		duplicates: Type.Optional(
			Type.Boolean({ description: "Return only entries that look like duplicates of each other." }),
		),
	},
	{ additionalProperties: false },
);

export const MemorySummarySchema = Type.Object({
	id: Type.String(),
	title: Type.String(),
	description: Type.String(),
	type: Type.String(),
	modified: Type.String(),
	bytes: Type.Number(),
});

export const MemoryPairSchema = Type.Object({
	a: Type.String(),
	b: Type.String(),
	score: Type.Number(),
});

export const MemoryDetailsSchema = Type.Object({
	action: Type.String(),
	memories: Type.Array(MemorySummarySchema),
	duplicates: Type.Array(MemoryPairSchema),
	warnings: Type.Array(Type.String()),
	indexLines: Type.Number(),
	indexBytes: Type.Number(),
	indexLimitLines: Type.Number(),
	indexLimitBytes: Type.Number(),
});

export type MemoryMutation = Static<typeof MemoryMutationParams>;
export type MemoryQuery = Static<typeof MemoryQueryParams>;
export type MemoryDetails = Static<typeof MemoryDetailsSchema>;
