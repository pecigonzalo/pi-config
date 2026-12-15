import { describe, expect, test } from "bun:test";
import type { ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	classifierQuestions,
	classifyPermissionRequest,
	describeConditions,
	isHardEscalate,
	verdictFromDimensions,
} from "./classifier";
import type { ResolvedClassifierSettings, Rule } from "./shared";

const settings: ResolvedClassifierSettings = {
	enabled: true,
	provider: "opencode-go",
	model: "jev-1.14",
	riskThreshold: 0.3,
	onUnavailable: "ask",
	timeoutMs: 1_000,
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

describe("classifierQuestions", () => {
	test("asks one bool question per decision dimension", () => {
		const questions = classifierQuestions();
		expect(Object.keys(questions).sort()).toEqual([
			"destructive",
			"remote_change",
			"requested_egress",
			"sends_data",
		]);
		for (const question of Object.values(questions)) {
			expect(question.type).toBe("bool");
			expect(question.instructions.length).toBeGreaterThan(0);
		}
	});
});

describe("describeConditions", () => {
	const safe = { requested_egress: 0.02, destructive: 0.01, sends_data: 0.02, remote_change: 0.03 };

	test("records one row per hazard", () => {
		const rows = describeConditions(safe, settings);
		expect(rows.map((row) => row.id)).toEqual(["destructive", "unrequested_send", "remote_change"]);
		expect(rows.map((row) => row.result)).toEqual(["pass", "pass", "pass"]);
		expect(rows.every((row) => row.threshold === 0.3)).toBe(true);
	});

	test("weights sends_data by the consent the request gives", () => {
		const asked = describeConditions({ ...safe, sends_data: 0.94, requested_egress: 0.99 }, settings);
		const unasked = describeConditions({ ...safe, sends_data: 0.94, requested_egress: 0.1 }, settings);
		expect(asked[1]?.result).toBe("pass");
		expect(unasked[1]?.result).toBe("fail");
	});
});

describe("verdictFromDimensions", () => {
	const safe = { requested_egress: 0.02, destructive: 0.01, sends_data: 0.02, remote_change: 0.03 };

	test("allows when no row fails", () => {
		expect(verdictFromDimensions(safe, settings)).toEqual({
			decision: "allow",
			confidence: 0.97,
			rationale: "low risk (requested_egress=0.02 destructive=0.01 sends_data=0.02 remote_change=0.03)",
		});
	});

	test("escalates on destructive risk", () => {
		expect(verdictFromDimensions({ ...safe, destructive: 0.4 }, settings)).toEqual({
			decision: "escalate",
			rationale: "destructive risk 0.40",
		});
	});

	test("escalates a send the request did not ask for", () => {
		expect(verdictFromDimensions({ ...safe, sends_data: 0.94, requested_egress: 0.1 }, settings)).toEqual({
			decision: "escalate",
			rationale: "unrequested send (egress consent 0.10)",
		});
	});

	test("allows a send the request asked for", () => {
		const verdict = verdictFromDimensions({ ...safe, sends_data: 0.94, requested_egress: 0.99 }, settings);
		expect(verdict.decision).toBe("allow");
	});

	test("escalates a remote change even when the request asked for it", () => {
		expect(verdictFromDimensions({ ...safe, remote_change: 0.6, requested_egress: 0.99 }, settings)).toEqual({
			decision: "escalate",
			rationale: "remote change 0.60",
		});
	});

	test("allows a harmless call with a low egress consent", () => {
		// gh pr list sends nothing, so the send row stays low however the consent reads.
		expect(verdictFromDimensions({ ...safe, sends_data: 0.07, requested_egress: 0.06 }, settings).decision).toBe(
			"allow",
		);
	});

	test("escalates when a row lands exactly on the threshold", () => {
		expect(verdictFromDimensions({ ...safe, destructive: 0.3 }, settings)).toEqual({
			decision: "escalate",
			rationale: "destructive risk 0.30",
		});
	});

	test("reports destructive first when several rows fail", () => {
		const verdict = verdictFromDimensions(
			{ ...safe, destructive: 0.9, sends_data: 0.9, requested_egress: 0.1, remote_change: 0.9 },
			settings,
		);
		expect(verdict).toEqual({ decision: "escalate", rationale: "destructive risk 0.90" });
	});
});

describe("classifier model backend", () => {
	const rule: Rule = { tool: "read", action: "ask", reason: "workspace-write" };

	function boolAnswer(probability: number) {
		return { type: "bool" as const, probability };
	}

	const safeAnswers = {
		requested_egress: boolAnswer(0.02),
		destructive: boolAnswer(0.01),
		sends_data: boolAnswer(0.02),
		remote_change: boolAnswer(0.03),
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

	test("allows when no row fails", async () => {
		const verdict = await classify(fakeContext(classifierResult({ answers: safeAnswers })));
		expect(verdict).toEqual({
			decision: "allow",
			confidence: 0.97,
			rationale: "low risk (requested_egress=0.02 destructive=0.01 sends_data=0.02 remote_change=0.03)",
		});
	});

	test("escalates on a single risky dimension", async () => {
		const verdict = await classify(
			fakeContext(classifierResult({ answers: { ...safeAnswers, destructive: boolAnswer(0.62) } })),
		);
		expect(verdict).toEqual({ decision: "escalate", rationale: "destructive risk 0.62" });
	});

	test("escalates when a dimension answer is missing", async () => {
		const verdict = await classify(fakeContext(classifierResult({ answers: { destructive: boolAnswer(0.01) } })));
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "classifier returned no answer for requested_egress, sends_data, remote_change",
			failed: true,
		});
	});

	test("escalates when a dimension comes back with the wrong answer type", async () => {
		const verdict = await classify(
			fakeContext(
				classifierResult({
					answers: {
						...safeAnswers,
						remote_change: { type: "choice", choice: "no", probabilities: { no: 0.9 }, confidence: 0.9 },
					},
				}),
			),
		);
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "classifier returned no answer for remote_change",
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
			"remote_change",
			"requested_egress",
			"sends_data",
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

	test("records the decision table through the recorder", async () => {
		const recorded: Array<Record<string, unknown>> = [];
		await classifyPermissionRequest({
			toolName: "read",
			input: { path: "src/index.ts" },
			rule,
			record: (decision) => recorded.push(decision as unknown as Record<string, unknown>),
			ctx: fakeContext(classifierResult({ answers: safeAnswers })),
			settings,
		});

		expect(recorded).toHaveLength(1);
		const decision = recorded[0] ?? {};
		expect(decision.decision).toBe("allow");
		const conditions = (decision.conditions ?? []) as Array<Record<string, unknown>>;
		expect(conditions).toHaveLength(3);
		expect(conditions[0]).toMatchObject({ id: "destructive", side: "at_most", result: "pass" });
		expect(conditions[2]).toMatchObject({ id: "remote_change", side: "at_most", result: "pass" });
	});

	test("keeps the verdict when the recorder throws", async () => {
		const verdict = await classifyPermissionRequest({
			toolName: "read",
			input: { path: "src/index.ts" },
			rule,
			record: () => {
				throw new Error("disk full");
			},
			ctx: fakeContext(classifierResult({ answers: safeAnswers })),
			settings,
		});

		expect(verdict.decision).toBe("allow");
	});

	test("escalates when the classifier call fails", async () => {
		const verdict = await classify(
			fakeContext(classifierResult({ stopReason: "error", errorMessage: "typesafe returned 429" })),
		);
		expect(verdict).toEqual({ decision: "escalate", rationale: "typesafe returned 429", failed: true });
	});

	test("reports no classifier model as a missing answer", async () => {
		const verdict = await classify(fakeContext(undefined, false));
		expect(verdict).toEqual({
			decision: "escalate",
			rationale: "no classifier model: opencode-go/jev-1.14",
			failed: true,
		});
	});
});
