import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const WORKTREE_DIR = ".pi/worktree";
const INFO_EXCLUDE_ENTRY = ".pi/worktree/";
const GIT_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

export interface WorktreeInfo {
	path: string;
	head?: string;
	branch?: string;
	detached: boolean;
	bare: boolean;
	locked?: string;
	prunable?: string;
}

export interface WorktreeCreateResult {
	path: string;
	branch: string;
	created: boolean;
}

export interface WorktreeRemoveResult {
	path: string;
	branch?: string;
}

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

interface RepositoryInfo {
	root: string;
	commonDir: string;
}

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };

	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_PREFIX",
	]) {
		delete env[key];
	}

	return env;
}

async function runGit(cwd: string, args: string[]): Promise<GitResult> {
	try {
		const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
			env: gitEnv(),
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: GIT_MAX_BUFFER,
		});
		return { code: 0, stdout: String(stdout), stderr: String(stderr) };
	} catch (error) {
		const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
		return {
			code: typeof failure.code === "number" ? failure.code : 1,
			stdout: failure.stdout ?? "",
			stderr: failure.stderr ?? failure.message ?? String(error),
		};
	}
}

function gitFailure(action: string, result: GitResult): Error {
	const detail = (result.stderr || result.stdout).trim();
	return new Error(detail ? `${action}: ${detail}` : action);
}

export function validateWorktreeName(value: string): string {
	const name = value.trim();

	if (!name) {
		throw new Error("Worktree name is required.");
	}

	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
		throw new Error(
			`Invalid worktree name "${name}". Use letters, digits, dots, underscores, or hyphens, starting with a letter or digit.`,
		);
	}

	return name;
}

export function worktreeLocation(repoRoot: string, name: string): string {
	return join(resolve(repoRoot), WORKTREE_DIR, validateWorktreeName(name));
}

export async function resolveRepository(cwd: string): Promise<RepositoryInfo> {
	const result = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]);

	if (result.code !== 0) {
		throw gitFailure(`Not inside a git repository: ${cwd}`, result);
	}

	const [commonLine, topLine] = result.stdout
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim());

	if (!commonLine || !topLine) {
		throw new Error(`Not inside a git repository: ${cwd}`);
	}

	const commonDir = resolve(commonLine);
	const topLevel = resolve(topLine);
	const root = basename(commonDir) === ".git" ? dirname(commonDir) : topLevel;

	return { root, commonDir };
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
	const result = await runGit(cwd, ["worktree", "list", "--porcelain"]);

	if (result.code !== 0) {
		throw gitFailure("Could not list worktrees", result);
	}

	const worktrees: WorktreeInfo[] = [];
	let current: WorktreeInfo | undefined;

	for (const line of result.stdout.split(/\r?\n/)) {
		if (!line.trim()) {
			if (current) {
				worktrees.push(current);
				current = undefined;
			}
			continue;
		}

		if (line.startsWith("worktree ")) {
			if (current) {
				worktrees.push(current);
			}
			current = {
				path: resolve(line.slice("worktree ".length).trim()),
				detached: false,
				bare: false,
			};
			continue;
		}

		if (!current) {
			continue;
		}

		if (line.startsWith("HEAD ")) {
			current.head = line.slice("HEAD ".length).trim();
		} else if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length).trim();
			current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		} else if (line === "detached") {
			current.detached = true;
		} else if (line === "bare") {
			current.bare = true;
		} else if (line.startsWith("locked")) {
			current.locked = line.slice("locked".length).trim();
		} else if (line.startsWith("prunable")) {
			current.prunable = line.slice("prunable".length).trim();
		}
	}

	if (current) {
		worktrees.push(current);
	}

	return worktrees;
}

async function branchExists(repoRoot: string, name: string): Promise<boolean> {
	const result = await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
	return result.code === 0;
}

