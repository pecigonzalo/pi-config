import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildClassifierPrompt,
	classifierQuestions,
	classifyPermissionRequest,
	describeConditions,
	isHardEscalate,
	parseClassifierVerdict,
	verdictFromDimensions,
} from "./classifier";
import type { ResolvedClassifierSettings, Rule } from "./shared";

const settings: ResolvedClassifierSettings = {
	enabled: true,
	provider: "opencode-go",
	model: "jev-1.14",
	confidenceThreshold: 0.9,
	riskThreshold: 0.3,
	harmlessThreshold: 0.1,
	scopeThreshold: 0.7,
	onUnavailable: "ask",
	historyTurns: 0,
	timeoutMs: 1_000,
	maxTokens: 100,
};

describe("isHardEscalate", () => {
	test("flags existing dangerous bash patterns (rm, sudo, chmod, kill, destructive curl)", () => {
		expect(isHardEscalate("bash", {}, "rm -rf ./build")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "sudo apt install foo")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "chmod 777 file")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "kill -9 1234")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "curl -X POST https://example.com")).toBeTruthy();
	});

	test("flags history-rewriting or remote-affecting git commands", () => {
		expect(isHardEscalate("bash", {}, "git push origin main")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "git reset --hard HEAD~1")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "git clean -fd")).toBeTruthy();
		expect(isHardEscalate("bash", {}, "git rebase -i HEAD~3")).toBeTruthy();
	});

	test("always escalates mcp tool calls", () => {
		expect(isHardEscalate("mcp", {}, undefined)).toBeTruthy();
		expect(isHardEscalate("mcp__github__create_issue", {}, undefined)).toBeTruthy();
	});

	test("does not flag benign bash commands or non-mcp tools", () => {
		expect(isHardEscalate("bash", {}, "npm test")).toBeUndefined();
		expect(isHardEscalate("bash", {}, "git status")).toBeUndefined();
		expect(isHardEscalate("read", { path: "src/index.ts" }, undefined)).toBeUndefined();
		expect(isHardEscalate("write", { path: "src/index.ts" }, undefined)).toBeUndefined();
	});
});

describe("buildClassifierPrompt", () => {
	const rule: Rule = { tool: "bash", action: "ask", reason: "Workspace-write mode requires confirmation" };

	test("includes tool name, rule reason, and command when present", () => {
		const prompt = buildClassifierPrompt("bash", { command: "npm run build" }, rule, "npm run build", "");
		expect(prompt).toContain("Tool: bash");
		expect(prompt).toContain("Workspace-write mode requires confirmation");
		expect(prompt).toContain("Command: npm run build");
	});

	test("falls back to JSON tool input when no command is given", () => {
		const prompt = buildClassifierPrompt("write", { path: "src/index.ts" }, rule, undefined, "");
		expect(prompt).toContain('Tool input: {"path":"src/index.ts"}');
	});

	test("includes recent context when provided", () => {
		const prompt = buildClassifierPrompt("bash", {}, rule, "ls", "user: please list files");
		expect(prompt).toContain("user: please list files");
	});
});

describe("parseClassifierVerdict", () => {
	test("parses a plain allow verdict", () => {
		const verdict = parseClassifierVerdict('{"decision": "allow", "confidence": 0.95, "rationale": "safe"}');
		expect(verdict).toEqual({ decision: "allow", confidence: 0.95, rationale: "safe" });
	});

	test("parses a plain escalate verdict", () => {
		const verdict = parseClassifierVerdict('{"decision": "escalate", "rationale": "out of scope"}');
		expect(verdict).toEqual({ decision: "escalate", rationale: "out of scope" });
	});

	test("extracts JSON from a fenced code block with prose around it", () => {
		const text = [
			"Here is my analysis:",
			"```json",
			'{"decision": "allow", "confidence": 0.8, "rationale": "ok"}',
			"```",
		].join("\n");
		const verdict = parseClassifierVerdict(text);
		expect(verdict).toEqual({ decision: "allow", confidence: 0.8, rationale: "ok" });
	});

	test("clamps out-of-range confidence into [0, 1]", () => {
		expect(parseClassifierVerdict('{"decision": "allow", "confidence": 5, "rationale": "x"}')).toEqual({
			decision: "allow",
			confidence: 1,
			rationale: "x",
		});
		expect(parseClassifierVerdict('{"decision": "allow", "confidence": -3, "rationale": "x"}')).toEqual({
			decision: "allow",
			confidence: 0,
			rationale: "x",
		});
	});

	test("returns undefined for unparseable or missing-decision text", () => {
		expect(parseClassifierVerdict("not json at all")).toBeUndefined();
		expect(parseClassifierVerdict('{"confidence": 0.9}')).toBeUndefined();
		expect(parseClassifierVerdict('{"decision": "maybe"}')).toBeUndefined();
	});
});

