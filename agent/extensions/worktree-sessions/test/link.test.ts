import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	defaultSessionDir,
	encodeSessionDirName,
	linkSessionDir,
	parseGitCommonDir,
	planSessionLink,
} from "../src/link";

let root = "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-worktree-sessions-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("encodeSessionDirName", () => {
	it("uses the Pi session directory naming rule", () => {
		expect(encodeSessionDirName("/Users/me/work/repo")).toBe("--Users-me-work-repo--");
	});

	it("replaces colons and backslashes", () => {
		expect(encodeSessionDirName("/tmp/a:b/c\\d")).toBe("--tmp-a-b-c-d--");
	});
});

describe("parseGitCommonDir", () => {
	it("returns the resolved common directory", () => {
		expect(parseGitCommonDir(" /tmp/repo/.git\n")).toBe("/tmp/repo/.git");
	});

	it("ignores empty output", () => {
		expect(parseGitCommonDir(" \n")).toBeUndefined();
	});
});

describe("planSessionLink", () => {
	const agentDir = "/agent";
	const repoRoot = "/work/repo";
	const commonDir = join(repoRoot, ".git");
	const mainSessionDir = defaultSessionDir(repoRoot, agentDir);

	it("links a worktree session directory to the repository root", () => {
		const worktree = "/work/repo/.pi/worktrees/feature";
		const sessionDir = defaultSessionDir(worktree, agentDir);
		const plan = planSessionLink({ cwd: worktree, sessionDir, agentDir, commonDir });

		expect(plan).toEqual({ kind: "link", linkDir: sessionDir, targetDir: mainSessionDir });
	});

	it("links a repository subdirectory session directory to the root", () => {
		const subdir = join(repoRoot, "packages", "web");
		const sessionDir = defaultSessionDir(subdir, agentDir);
		const plan = planSessionLink({ cwd: subdir, sessionDir, agentDir, commonDir });

		expect(plan).toEqual({ kind: "link", linkDir: sessionDir, targetDir: mainSessionDir });
	});

	it("skips a session already in the root session directory", () => {
		const plan = planSessionLink({
			cwd: repoRoot,
			sessionDir: mainSessionDir,
			agentDir,
			commonDir,
		});

		expect(plan.kind).toBe("skip");
	});

	it("skips a custom session directory", () => {
		const plan = planSessionLink({
			cwd: repoRoot,
			sessionDir: "/custom/sessions",
			agentDir,
			commonDir,
		});

		expect(plan.kind).toBe("skip");
	});

	it("skips submodule stores whose common dir is not .git", () => {
		const sessionDir = defaultSessionDir(repoRoot, agentDir);
		const plan = planSessionLink({
			cwd: repoRoot,
			sessionDir,
			agentDir,
			commonDir: join(repoRoot, ".git", "modules", "sub"),
		});

		expect(plan.kind).toBe("skip");
	});

	it("skips ephemeral sessions", () => {
		const plan = planSessionLink({ cwd: repoRoot, sessionDir: "", agentDir, commonDir });
		expect(plan.kind).toBe("skip");
	});
});

describe("linkSessionDir", () => {
	it("creates a relative symlink when the session directory is missing", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const targetDir = join(root, "sessions", "--repo--");

		const outcome = await linkSessionDir(linkDir, targetDir);

		expect(outcome).toEqual({ action: "linked" });
		expect((await lstat(linkDir)).isSymbolicLink()).toBe(true);
		expect(await readlink(linkDir)).toBe("--repo--");
	});

	it("is unchanged when the link already points at the target", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const targetDir = join(root, "sessions", "--repo--");
		await mkdir(linkDir, { recursive: true });
		await mkdir(targetDir, { recursive: true });
		await rm(linkDir, { recursive: true });
		await symlink("--repo--", linkDir, "dir");

		expect(await linkSessionDir(linkDir, targetDir)).toEqual({ action: "unchanged" });
	});

	it("migrates an existing directory and replaces it with the link", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const targetDir = join(root, "sessions", "--repo--");
		await mkdir(join(linkDir, "memory"), { recursive: true });
		await writeFile(join(linkDir, "session.jsonl"), "session");
		await writeFile(join(linkDir, "memory", "MEMORY.md"), "memory");

		const outcome = await linkSessionDir(linkDir, targetDir);

		expect(outcome.action).toBe("migrated");
		expect((await lstat(linkDir)).isSymbolicLink()).toBe(true);
		expect(await readFile(join(linkDir, "session.jsonl"), "utf8")).toBe("session");
		expect(await readFile(join(linkDir, "memory", "MEMORY.md"), "utf8")).toBe("memory");
	});

	it("renames colliding files instead of overwriting them", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const targetDir = join(root, "sessions", "--repo--");
		await mkdir(linkDir, { recursive: true });
		await mkdir(targetDir, { recursive: true });
		await writeFile(join(linkDir, "same.jsonl"), "from worktree");
		await writeFile(join(targetDir, "same.jsonl"), "from repo");

		await linkSessionDir(linkDir, targetDir);

		expect(await readFile(join(targetDir, "same.jsonl"), "utf8")).toBe("from repo");
		expect(await readFile(join(targetDir, `same_from-${basename(linkDir)}_1.jsonl`), "utf8")).toBe("from worktree");
	});

	it("relinks a symlink that points at another directory", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const oldTarget = join(root, "sessions", "--old--");
		const targetDir = join(root, "sessions", "--repo--");
		await mkdir(linkDir, { recursive: true });
		await mkdir(oldTarget, { recursive: true });
		await mkdir(targetDir, { recursive: true });
		await rm(linkDir, { recursive: true });
		await symlink("--old--", linkDir, "dir");

		const outcome = await linkSessionDir(linkDir, targetDir);

		expect(outcome.action).toBe("relinked");
		expect(await readlink(linkDir)).toBe("--repo--");
	});

	it("warns when the link path is a regular file", async () => {
		const linkDir = join(root, "sessions", "--worktree--");
		const targetDir = join(root, "sessions", "--repo--");
		await mkdir(join(root, "sessions"), { recursive: true });
		await writeFile(linkDir, "not a directory");

		const outcome = await linkSessionDir(linkDir, targetDir);

		expect(outcome.action).toBe("warning");
	});
});
