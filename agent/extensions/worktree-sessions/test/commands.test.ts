import { describe, expect, it } from "bun:test";
import { formatCreateResult, formatRemoveResult, formatWorktreeList, parseWorktreeCommand } from "../src/commands";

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

	it("parses remove with force", () => {
		expect(parseWorktreeCommand("remove feature")).toEqual({ kind: "remove", name: "feature", force: false });
		expect(parseWorktreeCommand("rm feature --force")).toEqual({ kind: "remove", name: "feature", force: true });
	});

	it("rejects incomplete or unknown commands", () => {
		expect(parseWorktreeCommand("add").kind).toBe("error");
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
