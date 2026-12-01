/**
 * Settings for the session guard extension.
 *
 * Pi has no extension settings namespace (`pi.getSettings()` returns only the typed
 * `settings.json` schema), so the extension reads its own JSONC file:
 *
 *   ~/.pi/agent/session-guard.jsonc   global
 *   <cwd>/.pi/session-guard.jsonc     project-local, honored only for trusted projects
 *
 * Unknown keys and invalid values are ignored and fall back to the default; a broken
 * config must never block session work.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseJsonc } from "./jsonc";

export type DirtyRepoPolicy = "off" | "warn" | "block";
export type RestoreMode = "off" | "ask" | "auto";

export interface SessionGuardSettings {
	/** Prompt before /new clears the current session. */
	confirmNewSession: boolean;
	/** Prompt before /resume replaces a session that already has messages. */
	confirmSwitchSession: boolean;
	/** Prompt before /fork or /clone creates a branch. */
	confirmFork: boolean;
	/** What to do about uncommitted changes before switching context. */
	dirtyRepo: DirtyRepoPolicy;
	/** Restore saved code state before /fork or /clone. */
	restoreCodeOnFork: RestoreMode;
	/** Restore saved code state before /tree navigation. */
	restoreCodeOnTree: RestoreMode;
	/** Days to keep checkpoint refs for a live session; 0 keeps them until the session is deleted. */
	checkpointRetentionDays: number;
}

export const DEFAULT_SETTINGS: SessionGuardSettings = {
	confirmNewSession: false,
	confirmSwitchSession: false,
	confirmFork: false,
	dirtyRepo: "off",
	restoreCodeOnFork: "off",
	restoreCodeOnTree: "off",
	checkpointRetentionDays: 30,
};

const CONFIG_FILE = "session-guard.jsonc";

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function pickOneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function pickDays(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
	return Math.floor(value);
}

export function parseSettings(raw: unknown): SessionGuardSettings {
	const record = isRecord(raw) ? raw : {};
	const defaults = DEFAULT_SETTINGS;
	return {
		confirmNewSession: pickBoolean(record.confirmNewSession, defaults.confirmNewSession),
		confirmSwitchSession: pickBoolean(record.confirmSwitchSession, defaults.confirmSwitchSession),
		confirmFork: pickBoolean(record.confirmFork, defaults.confirmFork),
		dirtyRepo: pickOneOf(record.dirtyRepo, ["off", "warn", "block"], defaults.dirtyRepo),
		restoreCodeOnFork: pickOneOf(record.restoreCodeOnFork, ["off", "ask", "auto"], defaults.restoreCodeOnFork),
		restoreCodeOnTree: pickOneOf(record.restoreCodeOnTree, ["off", "ask", "auto"], defaults.restoreCodeOnTree),
		checkpointRetentionDays: pickDays(record.checkpointRetentionDays, defaults.checkpointRetentionDays),
	};
}

function readConfigFile(filePath: string): Record<string, unknown> {
	try {
		const parsed = parseJsonc(fs.readFileSync(filePath, "utf-8"));
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function loadSettings(cwd: string, options: { projectTrusted: boolean }): SessionGuardSettings {
	const globalConfig = readConfigFile(path.join(getAgentDir(), CONFIG_FILE));
	const projectConfig = options.projectTrusted ? readConfigFile(path.join(cwd, ".pi", CONFIG_FILE)) : {};

	return parseSettings({ ...globalConfig, ...projectConfig });
}

export function shouldCaptureCheckpoints(settings: SessionGuardSettings): boolean {
	return settings.restoreCodeOnFork !== "off" || settings.restoreCodeOnTree !== "off";
}
