import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ToolCycleDetector } from "./src/detector.ts";

export default function loopGuard(pi: ExtensionAPI): void {
	const detector = new ToolCycleDetector();
	let enabled = true;
	let stopped = false;
	const allowedCycles = new Set<string>();

	const reset = () => {
		detector.reset();
		stopped = false;
		allowedCycles.clear();
	};

	pi.on("session_start", reset);
	pi.on("message_end", (event) => {
		if (event.message.role === "user") reset();
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;
		if (stopped) {
			return { block: true, reason: "Loop guard has stopped this agent run.", terminate: true };
		}

		const cycle = detector.record(event.toolName, event.input);
		if (!cycle || allowedCycles.has(cycle.fingerprint)) return;

		const pattern = cycle.tools.join(" → ");
		const description = `Detected a ${cycle.period}-call tool cycle (${pattern}) repeated ${cycle.repeats} times.`;
		if (ctx.hasUI) {
			const choice = await ctx.ui.select("Possible tool loop", [
				"Allow this call once",
				"Allow this loop for this prompt",
				"Stop this run",
			]);
			if (choice === "Allow this call once") {
				// Keep cycle history so another recurrence asks again.
				ctx.ui.notify("Loop guard allowed this tool call once.", "info");
				return;
			}
			if (choice === "Allow this loop for this prompt") {
				allowedCycles.add(cycle.fingerprint);
				ctx.ui.notify("Loop guard will allow this detected cycle for the current prompt.", "info");
				return;
			}
		}

		stopped = true;
		const approval = ctx.hasUI
			? "The call was not approved."
			: "No interactive UI was available to ask for approval.";
		const reason = `${description} ${approval} The call was blocked. Stop and inspect the latest result, choose a different approach, or ask the user.`;

		if (ctx.hasUI) ctx.ui.notify(`Loop guard stopped the agent: ${reason}`, "error");
		else console.error(`Loop guard stopped the agent: ${reason}`);
		ctx.abort();
		return { block: true, reason, terminate: true };
	});

	pi.registerCommand("loop-guard", {
		description: "Show, reset, or toggle tool-loop detection",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase();
			switch (action) {
				case "on":
					enabled = true;
					reset();
					break;
				case "off":
					enabled = false;
					reset();
					break;
				case "reset":
					reset();
					break;
				case "":
				case "status":
					break;
				default:
					if (ctx.hasUI) ctx.ui.notify("Usage: /loop-guard [status|reset|on|off]", "warning");
					return;
			}

			const status = `Loop guard ${enabled ? "on" : "off"}; detects tool-call cycles up to 4 calls repeated 3 times.`;
			if (ctx.hasUI) ctx.ui.notify(status, "info");
			else console.log(status);
		},
	});
}
