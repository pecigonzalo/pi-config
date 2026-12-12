import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addMemory,
	deleteMemory,
	deriveDescription,
	duplicatePairs,
	findProjectRoot,
	indexPath,
	isInside,
	readIndex,
	readMemory,
	renderIndex,
	similarity,
	slugify,
	updateMemory,
	type MemoryEntry,
} from "../src/store";

let root = "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-memory-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function entry(id: string, title: string, description: string): MemoryEntry {
	return { id, title, description, type: "feedback", modified: new Date(0).toISOString(), bytes: 10 };
}

describe("slugify", () => {
	it("lowercases and hyphenates", () => {
		expect(slugify("No measurements in code comments")).toBe("no-measurements-in-code-comments");
	});

	it("drops trailing separators", () => {
		expect(slugify("Market types (exchange)")).toBe("market-types-exchange");
	});

	it("rejects a title without letters or digits", () => {
		expect(() => slugify("---")).toThrow("does not produce an id");
	});
});

describe("index", () => {
	it("round trips entries", async () => {
		const entries = [entry("market-types", "Market types", "support 24/7 and session markets")];
		await writeFile(indexPath(root), renderIndex(entries));

		const parsed = await readIndex(root);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.id).toBe("market-types");
		expect(parsed[0]?.title).toBe("Market types");
		expect(parsed[0]?.description).toBe("support 24/7 and session markets");
		expect(parsed[0]?.type).toBe("feedback");
	});

	it("parses a legacy line without a type", async () => {
		await writeFile(indexPath(root), "- [Market types](market-types.md) — support 24/7 and session markets\n");

		const parsed = await readIndex(root);
		expect(parsed[0]?.type).toBe("project");
		expect(parsed[0]?.description).toBe("support 24/7 and session markets");
	});
});

describe("mutations", () => {
	it("adds, reads, updates, and deletes", async () => {
		const added = await addMemory(root, {
			title: "No measurements in code comments",
			description: "numbers go in docs/performance.md",
			body: "Do not put measured figures in comments.\n\nWhy: they go stale.",
			type: "feedback",
		});

		expect(added.entry?.id).toBe("no-measurements-in-code-comments");
		expect((await readIndex(root))[0]?.bytes).toBeGreaterThan(0);

		const read = await readMemory(root, "no-measurements-in-code-comments");
		expect(read.body).toContain("they go stale");

		const updated = await updateMemory(root, {
			id: "no-measurements-in-code-comments",
			description: "numbers go in docs/performance.md, dated",
		});
		expect(updated.entry?.description).toContain("dated");
		expect(updated.entries[0]?.bytes).toBe(read.entry.bytes);

		const removed = await deleteMemory(root, "no-measurements-in-code-comments");
		expect(removed.removed?.id).toBe("no-measurements-in-code-comments");
		expect(await readIndex(root)).toHaveLength(0);
	});

	it("rejects a duplicate title", async () => {
		const input = {
			title: "Market types",
			description: "support 24/7 and session markets",
			body: "Body.",
			type: "project" as const,
		};

		await addMemory(root, input);
		await expect(addMemory(root, input)).rejects.toThrow('A memory with id "market-types" exists');
	});

	it("rejects a similar title unless allowDuplicate is set", async () => {
		await addMemory(root, {
			title: "No measurements in code comments",
			description: "numbers go in docs",
			body: "Body.",
			type: "feedback",
		});

		await expect(
			addMemory(root, {
				title: "No measurements in code comments please",
				description: "numbers go in docs",
				body: "Body.",
				type: "feedback",
			}),
		).rejects.toThrow("already covers this");

		const forced = await addMemory(root, {
			title: "No measurements in code comments please",
			description: "numbers go in docs",
			body: "Body.",
			type: "feedback",
			allowDuplicate: true,
		});

		expect(forced.warnings[0]).toContain("Similar to");
	});

	it("reports duplicates as pairs", async () => {
		await writeFile(
			indexPath(root),
			renderIndex([
				entry("a", "Writing style", "plain technical english active voice"),
				entry("b", "Writing style", "plain technical english active voice"),
				entry("c", "Market types", "support session markets"),
			]),
		);

		const pairs = duplicatePairs(await readIndex(root));
		expect(pairs).toHaveLength(1);
		expect([pairs[0]?.a.id, pairs[0]?.b.id]).toEqual(["a", "b"]);
	});

	it("rejects an add that exceeds the index line limit", async () => {
		const entries = Array.from({ length: 200 }, (_, index) =>
			entry(`entry-${index}`, `Entry ${index}`, "description"),
		);
		await writeFile(indexPath(root), renderIndex(entries));

		await expect(
			addMemory(root, {
				title: "One more",
				description: "description",
				body: "Body.",
				type: "project",
				allowDuplicate: true,
			}),
		).rejects.toThrow("limit 200");
	});

	it("fails on a missing id", async () => {
		await expect(deleteMemory(root, "nope")).rejects.toThrow('No memory "nope"');
	});
});

describe("similarity", () => {
	it("scores near-identical text high", () => {
		expect(similarity("No measurements in code comments", "No measurements in code comments")).toBe(1);
	});

	it("scores unrelated text low", () => {
		expect(similarity("No measurements in code comments", "Market types session schedule")).toBeLessThan(0.2);
	});
});

describe("paths", () => {
	it("blocks targets inside the store", () => {
		expect(isInside(root, join(root, "MEMORY.md"))).toBe(true);
		expect(isInside(root, join(root, "..", "other", "MEMORY.md"))).toBe(false);
		expect(isInside(root, root)).toBe(true);
	});

	it("finds the git root", async () => {
		const nested = join(root, "packages", "web");
		await writeFile(indexPath(root), "");
		const { mkdir } = await import("node:fs/promises");
		await mkdir(join(root, ".git"), { recursive: true });
		await mkdir(nested, { recursive: true });

		expect(findProjectRoot(nested)).toBe(root);
	});
});

describe("deriveDescription", () => {
	it("takes the first sentence and skips the why paragraph", () => {
		const body = "# Title\n\nDo not put measured figures in comments. Put them in docs.\n\nWhy: they go stale.";
		expect(deriveDescription(body)).toBe("Do not put measured figures in comments.");
	});
});
