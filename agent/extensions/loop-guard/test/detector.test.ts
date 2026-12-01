import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import loopGuard from "../index.ts";
import { ToolCycleDetector, toolSignature } from "../src/detector.ts";

type EventHandler = (...args: unknown[]) => unknown;

function createExtensionHandlers(): Map<string, EventHandler> {
	const handlers = new Map<string, EventHandler>();
	const fakePi = {
		on: (event: string, handler: unknown) => handlers.set(event, handler as EventHandler),
		registerCommand: () => undefined,
	} as unknown as ExtensionAPI;

	loopGuard(fakePi);
	return handlers;
}

function invokeEvent(handlers: Map<string, EventHandler>, name: string, event: unknown, ctx: unknown): unknown {
	const handler = handlers.get(name);
	if (!handler) throw new Error(`Missing handler for ${name}`);
	return handler(event, ctx);
}

function createContext(choice?: string, hasUI = true) {
	const state = { aborted: false, notifications: [] as string[], prompts: [] as string[] };
	const ctx = {
		hasUI,
		ui: {
			notify: (message: string) => state.notifications.push(message),
			select: (title: string, options: string[]) => {
				state.prompts.push(title);
				return Promise.resolve(choice ?? options[options.length - 1]);
			},
		},
		abort: () => {
			state.aborted = true;
		},
	};
	return { ctx, state };
}

describe("toolSignature", () => {
	test("normalizes object key order and does not retain raw arguments", () => {
		const first = toolSignature("bash", { command: "git status", options: { z: 1, a: 2 } });
		const second = toolSignature("bash", { options: { a: 2, z: 1 }, command: "git status" });

		expect(first).toBe(second);
		expect(first).not.toContain("git status");
	});
});

describe("ToolCycleDetector", () => {
	test("detects three identical calls, but not earlier", () => {
		const detector = new ToolCycleDetector();
		const input = { command: "pytest tests/test_model.py -q" };

		expect(detector.record("bash", input)).toBeUndefined();
		expect(detector.record("bash", input)).toBeUndefined();
		const cycle = detector.record("bash", input);
		expect(cycle).toMatchObject({ period: 1, repeats: 3, tools: ["bash"] });
		expect(cycle?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
	});

	test("detects alternating inverse edits like the reported session", () => {
		const detector = new ToolCycleDetector();
		const editA = { path: "test_model.py", oldText: "revision_named", newText: "revision_parent" };
		const editB = { path: "test_model.py", oldText: "revision_parent", newText: "revision_named" };

		for (let repeat = 0; repeat < 2; repeat++) {
			expect(detector.record("edit", editA)).toBeUndefined();
			expect(detector.record("edit", editB)).toBeUndefined();
		}

		expect(detector.record("edit", editA)).toBeUndefined();
		const cycle = detector.record("edit", editB);
		expect(cycle).toMatchObject({ period: 2, repeats: 3, tools: ["edit", "edit"] });
		expect(detector.record("edit", editA)?.fingerprint).toBe(cycle?.fingerprint);
	});

	test("detects a four-call edit/test rotation", () => {
		const detector = new ToolCycleDetector();
		const editA = { path: "test_model.py", oldText: "a", newText: "b" };
		const editB = { path: "test_model.py", oldText: "b", newText: "a" };
		const testCommand = { command: "pytest tests/test_model.py -q" };
		let cycle;

		for (let repeat = 0; repeat < 3; repeat++) {
			detector.record("edit", editA);
			detector.record("bash", testCommand);
			detector.record("edit", editB);
			cycle = detector.record("bash", testCommand);
		}

		expect(cycle).toMatchObject({
			period: 4,
			repeats: 3,
			tools: ["edit", "bash", "edit", "bash"],
		});
	});

	test("does not report non-periodic calls and reset clears history", () => {
		const detector = new ToolCycleDetector();
		const calls = ["read", "bash", "edit", "grep", "read", "edit"];

		for (const toolName of calls) {
			expect(detector.record(toolName, { path: "same" })).toBeUndefined();
		}

		detector.reset();
		expect(detector.record("read", { path: "same" })).toBeUndefined();
	});
});

describe("loopGuard extension", () => {
	test("blocks and aborts after the user declines a repeated edit cycle", async () => {
		const handlers = createExtensionHandlers();
		const { ctx, state } = createContext();
		const calls = [
			{ toolName: "edit", input: { oldText: "A", newText: "B" } },
			{ toolName: "edit", input: { oldText: "B", newText: "A" } },
		];
		let result: unknown;

		for (let repeat = 0; repeat < 3; repeat++) {
			for (const call of calls) {
				result = await invokeEvent(handlers, "tool_call", call, ctx);
			}
		}

		expect(result).toMatchObject({ block: true, terminate: true });
		expect(state.aborted).toBe(true);
		expect(state.prompts).toHaveLength(1);
		expect(state.notifications).toHaveLength(1);
	});

	test("asks and allows one repeated call when the user approves", async () => {
		const handlers = createExtensionHandlers();
		const { ctx, state } = createContext("Allow this call once");
		const calls = [
			{ toolName: "edit", input: { oldText: "A", newText: "B" } },
			{ toolName: "edit", input: { oldText: "B", newText: "A" } },
		];
		let result: unknown;

		for (let repeat = 0; repeat < 3; repeat++) {
			for (const call of calls) result = await invokeEvent(handlers, "tool_call", call, ctx);
		}

		expect(result).toBeUndefined();
		expect(state.aborted).toBe(false);
		expect(state.prompts).toHaveLength(1);
		expect(state.notifications).toHaveLength(1);
	});

	test("allows an approved cycle for this prompt and asks again on the next prompt", async () => {
		const handlers = createExtensionHandlers();
		const { ctx, state } = createContext("Allow this loop for this prompt");
		const calls = [
			{ toolName: "edit", input: { oldText: "A", newText: "B" } },
			{ toolName: "edit", input: { oldText: "B", newText: "A" } },
		];

		for (let repeat = 0; repeat < 3; repeat++) {
			for (const call of calls) await invokeEvent(handlers, "tool_call", call, ctx);
		}
		expect(state.prompts).toHaveLength(1);
		for (let repeat = 0; repeat < 4; repeat++) {
			for (const call of calls) await invokeEvent(handlers, "tool_call", call, ctx);
		}
		expect(state.prompts).toHaveLength(1);

		invokeEvent(handlers, "message_end", { message: { role: "user" } }, ctx);
		for (let repeat = 0; repeat < 3; repeat++) {
			for (const call of calls) await invokeEvent(handlers, "tool_call", call, ctx);
		}
		expect(state.prompts).toHaveLength(2);
		expect(state.aborted).toBe(false);
	});

	test("starts a fresh detection window for each user prompt", async () => {
		const handlers = createExtensionHandlers();
		const { ctx, state } = createContext();
		const calls = [
			{ toolName: "edit", input: { oldText: "A", newText: "B" } },
			{ toolName: "edit", input: { oldText: "B", newText: "A" } },
		];

		for (let repeat = 0; repeat < 2; repeat++) {
			for (const call of calls) await invokeEvent(handlers, "tool_call", call, ctx);
		}
		invokeEvent(handlers, "message_end", { message: { role: "user" } }, ctx);
		for (const call of calls) await invokeEvent(handlers, "tool_call", call, ctx);

		expect(state.aborted).toBe(false);
		expect(state.notifications).toHaveLength(0);
	});
});
