import { describe, expect, it } from "bun:test";
import { formatListLines, parseMemoryCommand, resolveEntry } from "../src/commands";
import type { MemoryEntry } from "../src/store";
import { memoryPathFromToolCall } from "../main";

describe("parseMemoryCommand", () => {
	it("defaults to browse", () => {
		expect(parseMemoryCommand("")).toEqual({ kind: "browse" });
	});

	it("parses list and add", () => {
		expect(parseMemoryCommand("list")).toEqual({ kind: "list" });
		expect(parseMemoryCommand("add")).toEqual({ kind: "add" });
	});

	it("parses ids", () => {
		expect(parseMemoryCommand("delete market-types")).toEqual({ kind: "delete", target: "market-types" });
		expect(parseMemoryCommand("show  market-types ")).toEqual({ kind: "show", target: "market-types" });
		expect(parseMemoryCommand("edit market types")).toEqual({ kind: "edit", target: "market types" });
	});

	it("rejects an unknown verb", () => {
		expect(parseMemoryCommand("frobnicate").kind).toBe("error");
	});

	it("rejects a missing id", () => {
		expect(parseMemoryCommand("show").kind).toBe("error");
	});
});

describe("resolveEntry", () => {
	const entries: MemoryEntry[] = [
		{
			id: "market-types",
			title: "Market types",
			description: "24/7 and session markets",
			type: "project",
			modified: "",
			bytes: 1,
		},
		{
			id: "all-teams",
			title: "All business teams",
			description: "ask the user",
			type: "user",
			modified: "",
			bytes: 1,
		},
		{ id: "flows", title: "Business flows", description: "Google Doc", type: "reference", modified: "", bytes: 1 },
	];

	it("resolves an exact id or title", () => {
		const byId = resolveEntry(entries, "market-types");
		const byTitle = resolveEntry(entries, "Market types");

		expect(byId.ok && byId.entry.id).toBe("market-types");
		expect(byTitle.ok && byTitle.entry.id).toBe("market-types");
	});

	it("rejects a tag and names the ids", () => {
		const resolution = resolveEntry(entries, "project");

		expect(resolution.ok).toBe(false);
		expect(resolution.ok ? "" : resolution.message).toContain("is a tag, not an id");
		expect(resolution.ok ? "" : resolution.message).toContain("market-types");
	});

	it("rejects a number", () => {
		const resolution = resolveEntry(entries, "1");

		expect(resolution.ok).toBe(false);
	});

	it("resolves a unique substring", () => {
		const resolution = resolveEntry(entries, "flows");
		expect(resolution.ok && resolution.entry.id).toBe("flows");
	});

	it("reports known ids for an unknown target", () => {
		const resolution = resolveEntry(entries, "nope");
		expect(resolution.ok ? "" : resolution.message).toContain("market-types");
	});
});

describe("formatListLines", () => {
	it("renders one compact line with the id first and the tag in parentheses", () => {
		const lines = formatListLines([
			{
				id: "market-types",
				title: "Market types",
				description: "24/7 and session markets",
				type: "project",
				modified: "",
				bytes: 1,
			},
		]);

		expect(lines).toEqual(["- market-types (project) · 24/7 and session markets"]);
	});

	it("handles an empty store", () => {
		expect(formatListLines([])).toEqual(["no memories yet"]);
	});
});

describe("memoryPathFromToolCall", () => {
	it("ignores tools other than write and edit", () => {
		expect(memoryPathFromToolCall("bash", { path: "/tmp/MEMORY.md" })).toBeUndefined();
		expect(memoryPathFromToolCall("read", { path: "/tmp/MEMORY.md" })).toBeUndefined();
	});

	it("returns the path for write and edit", () => {
		expect(memoryPathFromToolCall("write", { path: "/tmp/MEMORY.md" })).toBe("/tmp/MEMORY.md");
		expect(memoryPathFromToolCall("edit", { path: "/tmp/x.md" })).toBe("/tmp/x.md");
	});

	it("ignores a malformed input", () => {
		expect(memoryPathFromToolCall("write", {})).toBeUndefined();
		expect(memoryPathFromToolCall("write", null)).toBeUndefined();
	});
});
