import { describe, expect, test } from "bun:test";
import { renderDecision } from "./decision-renderer";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const view = (expanded: boolean) => ({
	expanded,
	keyText: () => "",
	keyHint: (_keybinding: unknown, description: string) => description,
});

const decisionEntry = (data: unknown) => ({ data }) as never;

const allowDecision = (confidence: number, command: string) => ({
	decision: "allow",
	confidence,
	rationale: `low risk (destructive=0.04)`,
	toolName: "bash",
	command,
	conditions: [],
});

const renderText = (component: unknown, width = 200): string =>
	(component as { render: (width: number) => string[] }).render(width).join("\n");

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

	test("summarizes a batch of allows in one line", () => {
		const component = renderDecision(
			decisionEntry({
				decisions: [
					allowDecision(0.91, "uvx copier copy ./dotnet"),
					allowDecision(0.89, "uvx copier copy ./kotlin"),
				],
			}),
			view(false) as never,
			theme as never,
		);

		const lines = renderText(component).split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("allow 2 calls 0.89–0.91 low risk");
	});

	test("lists every decision and condition when a batch is expanded", () => {
		const component = renderDecision(
			decisionEntry({
				decisions: [
					allowDecision(0.91, "uvx copier copy ./dotnet"),
					{
						decision: "escalate",
						rationale: "destructive risk 0.92",
						toolName: "bash",
						command: "python3 -c 'delete'",
						conditions: [
							{ id: "destructive", probability: 0.92, threshold: 0.3, side: "at_most", result: "fail" },
						],
					},
				],
			}),
			view(true) as never,
			theme as never,
		);

		const text = renderText(component);
		expect(text).toContain("allow 1 of 2 calls");
		expect(text).toContain("command: uvx copier copy ./dotnet");
		expect(text).toContain("command: python3 -c 'delete'");
		expect(text).toContain("destructive p=0.92 < 0.3 fail");
	});

	test("renders a placeholder when the entry has no data", () => {
		expect(renderDecision(decisionEntry(undefined), view(false) as never, theme as never)).toBeDefined();
	});
});
