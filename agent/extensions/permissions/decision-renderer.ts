import { Box, Text } from "@earendil-works/pi-tui";
import type { EntryRenderer } from "@earendil-works/pi-coding-agent";
import type { ClassifierDecision, ClassifierDecisionBatch } from "./classifier";

type DecisionTheme = Parameters<EntryRenderer>[2];

/**
 * Reads either one decision entry or a batch from one parent tool call. Older sessions stored one
 * decision per entry; batches use `{ decisions }`.
 */
function decisionList(data: unknown): ClassifierDecision[] | undefined {
	if (!data || typeof data !== "object") return undefined;
	const batch = data as Partial<ClassifierDecisionBatch>;
	if (Array.isArray(batch.decisions) && batch.decisions.length > 0) return batch.decisions;
	const decision = data as Partial<ClassifierDecision>;
	if (decision.decision === "allow" || decision.decision === "escalate") return [decision as ClassifierDecision];
	return undefined;
}

function singleVerdict(decision: ClassifierDecision, theme: DecisionTheme): string {
	return decision.decision === "allow"
		? theme.fg("success", `allow ${(decision.confidence ?? 0).toFixed(2)}`)
		: theme.fg("warning", "escalate");
}

function singleLine(decision: ClassifierDecision, theme: DecisionTheme): string {
	const icon = decision.decision === "allow" ? theme.fg("success", "✓") : theme.fg("warning", "⚠");
	return `${icon} ${theme.bold("auto mode")} ${singleVerdict(decision, theme)} ${theme.fg("dim", decision.rationale)}`;
}

function confidenceRange(decisions: ClassifierDecision[]): string {
	const values = decisions
		.map((decision) => decision.confidence)
		.filter((confidence): confidence is number => typeof confidence === "number");
	if (values.length === 0) return "";
	const low = Math.min(...values);
	const high = Math.max(...values);
	return low === high ? low.toFixed(2) : `${low.toFixed(2)}–${high.toFixed(2)}`;
}

function batchSummary(decisions: ClassifierDecision[], theme: DecisionTheme): string {
	const allowCount = decisions.filter((decision) => decision.decision === "allow").length;
	const escalateCount = decisions.length - allowCount;
	const icon = escalateCount === 0 ? theme.fg("success", "✓") : theme.fg("warning", "⚠");
	let verdict: string;
	if (escalateCount === 0) {
		const range = confidenceRange(decisions);
		verdict = theme.fg("success", `allow ${decisions.length} calls${range ? ` ${range}` : ""}`);
	} else if (allowCount === 0) {
		verdict = theme.fg("warning", `escalate ${decisions.length} calls`);
	} else {
		verdict = theme.fg("warning", `allow ${allowCount} of ${decisions.length} calls`);
	}
	const lowRisk =
		escalateCount === 0 && decisions.every((decision) => decision.rationale.startsWith("low risk"))
			? ` ${theme.fg("dim", "low risk")}`
			: "";
	return `${icon} ${theme.bold("auto mode")} ${verdict}${lowRisk}`;
}

function addCommandLine(box: Box, decision: ClassifierDecision, theme: DecisionTheme, indent: string): void {
	if (!decision.command) return;
	const firstLine = decision.command.split("\n")[0] ?? "";
	box.addChild(new Text(theme.fg("dim", `${indent}command: ${firstLine.slice(0, 120)}`), 1, 0));
}

function addConditions(box: Box, decision: ClassifierDecision, theme: DecisionTheme, indent: string): void {
	for (const row of decision.conditions ?? []) {
		box.addChild(
			new Text(
				theme.fg(
					row.result === "pass" ? "dim" : "warning",
					`${indent}${row.id} p=${row.probability.toFixed(2)} < ${row.threshold} ${row.result}`,
				),
				1,
				0,
			),
		);
	}
}

/**
 * Draws one decision, or one batch of decisions from a parent tool call, where it happened. The
 * compact line carries the verdict, the probability, and the reason. The expanded view adds the
 * command and one line per condition, so a person can see which threshold decided and whether the
 * request cleared a hazard.
 */
export const renderDecision: EntryRenderer = (entry, { expanded }, theme) => {
	const decisions = decisionList(entry.data);
	const box = new Box(0, 0);
	if (!decisions) {
		box.addChild(new Text(theme.fg("dim", "auto mode decision"), 1, 0));
		return box;
	}

	if (decisions.length === 1) {
		const decision = decisions[0]!;
		box.addChild(new Text(singleLine(decision, theme), 1, 0));
		if (expanded) {
			addCommandLine(box, decision, theme, "");
			addConditions(box, decision, theme, "");
		}
		return box;
	}

	box.addChild(new Text(batchSummary(decisions, theme), 1, 0));
	if (!expanded) return box;

	for (const decision of decisions) {
		const icon = decision.decision === "allow" ? theme.fg("success", "✓") : theme.fg("warning", "⚠");
		box.addChild(
			new Text(
				`${icon} ${decision.toolName} ${singleVerdict(decision, theme)} ${theme.fg("dim", decision.rationale)}`,
				1,
				0,
			),
		);
		addCommandLine(box, decision, theme, "  ");
		addConditions(box, decision, theme, "  ");
	}
	return box;
};
