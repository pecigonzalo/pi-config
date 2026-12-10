/**
 * Session Guard Extension
 *
 * Protects against accidental session loss and enforces git hygiene before context
 * switches: confirmations for /new, /resume and /fork, plus a dirty-repo policy that
 * runs before switching sessions, forking, or navigating the session tree.
 *
 * The extension deliberately does not snapshot or restore code. Snapshotting a worktree
 * means writing to a git index that any other session, editor, or command shares, so two
 * sessions in one directory race with each other and neither ends up with a faithful
 * record. The prompts say so: code state is theirs to keep with git.
 *
 * Config lives in ~/.pi/agent/session-guard.jsonc (global) and .pi/session-guard.jsonc
 * (project-local, trusted projects only). See ./config.ts for the keys and defaults.
 */

import type { ExtensionAPI, ExtensionContext, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS, type SessionGuardSettings, loadSettings } from "./config";

const NOT_RESTORED = "Code changes are not reverted.";

/**
 * Apply the dirty-repo policy before an action.
 *
 * Returns `{ cancel: true }` when the caller must abort. The caller passes the action in
 * lowercase, e.g. "fork"; it is used in the prompt and in the notification text.
 */
export async function checkDirtyRepo(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: SessionGuardSettings,
	action: string,
): Promise<{ cancel: boolean } | undefined> {
	const policy = settings.dirtyRepo;
	if (policy === "off") return undefined;

	const { stdout, code } = await pi.exec("git", ["status", "--porcelain"], { cwd: ctx.cwd });
	if (code !== 0) return undefined;

	const changedFiles = stdout.trim().split("\n").filter(Boolean).length;
	if (changedFiles === 0) return undefined;

	const noun = changedFiles === 1 ? "file" : "files";

	if (policy === "block") {
		const message = `You have ${changedFiles} uncommitted ${noun}. Commit or stash before ${action}.`;
		if (ctx.hasUI) {
			ctx.ui.notify(message, "warning");
		} else {
			console.warn(`[session-guard] ${message}`);
		}
		return { cancel: true };
	}

	if (!ctx.hasUI) return { cancel: true };

	const actionLabel = action.charAt(0).toUpperCase() + action.slice(1);
	const choice = await ctx.ui.select(
		`You have ${changedFiles} uncommitted ${noun}.\n${actionLabel} anyway? ${NOT_RESTORED}`,
		["Yes, proceed anyway", "No, let me commit first"],
	);

	if (choice !== "Yes, proceed anyway") {
		ctx.ui.notify("Commit your changes first", "warning");
		return { cancel: true };
	}

	return undefined;
}

export default function (pi: ExtensionAPI) {
	let settings = DEFAULT_SETTINGS;

	const reload = (ctx: ExtensionContext) => {
		settings = loadSettings(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
	};

	pi.on("session_start", async (_event, ctx) => reload(ctx));
	pi.on("session_tree", async (_event, ctx) => reload(ctx));

	pi.on("session_before_switch", async (event, ctx) => {
		const action = event.reason === "new" ? "new session" : "switch session";
		const dirty = await checkDirtyRepo(pi, ctx, settings, action);
		if (dirty?.cancel) return { cancel: true };

		if (!ctx.hasUI) return undefined;

		if (event.reason === "new" && settings.confirmNewSession) {
			const ok = await ctx.ui.confirm("Clear session?", "This will delete all messages in the current session.");
			if (!ok) {
				ctx.ui.notify("Clear cancelled", "info");
				return { cancel: true };
			}
		}

		if (event.reason === "resume" && settings.confirmSwitchSession) {
			const hasMessages = ctx.sessionManager
				.getBranch()
				.some(
					(entry): entry is SessionMessageEntry => entry.type === "message" && entry.message.role === "user",
				);
			if (hasMessages) {
				const ok = await ctx.ui.confirm(
					"Switch session?",
					"You have messages in the current session. Switch anyway?",
				);
				if (!ok) {
					ctx.ui.notify("Switch cancelled", "info");
					return { cancel: true };
				}
			}
		}

		return undefined;
	});

	pi.on("session_before_fork", async (event, ctx) => {
		const isClone = event.position === "at";
		const dirty = await checkDirtyRepo(pi, ctx, settings, isClone ? "clone" : "fork");
		if (dirty?.cancel) return { cancel: true };

		if (ctx.hasUI && settings.confirmFork) {
			const confirmLabel = isClone ? "Yes, create clone" : "Yes, create fork";
			const choice = await ctx.ui.select(`${isClone ? "Clone" : "Fork"} session?\n${NOT_RESTORED}`, [
				confirmLabel,
				"No, stay in current session",
			]);
			if (choice !== confirmLabel) {
				ctx.ui.notify(isClone ? "Clone cancelled" : "Fork cancelled", "info");
				return { cancel: true };
			}
		}

		return undefined;
	});

	pi.on("session_before_tree", async (_event, ctx) => {
		const dirty = await checkDirtyRepo(pi, ctx, settings, "tree navigation");
		if (dirty?.cancel) return { cancel: true };

		return undefined;
	});
}
