import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_SETTINGS, loadSettings, parseSettings, shouldCaptureCheckpoints } from "./config";

describe("session-guard settings", () => {
	it("falls back to defaults for missing or invalid values", () => {
		expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		expect(parseSettings("nope")).toEqual(DEFAULT_SETTINGS);
		expect(
			parseSettings({ dirtyRepo: "loud", restoreCodeOnFork: 3, confirmFork: "yes", checkpointRetentionDays: -1 }),
		).toEqual(DEFAULT_SETTINGS);
	});

	it("keeps valid values", () => {
		const settings = parseSettings({
			confirmNewSession: true,
			confirmSwitchSession: true,
			confirmFork: true,
			dirtyRepo: "block",
			restoreCodeOnFork: "auto",
			restoreCodeOnTree: "ask",
			checkpointRetentionDays: 7,
		});
		expect(settings).toEqual({
			confirmNewSession: true,
			confirmSwitchSession: true,
			confirmFork: true,
			dirtyRepo: "block",
			restoreCodeOnFork: "auto",
			restoreCodeOnTree: "ask",
			checkpointRetentionDays: 7,
		});
	});

	it("captures checkpoints only when a restore mode is enabled", () => {
		expect(shouldCaptureCheckpoints(DEFAULT_SETTINGS)).toBe(false);
		expect(shouldCaptureCheckpoints({ ...DEFAULT_SETTINGS, restoreCodeOnFork: "ask" })).toBe(true);
		expect(shouldCaptureCheckpoints({ ...DEFAULT_SETTINGS, restoreCodeOnTree: "auto" })).toBe(true);
	});

	it("ignores project config unless the project is trusted", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-guard-"));
		fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(dir, ".pi", "session-guard.jsonc"), '{ "dirtyRepo": "block" }');

		try {
			expect(loadSettings(dir, { projectTrusted: false }).dirtyRepo).not.toBe("block");
			expect(loadSettings(dir, { projectTrusted: true }).dirtyRepo).toBe("block");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
