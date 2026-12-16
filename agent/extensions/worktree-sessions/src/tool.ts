import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { StringEnum } from "../../shared/string-enum";
import { ensureWorktree, listWorktrees, removeWorktree } from "./worktree";
import { formatCreateResult, formatRemoveResult, formatWorktreeList } from "./commands";

const WorktreeParams = Type.Object({
	action: StringEnum(["list", "create", "remove"] as const, {
		description: "Operation to perform.",
	}),
	name: Type.Optional(Type.String({ description: "Worktree and branch name. Required for create and remove." })),
	base: Type.Optional(
		Type.String({
			description: "Base ref for a new branch. Defaults to the current HEAD of the calling directory.",
		}),
	),
	force: Type.Optional(Type.Boolean({ description: "Remove a worktree with uncommitted changes or locked state." })),
});

type WorktreeParamsType = Static<typeof WorktreeParams>;

function requiredName(name: string | undefined): string {
	const trimmed = name?.trim();

	if (!trimmed) {
		throw new Error("name is required for this action.");
	}

	return trimmed;
}

async function runAction(cwd: string, input: WorktreeParamsType): Promise<string> {
	switch (input.action) {
		case "list":
			return formatWorktreeList(await listWorktrees(cwd));
		case "create": {
			const name = requiredName(input.name);
			return formatCreateResult(name, await ensureWorktree(cwd, name, input.base));
		}
		case "remove": {
			const name = requiredName(input.name);
			return formatRemoveResult(name, await removeWorktree(cwd, name, { force: input.force === true }));
		}
	}
}

export function registerWorktreeTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "worktree",
		label: "Worktree",
		description:
			"List, create, or remove linked git worktrees for this repository. Worktrees live under .pi/worktree/<name> and use the name as their branch.",
		promptSnippet: "List, create, or remove linked git worktrees for isolated task work.",
		promptGuidelines: [
			"When a task should run in an isolated checkout, call this tool with action create first, then pass the returned path as the task step cwd. Task steps accept cwd, not a worktree field.",
			"The task cwd must resolve inside the current directory, so create and run worktree tasks from the repository root.",
			"Worktrees live under <repo>/.pi/worktree/<name> and reuse an existing branch with that name, or create it from base or the current HEAD.",
			"Removing a worktree keeps its branch unless you delete it with git.",
			"The /worktree switch <name> command forks the current session into a worktree; tools cannot replace the active session.",
		],
		parameters: WorktreeParams,
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const input = params as WorktreeParamsType;
			const text = await runAction(ctx.cwd, input);
			return {
				content: [{ type: "text" as const, text }],
				details: { action: input.action, name: input.name },
			};
		},
	});
}
