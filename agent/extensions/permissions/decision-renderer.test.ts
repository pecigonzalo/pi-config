import { describe, expect, test } from "bun:test";
import { renderDecision } from "./decision-renderer";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const view = (expanded: boolean) => ({
	expanded,
	keyText: () => "",
	keyHint: (_keybinding: unknown, description: string) => description,
});

const decisionEntry = (data: unknown) => ({ data }) as never;

describe("renderDecision", () => {
	test("renders a compact line for an allow", () => {
		const component = renderDecision(
			decisionEntry({
				decision: "allow",
				confidence: 0.93,
				rationale: "low risk (in_scope=0.93)",
				toolName: "bash",
				command: "cp README.md README.md.bak",
				conditions: [],
			}),
			view(false) as never,
			theme as never,
		);

		expect(component).toBeDefined();
	});

	test("renders the command and every condition when expanded", () => {
		const component = renderDecision(
			decisionEntry({
				decision: "escalate",
				rationale: "destructive risk 0.92",
				toolName: "bash",
				command: "python3 -c 'delete'",
				conditions: [
					{ id: "destructive", probability: 0.92, threshold: 0.3, side: "at_most", result: "fail" },
					{
						id: "hazard",
						probability: 0.2,
						threshold: 0.1,
						side: "at_most",
						result: "fail",
						clearedBy: "in_scope",
					},
					{ id: "in_scope", probability: 0.9, threshold: 0.7, side: "at_least", result: "pass" },
				],
			}),
			view(true) as never,
			theme as never,
		);

		expect(component).toBeDefined();
	});

	test("renders a placeholder when the entry has no data", () => {
		expect(renderDecision(decisionEntry(undefined), view(false) as never, theme as never)).toBeDefined();
	});
});
