import { Box, Text } from "@earendil-works/pi-tui";
import type { EntryRenderer } from "@earendil-works/pi-coding-agent";
import type { ClassifierDecision } from "./classifier";

/**
 * Draws one decision where it happened. The compact line carries the verdict, the probability, and
 * the reason. The expanded view adds the command and one line per condition, so a person can see
 * which threshold decided and whether the request cleared a hazard.
 */
export const renderDecision: EntryRenderer = (entry, { expanded }, theme) => {
	const decision = entry.data as ClassifierDecision | undefined;
	const box = new Box(0, 0);
	if (!decision) {
		box.addChild(new Text(theme.fg("dim", "auto mode decision")));
		return box;
	}

	const approved = decision.decision === "allow";
	const icon = approved ? theme.fg("success", "✓") : theme.fg("warning", "⚠");
	const verdict = approved
		? theme.fg("success", `allow ${(decision.confidence ?? 0).toFixed(2)}`)
		: theme.fg("warning", "escalate");
	box.addChild(new Text(`${icon} ${theme.bold("auto mode")} ${verdict} ${theme.fg("dim", decision.rationale)}`));

	if (expanded) {
		if (decision.command) {
			const firstLine = decision.command.split("\n")[0] ?? "";
			box.addChild(new Text(theme.fg("dim", `command: ${firstLine.slice(0, 120)}`)));
		}
		for (const row of decision.conditions ?? []) {
			const comparison = row.side === "at_least" ? ">=" : "<";
			const cleared = row.clearedBy ? ` (cleared by ${row.clearedBy})` : "";
			box.addChild(
				new Text(
					theme.fg(
						row.result === "pass" ? "dim" : "warning",
						`${row.id} p=${row.probability.toFixed(2)} ${comparison} ${row.threshold} ${row.result}${cleared}`,
					),
				),
			);
		}
	}

	return box;
};
