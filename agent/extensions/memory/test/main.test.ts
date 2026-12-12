import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import memoryExtension from "../main";
import { renderMemorySection } from "../src/prompt";
import { memoryCallSummary, memoryQueryCallSummary } from "../src/presenters";
import type { MemoryEntry } from "../src/store";

describe("registration", () => {
	it("registers both tools, the command, the guard, and the renderer", () => {
		const tools: string[] = [];
		const commands: string[] = [];
		const events: string[] = [];
		const renderers: string[] = [];

		const pi = {
			on: (event: string) => {
				events.push(event);
			},
			registerTool: (tool: { name: string }) => {
				tools.push(tool.name);
			},
			registerCommand: (name: string) => {
				commands.push(name);
			},
			registerEntryRenderer: (type: string) => {
				renderers.push(type);
			},
		} as unknown as ExtensionAPI;

		memoryExtension(pi);

		expect(tools).toEqual(["memory", "memory_query"]);
		expect(commands).toEqual(["memory"]);
		expect(renderers).toEqual(["memory-view"]);
		expect(events).toEqual(["before_agent_start", "tool_call"]);
	});
});

describe("call summaries", () => {
	it("summarises memory mutations", () => {
		expect(memoryCallSummary({ action: "add", title: "Market types" })).toBe('add "Market types"');
		expect(memoryCallSummary({ action: "update", id: "market-types", body: "text" })).toBe(
			"update market-types (body)",
		);
		expect(memoryCallSummary({ action: "delete", id: "market-types" })).toBe("delete market-types");
	});

	it("summarises memory queries", () => {
		expect(memoryQueryCallSummary({ action: "list" })).toBe("list");
		expect(memoryQueryCallSummary({ action: "list", duplicates: true })).toBe("list (duplicates)");
		expect(memoryQueryCallSummary({ action: "read", id: "market-types" })).toBe("read market-types");
	});
});

describe("renderMemorySection", () => {
	const entry: MemoryEntry = {
		id: "market-types",
		title: "Market types",
		description: "support 24/7 and session markets",
		type: "project",
		modified: new Date(0).toISOString(),
		bytes: 10,
	};

	it("stays silent for an empty store", () => {
		expect(renderMemorySection([])).toBeUndefined();
	});

	it("renders the index and the read hint", () => {
		const section = renderMemorySection([entry]);

		expect(section).toContain("- [project] [Market types](market-types.md) · support 24/7 and session markets");
		expect(section).toContain("memory_query");
	});
});
