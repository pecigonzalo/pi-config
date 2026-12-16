import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	forkSessionIntoWorktree,
	formatCreateResult,
	formatRemoveResult,
	formatWorktreeList,
	parseWorktreeCommand,
} from "../src/commands";

let temp = "";

beforeEach(async () => {
	temp = await realpath(await mkdtemp(join(tmpdir(), "pi-worktree-command-")));
});

afterEach(async () => {
	await rm(temp, { recursive: true, force: true });
});

describe("parseWorktreeCommand", () => {
	it("lists when no arguments are given", () => {
		expect(parseWorktreeCommand("")).toEqual({ kind: "list" });
		expect(parseWorktreeCommand("list")).toEqual({ kind: "list" });
	});

	it("parses create with an optional base", () => {
		expect(parseWorktreeCommand("add feature")).toEqual({ kind: "create", name: "feature" });
		expect(parseWorktreeCommand("create feature origin/main")).toEqual({
			kind: "create",
			name: "feature",
			base: "origin/main",
		});
	});

	it("parses switch aliases", () => {
		expect(parseWorktreeCommand("switch feature")).toEqual({ kind: "switch", name: "feature" });
		expect(parseWorktreeCommand("enter feature")).toEqual({ kind: "switch", name: "feature" });
		expect(parseWorktreeCommand("checkout feature")).toEqual({ kind: "switch", name: "feature" });
	});

	it("parses remove with force", () => {
		expect(parseWorktreeCommand("remove feature")).toEqual({ kind: "remove", name: "feature", force: false });
		expect(parseWorktreeCommand("rm feature --force")).toEqual({ kind: "remove", name: "feature", force: true });
	});

	it("rejects incomplete or unknown commands", () => {
		expect(parseWorktreeCommand("add").kind).toBe("error");
		expect(parseWorktreeCommand("switch").kind).toBe("error");
		expect(parseWorktreeCommand("remove").kind).toBe("error");
		expect(parseWorktreeCommand("frobnicate").kind).toBe("error");
	});
});

describe("formatting", () => {
	it("marks the main worktree and shows branch and flags", () => {
		const text = formatWorktreeList([
			{ path: "/repo", head: "abcdef1", branch: "main", detached: false, bare: false },
			{ path: "/repo/.pi/worktree/feature", head: "1234567", branch: "feature", detached: false, bare: false },
			{ path: "/repo/.pi/worktree/old", detached: true, bare: false, prunable: "gone" },
		]);

		expect(text).toContain("* /repo [main]");
		expect(text).toContain("  /repo/.pi/worktree/feature [feature]");
		expect(text).toContain("  /repo/.pi/worktree/old [detached] (prunable)");
	});

	it("reports created and existing worktrees", () => {
		expect(
			formatCreateResult("feature", { path: "/repo/.pi/worktree/feature", branch: "feature", created: true }),
		).toContain("Created worktree");
		expect(
			formatCreateResult("feature", { path: "/repo/.pi/worktree/feature", branch: "feature", created: false }),
		).toContain("already exists");
		expect(formatRemoveResult("feature", { path: "/repo/.pi/worktree/feature", branch: "feature" })).toContain(
			"Branch feature was kept",
		);
	});
});

describe("forkSessionIntoWorktree", () => {
	it("creates a parented session with the worktree as its cwd", async () => {
		const sourceFile = join(temp, "source.jsonl");
		const worktreePath = join(temp, "worktree");
		const sessionDir = join(temp, "sessions");
		const timestamp = new Date().toISOString();
		await writeFile(
			sourceFile,
			`${[
				JSON.stringify({ type: "session", version: 3, id: "source-session", timestamp, cwd: temp }),
				JSON.stringify({
					type: "message",
					id: "message-1",
					parentId: null,
					timestamp,
					message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
				}),
			].join("\n")}\n`,
		);

		const forkedFile = forkSessionIntoWorktree({ sourceSessionFile: sourceFile, worktreePath, sessionDir });
		const header = JSON.parse((await readFile(forkedFile, "utf8")).split("\n")[0] ?? "{}");

		expect(dirname(forkedFile)).toBe(sessionDir);
		expect(header.cwd).toBe(worktreePath);
		expect(header.parentSession).toBe(sourceFile);
		expect(header.id).not.toBe("source-session");
	});
});
