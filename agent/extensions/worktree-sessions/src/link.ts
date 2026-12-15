import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readlink, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

export type SessionLinkPlan = { kind: "skip"; reason: string } | { kind: "link"; linkDir: string; targetDir: string };

export type LinkOutcome =
	| { action: "unchanged" }
	| { action: "linked" }
	| { action: "migrated"; moved: string[] }
	| { action: "relinked"; previousTarget: string }
	| { action: "warning"; message: string };

export function parseGitCommonDir(stdout: string): string | undefined {
	const line = stdout
		.trim()
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find(Boolean);

	return line ? resolve(line) : undefined;
}

export function encodeSessionDirName(cwd: string): string {
	return `--${resolve(cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
}

export function defaultSessionDir(cwd: string, agentDir: string): string {
	return join(resolve(agentDir), "sessions", encodeSessionDirName(cwd));
}

export function planSessionLink(options: {
	cwd: string;
	sessionDir: string;
	agentDir: string;
	commonDir: string;
}): SessionLinkPlan {
	const sessionDir = options.sessionDir.trim();

	if (!sessionDir) {
		return { kind: "skip", reason: "ephemeral session" };
	}

	const linkDir = resolve(sessionDir);

	if (linkDir !== resolve(defaultSessionDir(options.cwd, options.agentDir))) {
		return { kind: "skip", reason: "custom session directory" };
	}

	if (basename(options.commonDir) !== ".git") {
		return { kind: "skip", reason: "repository does not use a shared .git directory" };
	}

	const targetDir = defaultSessionDir(dirname(options.commonDir), options.agentDir);

	if (samePath(linkDir, targetDir)) {
		return { kind: "skip", reason: "session directory is already at the repository root" };
	}

	return { kind: "link", linkDir, targetDir };
}

export async function linkSessionDir(linkDir: string, targetDir: string): Promise<LinkOutcome> {
	await mkdir(targetDir, { recursive: true });
	await mkdir(dirname(linkDir), { recursive: true });

	const stats = await lstat(linkDir).catch((error: unknown) => {
		if (isNotFound(error)) {
			return undefined;
		}

		throw error;
	});

	if (!stats) {
		await createLink(linkDir, targetDir);
		return { action: "linked" };
	}

	if (stats.isSymbolicLink()) {
		const rawTarget = await readlink(linkDir);
		const previousTarget = resolve(dirname(linkDir), rawTarget);

		if (samePath(previousTarget, targetDir)) {
			return { action: "unchanged" };
		}

		await unlink(linkDir);
		await createLink(linkDir, targetDir);
		return { action: "relinked", previousTarget };
	}

	if (!stats.isDirectory()) {
		return { action: "warning", message: `Cannot link ${linkDir}: path is not a directory or symlink.` };
	}

	const moved: string[] = [];

	try {
		for (const name of await readdir(linkDir)) {
			const destination = await uniqueDestination(targetDir, name, basename(linkDir));
			await rename(join(linkDir, name), destination);
			moved.push(name);
		}
		await rmdir(linkDir);
		await createLink(linkDir, targetDir);
	} catch (error) {
		return {
			action: "warning",
			message: `Could not migrate session files from ${linkDir}: ${errorMessage(error)}`,
		};
	}

	return { action: "migrated", moved };
}

async function createLink(linkDir: string, targetDir: string): Promise<void> {
	const target = relative(dirname(linkDir), targetDir) || targetDir;
	await symlink(target, linkDir, "dir");
}

async function uniqueDestination(targetDir: string, name: string, suffix: string): Promise<string> {
	let destination = join(targetDir, name);

	if (!(await pathExists(destination))) {
		return destination;
	}

	const extension = extname(name);
	const stem = extension ? name.slice(0, -extension.length) : name;

	for (let index = 1; index < 1000; index += 1) {
		destination = join(targetDir, `${stem}_from-${suffix}_${index}${extension}`);

		if (!(await pathExists(destination))) {
			return destination;
		}
	}

	return join(targetDir, `${stem}_from-${suffix}_${Date.now()}${extension}`);
}

async function pathExists(path: string): Promise<boolean> {
	return lstat(path).then(
		() => true,
		() => false,
	);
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

function isNotFound(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
