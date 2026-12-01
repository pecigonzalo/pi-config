/**
 * Git checkpoints for the session guard.
 *
 * A checkpoint records the working tree of the git repository at the moment a turn
 * started, anchored to the last session entry that existed then. Resolution walks the
 * branch from the target entry towards the root and returns the nearest checkpoint, so
 * one record per turn covers every entry inside that turn.
 *
 * Clean trees are recorded as the HEAD commit. Dirty trees use `git stash create`, which
 * snapshots tracked files without touching the working tree; untracked files are not part
 * of a checkpoint.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export type CheckpointKind = "commit" | "stash";

export interface Checkpoint {
	/** Last session entry persisted before the turn this capture belongs to. */
	entryId: string;
	/** Commit or stash commit holding the working tree at that moment. */
	ref: string;
	kind: CheckpointKind;
	/** Hash of HEAD plus porcelain status; equal fingerprints mean equal state. */
	fingerprint: string;
}

export interface CheckpointIndex {
	byEntry: Map<string, Checkpoint>;
	/** Most recently appended checkpoint, used to skip captures that change nothing. */
	last?: Checkpoint;
}

export interface ResolvedCheckpoint {
	checkpoint: Checkpoint;
	exact: boolean;
}

export const CHECKPOINT_ENTRY_TYPE = "session-guard-checkpoint";

const CHECKPOINT_MESSAGE_PREFIX = "pi-session-guard";

/** FNV-1a, enough to compare two git status snapshots without keeping the text. */
function fingerprint(text: string): string {
	let value = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		value ^= text.charCodeAt(i);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return value.toString(16).padStart(8, "0");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function parseCheckpoint(data: unknown): Checkpoint | undefined {
	if (!data || typeof data !== "object") return undefined;

	const record = data as Record<string, unknown>;
	const { entryId, ref, kind, fingerprint: stored } = record;

	if (typeof entryId !== "string" || entryId.length === 0) return undefined;
	if (typeof ref !== "string" || ref.length === 0) return undefined;
	if (kind !== "commit" && kind !== "stash") return undefined;
	if (typeof stored !== "string" || stored.length === 0) return undefined;

	return { entryId, ref, kind, fingerprint: stored };
}

export function indexCheckpoints(entries: SessionEntry[]): CheckpointIndex {
	const byEntry = new Map<string, Checkpoint>();
	let last: Checkpoint | undefined;

	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY_TYPE) continue;
		const checkpoint = parseCheckpoint(entry.data);
		if (!checkpoint) continue;
		byEntry.set(checkpoint.entryId, checkpoint);
		last = checkpoint;
	}

	return { byEntry, last };
}

export function resolveCheckpoint(
	index: CheckpointIndex,
	entries: SessionEntry[],
	targetEntryId: string,
): ResolvedCheckpoint | undefined {
	const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
	let current = byId.get(targetEntryId);

	while (current) {
		const checkpoint = index.byEntry.get(current.id);
		if (checkpoint) return { checkpoint, exact: current.id === targetEntryId };
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}

	return undefined;
}

async function resolveRepoRoot(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
	const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	const root = result.stdout.trim();
	if (result.code !== 0 || root.length === 0) return undefined;
	return root;
}

export interface CreatedCheckpoint {
	checkpoint: Checkpoint;
	repoRoot: string;
}

/**
 * Snapshot the repository at `cwd`. Returns undefined when the state matches
 * `previous`, when the directory is not a git repository, or when git fails.
 */
export async function createCheckpoint(
	pi: ExtensionAPI,
	cwd: string,
	entryId: string,
	previous: Checkpoint | undefined,
): Promise<CreatedCheckpoint | undefined> {
	const repoRoot = await resolveRepoRoot(pi, cwd);
	if (!repoRoot) return undefined;

	const head = await pi.exec("git", ["rev-parse", "HEAD"], { cwd: repoRoot });
	const headRef = head.stdout.trim();
	if (head.code !== 0 || headRef.length === 0) return undefined;

	const status = await pi.exec("git", ["status", "--porcelain"], { cwd: repoRoot });
	if (status.code !== 0) return undefined;

	const stateFingerprint = fingerprint(`${headRef}\n${status.stdout}`);
	if (previous?.fingerprint === stateFingerprint) return undefined;

	if (status.stdout.trim().length === 0) {
		return { checkpoint: { entryId, ref: headRef, kind: "commit", fingerprint: stateFingerprint }, repoRoot };
	}

	const stash = await pi.exec("git", ["stash", "create", `${CHECKPOINT_MESSAGE_PREFIX} ${entryId}`], {
		cwd: repoRoot,
	});
	const stashRef = stash.stdout.trim();
	if (stash.code !== 0 || stashRef.length === 0) {
		console.warn(
			`[session-guard] Skipping checkpoint: git stash create failed. ${stash.stderr.trim() || stash.stdout.trim()}`,
		);
		return undefined;
	}

	return { checkpoint: { entryId, ref: stashRef, kind: "stash", fingerprint: stateFingerprint }, repoRoot };
}

/**
 * Capture a checkpoint for the current turn boundary and persist it as a session entry.
 *
 * Capture never throws: a failed snapshot must not interrupt a turn.
 */
export async function captureCheckpoint(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	index: CheckpointIndex,
): Promise<Checkpoint | undefined> {
	const sessionFile = ctx.sessionManager.getSessionFile();
	const entryId = ctx.sessionManager.getLeafEntry()?.id;
	if (!sessionFile || !entryId) return undefined;

	try {
		const created = await createCheckpoint(pi, ctx.cwd, entryId, index.last);
		if (!created) return undefined;

		// A reload or session replacement can land while git runs. The checkpoint then
		// belongs to the old runtime, so drop it instead of writing through a stale ctx.
		if (ctx.sessionManager.getSessionFile() !== sessionFile) return undefined;

		pi.appendEntry(CHECKPOINT_ENTRY_TYPE, created.checkpoint);
		index.byEntry.set(created.checkpoint.entryId, created.checkpoint);
		index.last = created.checkpoint;
		return created.checkpoint;
	} catch (error) {
		console.warn(`[session-guard] Failed to capture checkpoint: ${errorMessage(error)}`);
		return undefined;
	}
}
