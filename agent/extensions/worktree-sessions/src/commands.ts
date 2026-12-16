import { existsSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
	getAgentDir,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { defaultSessionDir } from "./link.ts";
import {
	ensureWorktree,
	findWorktree,
	listWorktrees,
	removeWorktree,
	resolveRepository,
	type WorktreeCreateResult,
	type WorktreeInfo,
	type WorktreeRemoveResult,
} from "./worktree.ts";

export type WorktreeCommand =
	| { kind: "list" }
	| { kind: "create"; name: string; base?: string }
	| { kind: "remove"; name: string; force: boolean }
	| { kind: "switch"; name: string }
	| { kind: "error"; message: string };

export const WORKTREE_COMMAND_COMPLETIONS = [
	{ value: "list", label: "list", description: "List worktrees for this repository" },
	{ value: "add ", label: "add <name> [base]", description: "Create a worktree and branch" },
	{ value: "switch ", label: "switch <name>", description: "Fork the current session into a worktree" },
	{ value: "remove ", label: "remove <name>", description: "Remove a worktree, keeping its branch" },
];

const HELP = [
	"Usage:",
	"  /worktree                     list worktrees",
	"  /worktree list                list worktrees",
	"  /worktree add <name> [base]   create a worktree and branch from base or HEAD",
	"  /worktree switch <name>       fork the current session into a worktree",
	"  /worktree remove <name> [--force]",
].join("\n");

export function parseWorktreeCommand(args: string): WorktreeCommand {
	const parts = args.trim().split(/\s+/).filter(Boolean);

	if (parts.length === 0) {
		return { kind: "list" };
	}

	const [verb, ...rest] = parts;

	switch (verb) {
		case "list":
			return rest.length === 0 ? { kind: "list" } : { kind: "error", message: "list takes no arguments." };
		case "add":
		case "create": {
			const [name, base, ...extra] = rest;

			if (!name) {
				return { kind: "error", message: "add needs a worktree name." };
			}

			if (extra.length > 0) {
				return { kind: "error", message: "add takes a name and an optional base ref." };
			}

			return base ? { kind: "create", name, base } : { kind: "create", name };
		}
		case "switch":
		case "enter":
		case "checkout": {
			const [name, ...extra] = rest;

			if (!name) {
				return { kind: "error", message: "switch needs a worktree name." };
			}

			if (extra.length > 0) {
				return { kind: "error", message: "switch takes one worktree name." };
			}

			return { kind: "switch", name };
		}
		case "remove":
		case "rm": {
			const force = rest.includes("--force");
			const names = rest.filter((part) => part !== "--force");

			if (names.length !== 1 || !names[0]) {
				return { kind: "error", message: "remove needs one worktree name." };
			}

			return { kind: "remove", name: names[0], force };
		}
		case "help":
			return { kind: "error", message: HELP };
		default:
			return { kind: "error", message: `Unknown worktree command "${verb}".\n${HELP}` };
	}
}

export function formatWorktreeList(worktrees: ReadonlyArray<WorktreeInfo>): string {
	if (worktrees.length === 0) {
		return "No worktrees.";
	}

	return worktrees
		.map((worktree, index) => {
			const marker = index === 0 ? "*" : " ";
			const label =
				worktree.branch ?? (worktree.detached ? "detached" : (worktree.head?.slice(0, 7) ?? "unknown"));
			const flags = [worktree.prunable ? "prunable" : "", worktree.locked ? "locked" : ""].filter(Boolean);
			const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
			return `${marker} ${worktree.path} [${label}]${suffix}`;
		})
		.join("\n");
}

export function formatCreateResult(name: string, result: WorktreeCreateResult): string {
	if (result.created) {
		return `Created worktree "${name}" at ${result.path} on branch ${result.branch}.`;
	}

	return `Worktree "${name}" already exists at ${result.path} on branch ${result.branch}.`;
}

export function formatRemoveResult(name: string, result: WorktreeRemoveResult): string {
	const branch = result.branch ? ` Branch ${result.branch} was kept.` : "";
	return `Removed worktree "${name}" at ${result.path}.${branch}`;
}

export function forkSessionIntoWorktree(options: {
	sourceSessionFile: string;
	worktreePath: string;
	sessionDir?: string;
}): string {
	try {
		const manager = SessionManager.forkFrom(options.sourceSessionFile, options.worktreePath, options.sessionDir);
		const sessionFile = manager.getSessionFile();

		if (!sessionFile) {
			throw new Error("Pi did not allocate a session file for the worktree.");
		}

		return sessionFile;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not fork the current session into the worktree: ${detail}`);
	}
}

function pathKey(value: string): string {
	try {
		return realpathSync(value);
	} catch {
		return resolve(value);
	}
}

function resolveForkSessionDir(ctx: ExtensionCommandContext, repoRoot: string): string {
	const sessionDir = ctx.sessionManager.getSessionDir();
	const agentDir = getAgentDir();
	const defaultDir = defaultSessionDir(ctx.cwd, agentDir);

	if (resolve(sessionDir) !== resolve(defaultDir)) {
		return sessionDir;
	}

	return defaultSessionDir(repoRoot, agentDir);
}

async function switchToWorktree(ctx: ExtensionCommandContext, name: string): Promise<void> {
	await ctx.waitForIdle();

	const sourceSessionFile = ctx.sessionManager.getSessionFile();

	if (!sourceSessionFile || !existsSync(sourceSessionFile)) {
		throw new Error(
			"Switching worktrees requires a saved session. Send a message first and do not use --no-session.",
		);
	}

	const worktree = await findWorktree(ctx.cwd, name);

	if (pathKey(ctx.cwd) === pathKey(worktree.path)) {
		ctx.ui.notify(`Already in worktree "${name}" at ${worktree.path}.`, "info");
		return;
	}

	const repository = await resolveRepository(ctx.cwd);
	const sessionDir = resolveForkSessionDir(ctx, repository.root);
	const forkFile = forkSessionIntoWorktree({
		sourceSessionFile,
		worktreePath: worktree.path,
		sessionDir,
	});
	const result = await ctx.switchSession(forkFile, {
		withSession: async (replacementCtx) => {
			replacementCtx.ui.notify(`Switched to worktree "${name}" at ${worktree.path}.`, "info");
		},
	});

	if (result.cancelled) {
		rmSync(forkFile, { force: true });
		ctx.ui.notify("Worktree switch cancelled.", "warning");
	}
}

async function runCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
	const command = parseWorktreeCommand(args);

	try {
		switch (command.kind) {
			case "list": {
				const worktrees = await listWorktrees(ctx.cwd);
				ctx.ui.notify(formatWorktreeList(worktrees), "info");
				return;
			}
			case "create": {
				const result = await ensureWorktree(ctx.cwd, command.name, command.base);
				ctx.ui.notify(formatCreateResult(command.name, result), "info");
				return;
			}
			case "switch": {
				await switchToWorktree(ctx, command.name);
				return;
			}
			case "remove": {
				const result = await removeWorktree(ctx.cwd, command.name, { force: command.force });
				ctx.ui.notify(formatRemoveResult(command.name, result), "info");
				return;
			}
			case "error":
				ctx.ui.notify(command.message, "error");
				return;
		}
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

export function registerWorktreeCommand(pi: ExtensionAPI): void {
	pi.registerCommand("worktree", {
		description:
			"List, create, switch to, or remove git worktrees. Usage: /worktree [list|add <name> [base]|switch <name>|remove <name> [--force]]",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trim();
			return WORKTREE_COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(trimmed));
		},
		handler: async (args, ctx) => {
			await runCommand(pi, args, ctx);
		},
	});
}

export const __test__ = {
	forkSessionIntoWorktree,
	formatCreateResult,
	formatRemoveResult,
	formatWorktreeList,
	parseWorktreeCommand,
};
