import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureWorktree,
	listWorktrees,
	removeWorktree,
	resolveRepository,
	validateWorktreeName,
	worktreeLocation,
} from "../src/worktree";

let repo = "";

function git(cwd: string, args: string[]): string {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Pi Test",
		GIT_AUTHOR_EMAIL: "pi-test@example.com",
		GIT_COMMITTER_NAME: "Pi Test",
		GIT_COMMITTER_EMAIL: "pi-test@example.com",
	};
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
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

beforeEach(async () => {
	repo = await realpath(await mkdtemp(join(tmpdir(), "pi-worktree-shared-")));
	git(repo, ["init", "-q", "-b", "main"]);
	git(repo, ["config", "user.name", "Pi Test"]);
	git(repo, ["config", "user.email", "pi-test@example.com"]);
	await writeFile(join(repo, "README.md"), "test\n");
	git(repo, ["add", "README.md"]);
	git(repo, ["commit", "-q", "-m", "init"]);
});

afterEach(async () => {
	await rm(repo, { recursive: true, force: true });
});

describe("validateWorktreeName", () => {
	it("accepts simple names", () => {
		expect(validateWorktreeName(" feature-1 ")).toBe("feature-1");
	});

	it("rejects paths and separators", () => {
		expect(() => validateWorktreeName("../escape")).toThrow("Invalid worktree name");
		expect(() => validateWorktreeName("")).toThrow("required");
	});
});

describe("worktree operations", () => {
	it("resolves the main repository root from a subdirectory", async () => {
		const subdir = join(repo, "packages", "web");
		await mkdir(subdir, { recursive: true });
		expect((await resolveRepository(subdir)).root).toBe(repo);
	});

	it("creates a worktree under .pi/worktree and reuses it", async () => {
		const first = await ensureWorktree(repo, "feature");
		const expected = worktreeLocation(repo, "feature");

		expect(first).toEqual({ path: expected, branch: "feature", created: true });
		expect(await readFile(join(expected, "README.md"), "utf8")).toBe("test\n");
		expect(git(repo, ["branch", "--show-current"])).toBe("main");
		expect(git(expected, ["branch", "--show-current"])).toBe("feature");
		expect(await readFile(join(repo, ".git", "info", "exclude"), "utf8")).toContain(".pi/worktree/");

		const second = await ensureWorktree(repo, "feature");
		expect(second).toEqual({ path: expected, branch: "feature", created: false });
	});

	it("uses an existing branch when present", async () => {
		git(repo, ["branch", "existing"]);

		const result = await ensureWorktree(repo, "existing");

		expect(result.created).toBe(true);
		expect(git(result.path, ["branch", "--show-current"])).toBe("existing");
	});

	it("lists and removes a linked worktree while keeping its branch", async () => {
		const created = await ensureWorktree(repo, "feature");
		const list = await listWorktrees(repo);

		expect(list.some((worktree) => worktree.path === created.path && worktree.branch === "feature")).toBe(true);

		const removed = await removeWorktree(repo, "feature");
		expect(removed).toEqual({ path: created.path, branch: "feature" });
		expect(git(repo, ["branch", "--list", "feature"])).toContain("feature");
		expect((await listWorktrees(repo)).some((worktree) => worktree.branch === "feature")).toBe(false);
	});

	it("refuses to remove the main worktree", async () => {
		await expect(removeWorktree(repo, "main")).rejects.toThrow("Refusing to remove the main worktree");
	});
});
