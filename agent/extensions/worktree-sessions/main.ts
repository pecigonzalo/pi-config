import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerWorktreeCommand } from "./src/commands.ts";
import { linkSessionDir, parseGitCommonDir, planSessionLink } from "./src/link.ts";
import { registerWorktreeTool } from "./src/tool.ts";

export default function worktreeSessionsExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		const sessionDir = ctx.sessionManager.getSessionDir();

		if (!sessionDir) {
			return;
		}

		try {
			const result = await pi.exec(
				"git",
				["-C", ctx.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
				{ timeout: 5000 },
			);

			if (result.code !== 0) {
				return;
			}

			const commonDir = parseGitCommonDir(result.stdout);

			if (!commonDir) {
				return;
			}

			const plan = planSessionLink({
				cwd: ctx.cwd,
				sessionDir,
				agentDir: getAgentDir(),
				commonDir,
			});

			if (plan.kind === "skip") {
				return;
			}

			const outcome = await linkSessionDir(plan.linkDir, plan.targetDir);

			if (outcome.action === "warning") {
				notifyWarning(ctx, outcome.message);
			}
		} catch (error) {
			notifyWarning(
				ctx,
				`Could not link worktree sessions: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	});

	registerWorktreeCommand(pi);
	registerWorktreeTool(pi);
}

function notifyWarning(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, "warning");
	} else {
		console.warn(`[worktree-sessions] ${message}`);
	}
}
