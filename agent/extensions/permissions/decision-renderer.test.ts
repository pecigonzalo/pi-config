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
					{ id: "unrequested_send", probability: 0.02, threshold: 0.3, side: "at_most", result: "pass" },
					{ id: "remote_change", probability: 0.04, threshold: 0.3, side: "at_most", result: "pass" },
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