async function ensureInfoExclude(commonDir: string): Promise<void> {
	const infoDir = join(commonDir, "info");
	const excludePath = join(infoDir, "exclude");

	try {
		await mkdir(infoDir, { recursive: true });
		const current = await readFile(excludePath, "utf8").catch(() => "");
		const present = current
			.split(/\r?\n/)
			.map((line) => line.trim())
			.includes(INFO_EXCLUDE_ENTRY);

		if (present) {
			return;
		}

		const prefix = current.length === 0 || current.endsWith("\n") ? current : `${current}\n`;
		await writeFile(excludePath, `${prefix}${INFO_EXCLUDE_ENTRY}\n`, "utf8");
	} catch {
		// Worktree creation is still valid when git metadata cannot be updated.
	}
}

export async function findWorktree(cwd: string, name: string): Promise<WorktreeInfo> {
	const worktreeName = validateWorktreeName(name);
	const repository = await resolveRepository(cwd);
	const target = worktreeLocation(repository.root, worktreeName);
	const list = await listWorktrees(cwd);
	const found = findWorktreeInList(list, target, worktreeName);

	if (!found) {
		throw new Error(`No worktree named "${worktreeName}".`);
	}

	return found;
}

function findWorktreeInList(
	worktrees: ReadonlyArray<WorktreeInfo>,
	target: string,
	name: string,
): WorktreeInfo | undefined {
	return (
		worktrees.find((worktree) => samePath(worktree.path, target)) ??
		worktrees.find((worktree) => worktree.branch === name) ??
		worktrees.find((worktree) => basename(worktree.path) === name)
	);
}

export async function ensureWorktree(cwd: string, name: string, baseRef?: string): Promise<WorktreeCreateResult> {
	const worktreeName = validateWorktreeName(name);
	const repository = await resolveRepository(cwd);
	const target = worktreeLocation(repository.root, worktreeName);
	const existingList = await listWorktrees(cwd);
	const existing =
		existingList.find((worktree) => samePath(worktree.path, target)) ??
		existingList.find((worktree) => worktree.branch === worktreeName);

	if (existing) {
		return { path: existing.path, branch: existing.branch ?? worktreeName, created: false };
	}

	if (existsSync(target)) {
		throw new Error(`Worktree path exists but is not registered: ${target}`);
	}

	const useExistingBranch = await branchExists(repository.root, worktreeName);
	let args: string[];

	if (useExistingBranch) {
		args = ["worktree", "add", target, worktreeName];
	} else {
		let base = baseRef?.trim();

		if (!base) {
			const head = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);

			if (head.code !== 0) {
				throw gitFailure("Cannot determine HEAD for the new worktree. Pass a base ref.", head);
			}

			base = head.stdout.trim();
		}

		args = ["worktree", "add", "-b", worktreeName, target, base];
	}

	await mkdir(dirname(target), { recursive: true });
	const added = await runGit(repository.root, args);

	if (added.code !== 0) {
		throw gitFailure(`Could not create worktree "${worktreeName}"`, added);
	}

	await ensureInfoExclude(repository.commonDir);

	return { path: target, branch: worktreeName, created: true };
}

export async function removeWorktree(
	cwd: string,
	name: string,
	options?: { force?: boolean },
): Promise<WorktreeRemoveResult> {
	const worktreeName = validateWorktreeName(name);
	const repository = await resolveRepository(cwd);
	const list = await listWorktrees(cwd);
	const target = worktreeLocation(repository.root, worktreeName);
	const found = findWorktreeInList(list, target, worktreeName);

	if (!found) {
		throw new Error(`No worktree named "${worktreeName}".`);
	}

	const main = list[0];

	if ((main && samePath(main.path, found.path)) || samePath(repository.root, found.path)) {
		throw new Error("Refusing to remove the main worktree.");
	}

	const args = ["worktree", "remove"];

	if (options?.force) {
		args.push("--force");
	}

	args.push(found.path);

	const removed = await runGit(repository.root, args);

	if (removed.code !== 0) {
		throw gitFailure(`Could not remove worktree "${worktreeName}"`, removed);
	}

	return { path: found.path, branch: found.branch };
}

function samePath(left: string, right: string): boolean {
	const resolvedLeft = resolve(left);
	const resolvedRight = resolve(right);

	if (resolvedLeft === resolvedRight) {
		return true;
	}

	try {
		return realpathSync(resolvedLeft) === realpathSync(resolvedRight);
	} catch {
		return false;
	}
}
