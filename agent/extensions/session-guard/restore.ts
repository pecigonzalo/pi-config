/**
 * Restoring a git checkpoint.
 *
 * Restore is intentionally narrow: local changes are pushed onto the stash stack first so
 * nothing is lost, then tracked paths are rewritten from the checkpoint. Untracked and
 * ignored files are not deleted, and tracked paths that the checkpoint never contained
 * keep their current content.
 *
 * Captures are recorded by `checkpoints.ts`; this module only reads them.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Checkpoint } from "./checkpoints";

export interface RestoreResult {
	error?: string;
	/** Stash holding the local changes that existed before the restore. */
	safetyStashRef?: string;
}

interface CommandResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

const SAFETY_STASH_PREFIX = "pi-session-guard safety";

function formatFailure(command: string, result: CommandResult): string {
	const details = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code ?? "unknown"}`;
	return `${command} failed: ${details}`;
}

async function resolveRepoRoot(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
	const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	const root = result.stdout.trim();
	if (result.code !== 0 || root.length === 0) return undefined;
	return root;
}

/** Whether the repository at `cwd` has uncommitted or untracked changes. */
export async function hasLocalChanges(pi: ExtensionAPI, cwd: string): Promise<boolean | undefined> {
	const repoRoot = await resolveRepoRoot(pi, cwd);
	if (!repoRoot) return undefined;
	const status = await pi.exec("git", ["status", "--porcelain"], { cwd: repoRoot });
	if (status.code !== 0) return undefined;
	return status.stdout.trim().length > 0;
}

async function validateRef(pi: ExtensionAPI, repoRoot: string, checkpoint: Checkpoint): Promise<string | undefined> {
	const target = checkpoint.kind === "commit" ? `${checkpoint.ref}^{tree}` : `${checkpoint.ref}^{commit}`;
	const verify = await pi.exec("git", ["rev-parse", "--verify", "--quiet", target], { cwd: repoRoot });
	if (verify.code !== 0 || verify.stdout.trim().length === 0) {
		return `Checkpoint ref ${JSON.stringify(checkpoint.ref)} is missing or invalid.`;
	}

	if (checkpoint.kind === "stash") {
		const parents = await pi.exec("git", ["rev-list", "--parents", "-n", "1", checkpoint.ref], {
			cwd: repoRoot,
		});
		const parentCount = parents.stdout.trim().split(/\s+/).filter(Boolean).length;
		if (parents.code !== 0 || parentCount < 3) {
			return `Checkpoint stash ref ${JSON.stringify(checkpoint.ref)} is invalid.`;
		}
	}

	return undefined;
}

async function stashLocalChanges(
	pi: ExtensionAPI,
	repoRoot: string,
): Promise<{ safetyStashRef?: string; error?: string }> {
	const status = await pi.exec("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repoRoot });
	if (status.code !== 0) {
		return { error: formatFailure("git status --porcelain", status) };
	}
	if (status.stdout.trim().length === 0) return {};

	const stash = await pi.exec(
		"git",
		["stash", "push", "--include-untracked", "--message", `${SAFETY_STASH_PREFIX} ${new Date().toISOString()}`],
		{ cwd: repoRoot },
	);
	if (stash.code !== 0) {
		return { error: formatFailure("git stash push --include-untracked", stash) };
	}
	if (/No local changes to save/i.test(`${stash.stdout}\n${stash.stderr}`)) return {};

	const ref = await pi.exec("git", ["rev-parse", "--verify", "--quiet", "stash@{0}"], { cwd: repoRoot });
	return { safetyStashRef: ref.code === 0 ? ref.stdout.trim() : undefined };
}

/**
 * Rewrite the working tree from `checkpoint`.
 *
 * Returns an error instead of mutating anything when the checkpoint ref is unusable, and
 * reports the safety stash ref when local changes were stashed first.
 */
export async function restoreCheckpoint(pi: ExtensionAPI, cwd: string, checkpoint: Checkpoint): Promise<RestoreResult> {
	const repoRoot = await resolveRepoRoot(pi, cwd);
	if (!repoRoot) return { error: "Not inside a git repository." };

	const invalidRef = await validateRef(pi, repoRoot, checkpoint);
	if (invalidRef) return { error: invalidRef };

	const stashed = await stashLocalChanges(pi, repoRoot);
	if (stashed.error) return { error: stashed.error };
	const safetyStashRef = stashed.safetyStashRef;

	const apply =
		checkpoint.kind === "commit"
			? await pi.exec("git", ["restore", `--source=${checkpoint.ref}`, "--staged", "--worktree", "--", "."], {
					cwd: repoRoot,
				})
			: await pi.exec("git", ["stash", "apply", "--index", checkpoint.ref], { cwd: repoRoot });

	if (apply.code !== 0) {
		const command = checkpoint.kind === "commit" ? "git restore" : `git stash apply ${checkpoint.ref}`;
		return { error: formatFailure(command, apply), safetyStashRef };
	}

	return { safetyStashRef };
}