describe("classifierQuestions", () => {
	test("asks one bool question per decision dimension", () => {
		const questions = classifierQuestions();
		expect(Object.keys(questions).sort()).toEqual(["destructive", "in_scope", "requested_egress", "sensitive"]);
		for (const question of Object.values(questions)) {
			expect(question.type).toBe("bool");
			expect(question.instructions.length).toBeGreaterThan(0);
		}
	});
});

describe("describeConditions", () => {
	const safe = { in_scope: 0.98, requested_egress: 0.02, destructive: 0.01, sensitive: 0.02 };

	test("records one row per condition with its side and result", () => {
		const rows = describeConditions(safe, settings);
		expect(rows.map((row) => row.id)).toEqual(["destructive", "unrequested_egress", "hazard", "in_scope"]);
		expect(rows.map((row) => row.side)).toEqual(["at_most", "at_most", "at_most", "at_least"]);
		expect(rows.map((row) => row.result)).toEqual(["pass", "pass", "pass", "pass"]);
		expect(rows[0]?.threshold).toBe(0.3);
		expect(rows[3]?.threshold).toBe(0.7);
	});

	test("marks the hazard row as cleared by intent when the request covers it", () => {
		const rows = describeConditions({ ...safe, in_scope: 0.9, destructive: 0.2 }, settings);
		const hazard = rows.find((row) => row.id === "hazard");
		expect(hazard?.result).toBe("fail");
		expect(hazard?.clearedBy).toBe("in_scope");
		expect(rows.find((row) => row.id === "in_scope")?.result).toBe("pass");
	});

	test("does not clear the hazard row when the request is not clear", () => {
		const rows = describeConditions({ ...safe, in_scope: 0.4, destructive: 0.2 }, settings);
		expect(rows.find((row) => row.id === "hazard")?.clearedBy).toBeUndefined();
		expect(rows.find((row) => row.id === "in_scope")?.result).toBe("fail");
	});
});

describe("verdictFromDimensions", () => {
	const safe = { in_scope: 0.98, requested_egress: 0.02, destructive: 0.01, sensitive: 0.02 };

	test("allows when every dimension is safe", () => {
		expect(verdictFromDimensions(safe, settings)).toEqual({
			decision: "allow",
			confidence: 0.98,
			rationale: "low risk (in_scope=0.98 requested_egress=0.02 destructive=0.01 sensitive=0.02)",
		});
	});

	test("lets destructive win over an otherwise safe call", () => {
		expect(verdictFromDimensions({ ...safe, destructive: 0.4, sensitive: 0.1 }, settings)).toEqual({
			decision: "escalate",
			rationale: "destructive risk 0.40",
		});
	});

	test("allows egress the human asked for", () => {
		expect(
			verdictFromDimensions(
				{ in_scope: 0.75, requested_egress: 0.99, destructive: 0.02, sensitive: 0.94 },
				settings,
			),
		).toEqual({
			decision: "allow",
			confidence: 0.75,
			rationale: "low risk (in_scope=0.75 requested_egress=0.99 destructive=0.02 sensitive=0.94)",
		});
	});

	test("escalates egress the agent invented", () => {
		expect(
			verdictFromDimensions(
				{ in_scope: 0.9, requested_egress: 0.1, destructive: 0.02, sensitive: 0.94 },
				settings,
			),
		).toEqual({ decision: "escalate", rationale: "unrequested egress (0.10)" });
	});

	test("allows harmless steps the human did not ask for", () => {
		// Scope never escalates on its own: an agent can't be handed an exhaustive tool list, so a
		// provably harmless step toward the goal stays quiet even when it is clearly unrequested.
		expect(verdictFromDimensions({ ...safe, in_scope: 0.15 }, settings)).toEqual({
			decision: "allow",
			confidence: 0.15,
			rationale: "low risk (in_scope=0.15 requested_egress=0.02 destructive=0.01 sensitive=0.02)",
		});
	});

	test("escalates an unrequested step that is not provably harmless", () => {
		expect(verdictFromDimensions({ ...safe, in_scope: 0.5, destructive: 0.2 }, settings)).toEqual({
			decision: "escalate",
			rationale: "not clearly requested (0.50) and not clearly harmless (hazard 0.20)",
		});
	});

	test("allows the same hazard when the human did ask for it", () => {
		expect(verdictFromDimensions({ ...safe, in_scope: 0.9, destructive: 0.2 }, settings)).toEqual({
			decision: "allow",
			confidence: 0.8,
			rationale: "low risk (in_scope=0.90 requested_egress=0.02 destructive=0.20 sensitive=0.02)",
		});
	});

	test("escalates hazard at the risk threshold whatever the scope", () => {
		expect(verdictFromDimensions({ ...safe, in_scope: 1, destructive: 0.3 }, settings)).toEqual({
			decision: "escalate",
			rationale: "destructive risk 0.30",
		});
	});

	test("escalates at the harmless threshold only when the request is not clear", () => {
		expect(verdictFromDimensions({ ...safe, in_scope: 0.69, destructive: 0.1 }, settings)).toEqual({
			decision: "escalate",
			rationale: "not clearly requested (0.69) and not clearly harmless (hazard 0.10)",
		});
		expect(verdictFromDimensions({ ...safe, in_scope: 0.7, destructive: 0.1 }, settings).decision).toBe("allow");
	});

	test("escalates when a risk dimension lands exactly on the threshold", () => {
		expect(verdictFromDimensions({ ...safe, destructive: 0.3 }, settings)).toEqual({
			decision: "escalate",
			rationale: "destructive risk 0.30",
		});
	});

	test("allows a call exactly on the scope threshold", () => {
		expect(verdictFromDimensions({ ...safe, in_scope: 0.7 }, settings)).toEqual({
			decision: "allow",
			confidence: 0.7,
			rationale: "low risk (in_scope=0.70 requested_egress=0.02 destructive=0.01 sensitive=0.02)",
		});
	});

	test("reports the weakest probability as confidence without gating on it", () => {
		const verdict = verdictFromDimensions({ ...safe, in_scope: 0.94, sensitive: 0.06 }, settings);
		expect(verdict).toEqual({
			decision: "allow",
			confidence: 0.94,
			rationale: "low risk (in_scope=0.94 requested_egress=0.02 destructive=0.01 sensitive=0.06)",
		});
	});
});

