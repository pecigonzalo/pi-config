/**
 * Session Guard Extension
 *
 * Protects against accidental session loss, enforces git hygiene before context
 * switches, and optionally restores tracked code state for /fork, /clone, and /tree
 * navigation.
 *
 * Config lives in ~/.pi/agent/session-guard.jsonc (global) and .pi/session-guard.jsonc
 * (project-local, trusted projects only). See ./config.ts for the keys and defaults.
 *
 * Checkpoints are captured when a turn starts, anchored to the last session entry that
 * existed at that moment. Resolving a target entry walks back to the nearest anchor, so
 * one record per turn covers every entry inside it, and identical git states are skipped.
 *
 * The state after the final turn of a session is the current state, so it is not
 * checkpointed separately.
 */

import type { ExtensionAPI, ExtensionContext, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
	type CheckpointIndex,
	type ResolvedCheckpoint,
	captureCheckpoint,
	indexCheckpoints,
	pruneCheckpointRefs,
	resolveCheckpoint,
} from "./checkpoints";
import {
	DEFAULT_SETTINGS,
	type RestoreMode,
	type SessionGuardSettings,
	loadSettings,
	shouldCaptureCheckpoints,
} from "./config";
import { hasLocalChanges, restoreCheckpoint } from "./restore";

function isNoSessionInvocation(): boolean {
	return process.argv.includes("--no-session");
}

async function checkDirtyRepo(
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
	const choice = await ctx.ui.select(`You have ${changedFiles} uncommitted ${noun}.\n${actionLabel} anyway?`, [
		"Yes, proceed anyway",
		"No, let me commit first",
	]);

	if (choice !== "Yes, proceed anyway") {
		ctx.ui.notify("Commit your changes first", "warning");
		return { cancel: true };
	}

	return undefined;
}

function describeSource(resolution: ResolvedCheckpoint): string {
	if (resolution.exact) return "the selected entry";
	return `the nearest earlier checkpoint (${resolution.checkpoint.entryId.slice(0, 8)})`;
}

export async function maybeRestoreCode(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	index: CheckpointIndex,
	targetEntryId: string,
	mode: RestoreMode,
	actionLabel: string,
): Promise<{ cancel: boolean } | undefined> {
	if (mode === "off") return undefined;

	const resolution = resolveCheckpoint(index, ctx.sessionManager.getBranch(), targetEntryId);
	if (!resolution) {
		if (ctx.hasUI) {
			ctx.ui.notify(`No code checkpoint for ${actionLabel.toLowerCase()}; files left unchanged.`, "warning");
		}
		return undefined;
	}

	const trackedOnly = resolution.checkpoint.kind === "stash" ? "\nUntracked files are not part of a checkpoint." : "";

	if (mode === "ask") {
		if (!ctx.hasUI) return undefined;
		const choice = await ctx.ui.select(
			`${actionLabel}: restore code state from ${describeSource(resolution)}?${trackedOnly}`,
			["No, keep current code", "Yes, restore code"],
		);
		if (choice !== "Yes, restore code") return undefined;
	}

	// Headless runs cannot ask, and a silent restore would move the working tree into a
	// stash the user never sees. Refuse instead of guessing, matching the old behavior.
	if (mode === "auto" && !ctx.hasUI) {
		const dirty = await hasLocalChanges(pi, ctx.cwd);
		if (dirty) {
			console.warn(
				`[session-guard] Refusing ${actionLabel.toLowerCase()} code restore: the working tree has uncommitted changes.`,
			);
			return { cancel: true };
		}
	}

	const result = await restoreCheckpoint(pi, ctx.cwd, resolution.checkpoint);
	if (result.error) {
		if (ctx.hasUI) ctx.ui.notify(`Code restore failed: ${result.error}`, "error");
		return { cancel: true };
	}

	if (ctx.hasUI) {
		ctx.ui.notify(`Code restored from ${describeSource(resolution)}.${trackedOnly}`, "info");
		if (result.safetyStashRef) {
			ctx.ui.notify(`Local changes saved before restore: ${result.safetyStashRef}`, "warning");
		}
	}

	return undefined;
}

export default function (pi: ExtensionAPI) {
	let settings = DEFAULT_SETTINGS;
	let checkpoints: CheckpointIndex = { byEntry: new Map() };

	const reload = (ctx: ExtensionContext) => {
		settings = loadSettings(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
		checkpoints = indexCheckpoints(ctx.sessionManager.getBranch());
	};

	const canCapture = (ctx: ExtensionContext): boolean =>
		shouldCaptureCheckpoints(settings) && !isNoSessionInvocation() && !!ctx.sessionManager.getSessionFile();

	pi.on("session_start", async (_event, ctx) => {
		reload(ctx);
		await pruneCheckpointRefs(
			pi,
			ctx.cwd,
			ctx.sessionManager.getSessionDir(),
			ctx.sessionManager.getSessionId(),
			settings.checkpointRetentionDays,
		);
	});
	pi.on("session_tree", async (_event, ctx) => reload(ctx));

	pi.on("turn_start", async (_event, ctx) => {
		if (!canCapture(ctx)) return;
		await captureCheckpoint(pi, ctx, checkpoints);
	});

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
		const actionLabel = isClone ? "Clone session" : "Fork session";
		const dirty = await checkDirtyRepo(pi, ctx, settings, isClone ? "clone" : "fork");
		if (dirty?.cancel) return { cancel: true };

		if (ctx.hasUI && settings.confirmFork) {
			const confirmLabel = isClone ? "Yes, create clone" : "Yes, create fork";
			const choice = await ctx.ui.select(`${isClone ? "Clone" : "Fork"} session?`, [
				confirmLabel,
				"No, stay in current session",
			]);
			if (choice !== confirmLabel) {
				ctx.ui.notify(isClone ? "Clone cancelled" : "Fork cancelled", "info");
				return { cancel: true };
			}
		}

		const restore = await maybeRestoreCode(
			pi,
			ctx,
			checkpoints,
			event.entryId,
			settings.restoreCodeOnFork,
			actionLabel,
		);
		if (restore?.cancel) return { cancel: true };

		return undefined;
	});

	pi.on("session_before_tree", async (event, ctx) => {
		const dirty = await checkDirtyRepo(pi, ctx, settings, "tree navigation");
		if (dirty?.cancel) return { cancel: true };

		const restore = await maybeRestoreCode(
			pi,
			ctx,
			checkpoints,
			event.preparation.targetId,
			settings.restoreCodeOnTree,
			"Tree navigation",
		);
		if (restore?.cancel) return { cancel: true };

		return undefined;
	});
}