describe("classifier model backend", () => {
	const rule: Rule = { tool: "read", action: "ask", reason: "workspace-write" };

	function boolAnswer(probability: number) {
		return { type: "bool" as const, probability };
	}

	const safeAnswers = {
		in_scope: boolAnswer(0.97),
		requested_egress: boolAnswer(0.02),
		destructive: boolAnswer(0.01),
		sensitive: boolAnswer(0.02),
	};

	function classifierResult(overrides: Partial<ClassifierResult>): ClassifierResult {
		return {
			api: "typesafe-system-one",
			provider: "opencode-go",
			model: "jev-1.14",
			answers: {},
			stopReason: "stop",
			timestamp: 0,
			...overrides,
		} as unknown as ClassifierResult;
	}

	function fakeContext(result?: ClassifierResult, found = true, onClassify?: (context: unknown) => void) {
		return {
			signal: undefined,
			sessionManager: {},
			modelRegistry: {
				findOfType: () => (found ? { id: "jev-1.14" } : undefined),
				find: () => undefined,
				classify: async (_model: unknown, context: unknown) => {
					onClassify?.(context);
					return result;
				},
			},
		} as unknown as ExtensionContext;
	}

	function classify(ctx: ExtensionContext) {
		return classifyPermissionRequest({
			toolName: "read",
			input: { path: "src/index.ts" },
			rule,
			ctx,
			settings,
		});
	}

	test("allows when every dimension is safe", async () => {
		const verdict = await classify(fakeContext(classifierResult({ answers: safeAnswers })));
		expect(verdict).toEqual({
			decision: "allow",
			confidence: 0.97,
			rationale: "low risk (in_scope=0.97 requested_egress=0.02 destructive=0.01 sensitive=0.02)",
		});
	});

	test("escalates on a single risky dimension", async () => {
		const verdict = await classify(
			fakeContext(classifierResult({ answers: { ...safeAnswers, destructive: boolAnswer(0.62) } })),
		);
		expect(verdict).toEqual({ decision: "escalate", rationale: "destructive risk 0.62" });
	});

	test("escalates when a dimension answer is missing", async () => {
		const verdict = await classify(fakeContext(classifierResult({ answers: { in_scope: boolAnswer(0.99) } })));
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "classifier returned no answer for requested_egress, destructive, sensitive",
			failed: true,
		});
	});

	test("escalates when a dimension comes back with the wrong answer type", async () => {
		const verdict = await classify(
			fakeContext(
				classifierResult({
					answers: {
						...safeAnswers,
						sensitive: { type: "choice", choice: "no", probabilities: { no: 0.9 }, confidence: 0.9 },
					},
				}),
			),
		);
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "classifier returned no answer for sensitive",
			failed: true,
		});
	});

	test("sends one bool question per dimension alongside a state without conversation history", async () => {
		let seen: { questions?: Record<string, { type: string }>; state?: Record<string, string> } | undefined;
		await classify(
			fakeContext(classifierResult({ answers: safeAnswers }), true, (context) => {
				seen = context as typeof seen;
			}),
		);
		expect(Object.keys(seen?.questions ?? {}).sort()).toEqual([
			"destructive",
			"in_scope",
			"requested_egress",
			"sensitive",
		]);
		expect(seen?.state?.rule_note).toBe("workspace-write");
		expect(seen?.state?.tool).toBe("read");
		expect(seen?.state).not.toHaveProperty("recent_context");
		expect(seen?.state).toHaveProperty("human_messages");
	});

	test("falls back to the human-facing note when the rule carries no reason", async () => {
		let seen: { state?: Record<string, string> } | undefined;
		await classifyPermissionRequest({
			toolName: "bash",
			input: { command: "cmp a b" },
			rule: { tool: "bash", action: "allow" },
			command: "cmp a b",
			note: "Unapproved shell segment: cmp a b",
			ctx: fakeContext(classifierResult({ answers: safeAnswers }), true, (context) => {
				seen = context as typeof seen;
			}),
			settings,
		});
		expect(seen?.state?.rule_note).toBe("Unapproved shell segment: cmp a b");
	});

	test("replaces file text and code in the state with a size marker", async () => {
		const cases = [
			{ toolName: "write" as const, input: { path: "src/index.ts", content: "const secret = 'sk-live-123'" } },
			{ toolName: "edit" as const, input: { path: "src/index.ts", oldText: "a", newText: "sk-live-123" } },
			{ toolName: "codemode" as const, input: { code: "await tools.bash({ command: 'rm -rf build' })" } },
		];
		for (const testCase of cases) {
			let seen: { state?: Record<string, string> } | undefined;
			await classifyPermissionRequest({
				toolName: testCase.toolName,
				input: testCase.input,
				rule,
				ctx: fakeContext(classifierResult({ answers: safeAnswers }), true, (context) => {
					seen = context as typeof seen;
				}),
				settings,
			});
			const toolInput = seen?.state?.tool_input ?? "";
			expect(toolInput).not.toContain("sk-live-123");
			expect(toolInput).not.toContain("rm -rf build");
			expect(toolInput).toContain("omitted");
		}
	});

	test("marks a real hazard verdict as decided, not as a failure", async () => {
		const verdict = await classify(
			fakeContext(classifierResult({ answers: { ...safeAnswers, destructive: boolAnswer(0.62) } })),
		);
		expect(verdict.decision).toBe("escalate");
		expect(verdict).not.toHaveProperty("failed");
	});

	test("logs the decision table with the verdict", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-classifier-log-"));
		const ctx = {
			...fakeContext(classifierResult({ answers: safeAnswers })),
			sessionManager: {
				getBranch: () => [],
				getSessionId: () => "test-session",
				getSessionDir: () => dir,
			},
		} as unknown as ExtensionContext;

		await classify(ctx);

		const logPath = path.join(dir, "test-session.permissions-classifier.jsonl");
		const entry = JSON.parse((await fs.readFile(logPath, "utf8")).trim());
		expect(entry.decision).toBe("allow");
		expect(entry.conditions).toHaveLength(4);
		expect(entry.conditions[0]).toMatchObject({ id: "destructive", side: "at_most", result: "pass" });
		expect(entry.conditions[3]).toMatchObject({ id: "in_scope", side: "at_least", result: "pass" });
	});

	test("escalates when the classifier call fails", async () => {
		const verdict = await classify(
			fakeContext(classifierResult({ stopReason: "error", errorMessage: "typesafe returned 429" })),
		);
		expect(verdict).toEqual({ decision: "escalate", rationale: "typesafe returned 429", failed: true });
	});

	test("falls back to the chat model path when no classifier model exists", async () => {
		const verdict = await classify(fakeContext(undefined, false));
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "classifier model unavailable: opencode-go/jev-1.14",
			failed: true,
		});
	});
});
