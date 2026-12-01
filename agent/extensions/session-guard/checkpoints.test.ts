import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	CHECKPOINT_ENTRY_TYPE,
	CHECKPOINT_REF_PREFIX,
	type Checkpoint,
	captureCheckpoint,
	createCheckpoint,
	indexCheckpoints,
	parseCheckpoint,
	pruneCheckpointRefs,
	resolveCheckpoint,
} from "./checkpoints";

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

type Responder = (command: string, args: string[]) => ExecResult | undefined;

function makePi(respond: Responder): { pi: ExtensionAPI; calls: string[] } {
	const calls: string[] = [];
	const exec = async (command: string, args: string[]): Promise<ExecResult> => {
		calls.push(`${command} ${args.join(" ")}`);
		const result = respond(command, args);
		if (!result) throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
		return result;
	};
	return { pi: { exec } as unknown as ExtensionAPI, calls };
}

function cleanRepo(head = "headsha"): Responder {
	return (_command, args) => {
		const joined = args.join(" ");
		if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
		if (joined === "rev-parse HEAD") return { code: 0, stdout: `${head}\n`, stderr: "" };
		if (joined === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
		return undefined;
	};
}

function entry(id: string, parentId: string | null, extra: Record<string, unknown> = {}): SessionEntry {
	return {
		id,
		parentId,
		type: "message",
		timestamp: "",
		message: { role: "user" },
		...extra,
	} as unknown as SessionEntry;
}

function checkpointEntry(id: string, parentId: string | null, data: Checkpoint): SessionEntry {
	return {
		id,
		parentId,
		type: "custom",
		customType: CHECKPOINT_ENTRY_TYPE,
		timestamp: "",
		data,
	} as unknown as SessionEntry;
}

describe("createCheckpoint", () => {
	it("records HEAD for a clean tree", async () => {
		const { pi, calls } = makePi(cleanRepo());
		const created = await createCheckpoint(pi, "/cwd", "e1", undefined);

		expect(created?.repoRoot).toBe("/repo");
		expect(created?.checkpoint).toMatchObject({ entryId: "e1", ref: "headsha", kind: "commit" });
		expect(calls).not.toContain("git stash create pi-session-guard e1");
	});

	it("records a stash commit for a dirty tree", async () => {
		const responder: Responder = (command, args) => {
			const joined = args.join(" ");
			if (joined === "status --porcelain") return { code: 0, stdout: " M a.ts\n", stderr: "" };
			if (joined === "stash create pi-session-guard e1") return { code: 0, stdout: "stashsha\n", stderr: "" };
			return cleanRepo()(command, args);
		};
		const { pi } = makePi(responder);
		const created = await createCheckpoint(pi, "/cwd", "e1", undefined);

		expect(created?.checkpoint).toMatchObject({ ref: "stashsha", kind: "stash" });
	});

	it("skips capture when the state fingerprint is unchanged", async () => {
		const first = await createCheckpoint(makePi(cleanRepo()).pi, "/cwd", "e1", undefined);
		const { pi, calls } = makePi(cleanRepo());

		expect(await createCheckpoint(pi, "/cwd", "e2", first?.checkpoint)).toBeUndefined();
		expect(calls).not.toContain("git stash create pi-session-guard e2");
	});

	it("does not record a checkpoint when the tree changed but git cannot stash", async () => {
		const responder: Responder = (command, args) => {
			const joined = args.join(" ");
			if (joined === "status --porcelain") return { code: 0, stdout: " M a.ts\n", stderr: "" };
			if (joined.startsWith("stash create")) return { code: 1, stdout: "", stderr: "stash failed" };
			return cleanRepo()(command, args);
		};
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		try {
			expect(await createCheckpoint(makePi(responder).pi, "/cwd", "e1", undefined)).toBeUndefined();
		} finally {
			console.warn = originalWarn;
		}

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("stash create failed");
	});

	it("returns undefined outside a git repository", async () => {
		const { pi } = makePi(() => ({ code: 128, stdout: "", stderr: "not a repository" }));
		expect(await createCheckpoint(pi, "/cwd", "e1", undefined)).toBeUndefined();
	});
});

describe("captureCheckpoint", () => {
	const entries = [entry("u1", null)];
	const sessionFile = "/sessions/s.jsonl";

	function makeCtx(state: { sessionFile: string | undefined }, leafId = "u1"): ExtensionContext {
		return {
			cwd: "/cwd",
			sessionManager: {
				getSessionFile: () => state.sessionFile,
				getLeafEntry: () => ({ id: leafId }),
				getSessionId: () => "sess1",
				getBranch: () => entries,
			},
		} as unknown as ExtensionContext;
	}

	it("appends the checkpoint and updates the index", async () => {
		const appended: Array<{ customType: string; data: unknown }> = [];
		const { pi } = makePi((command, args) => {
			if (args[0] === "update-ref") return { code: 0, stdout: "", stderr: "" };
			return cleanRepo()(command, args);
		});
		const withAppend = {
			exec: (pi as unknown as { exec: Responder }).exec,
			appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		} as unknown as ExtensionAPI;

		const index = indexCheckpoints([]);
		const checkpoint = await captureCheckpoint(withAppend, makeCtx({ sessionFile }), index);

		expect(checkpoint?.entryId).toBe("u1");
		expect(appended).toHaveLength(1);
		expect(appended[0]?.customType).toBe(CHECKPOINT_ENTRY_TYPE);
		expect(index.byEntry.get("u1")?.ref).toBe("headsha");
		expect(index.last?.ref).toBe("headsha");
	});

	it("pins the checkpoint as a ref so git gc cannot drop it", async () => {
		const { pi, calls } = makePi((command, args) => {
			if (args.join(" ") === "update-ref refs/pi/checkpoints/sess1/u1 headsha") {
				return { code: 0, stdout: "", stderr: "" };
			}
			return cleanRepo()(command, args);
		});
		const withAppend = {
			exec: (pi as unknown as { exec: Responder }).exec,
			appendEntry: () => {},
		} as unknown as ExtensionAPI;

		await captureCheckpoint(withAppend, makeCtx({ sessionFile }), indexCheckpoints([]));

		expect(calls).toContain("git update-ref refs/pi/checkpoints/sess1/u1 headsha");
	});

	it("drops the checkpoint when the session is replaced mid-capture", async () => {
		const state = { sessionFile };
		const appended: unknown[] = [];
		const responder: Responder = (command, args) => {
			const joined = args.join(" ");
			if (joined === "status --porcelain") return { code: 0, stdout: " M a.ts\n", stderr: "" };
			if (joined === "stash create pi-session-guard u1") {
				state.sessionFile = "/sessions/other.jsonl";
				return { code: 0, stdout: "stashsha\n", stderr: "" };
			}
			return cleanRepo()(command, args);
		};
		const { pi, calls } = makePi(responder);
		const withAppend = {
			exec: (pi as unknown as { exec: Responder }).exec,
			appendEntry: (_customType: string, data: unknown) => appended.push(data),
		} as unknown as ExtensionAPI;

		const result = await captureCheckpoint(withAppend, makeCtx(state), indexCheckpoints([]));

		expect(result).toBeUndefined();
		expect(appended).toHaveLength(0);
		expect(calls).toContain("git stash create pi-session-guard u1");
	});
});

describe("pruneCheckpointRefs", () => {
	it("drops refs for sessions that no longer exist and keeps the rest", async () => {
		const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-guard-refs-"));
		fs.writeFileSync(path.join(sessionDir, "2026-01-01T00-00-00-000Z_sess1.jsonl"), "");

		try {
			const { pi, calls } = makePi((_command, args) => {
				const joined = args.join(" ");
				if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
				if (joined.startsWith("for-each-ref")) {
					const now = Math.floor(Date.now() / 1000);
					return {
						code: 0,
						stdout: [
							`${CHECKPOINT_REF_PREFIX}/sess1/u1 ${now}`,
							`${CHECKPOINT_REF_PREFIX}/sess2/u2 ${now}`,
							`${CHECKPOINT_REF_PREFIX}/sess3/u3 ${now}`,
							"",
						].join("\n"),
						stderr: "",
					};
				}
				if (joined.startsWith("update-ref -d")) return { code: 0, stdout: "", stderr: "" };
				return undefined;
			});

			await pruneCheckpointRefs(pi, "/cwd", sessionDir, "sess3", 0);

			const deleted = calls.filter((call) => call.startsWith("git update-ref -d"));
			expect(deleted).toEqual([`git update-ref -d ${CHECKPOINT_REF_PREFIX}/sess2/u2`]);
		} finally {
			fs.rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("drops refs older than the retention window for live sessions", async () => {
		const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-guard-refs-"));
		fs.writeFileSync(path.join(sessionDir, "2026-01-01T00-00-00-000Z_sess1.jsonl"), "");

		try {
			const now = Math.floor(Date.now() / 1000);
			const { pi, calls } = makePi((_command, args) => {
				const joined = args.join(" ");
				if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
				if (joined.startsWith("for-each-ref")) {
					return {
						code: 0,
						stdout: [
							`${CHECKPOINT_REF_PREFIX}/sess1/fresh ${now}`,
							`${CHECKPOINT_REF_PREFIX}/sess1/stale ${now - 40 * 86_400}`,
							"",
						].join("\n"),
						stderr: "",
					};
				}
				if (joined.startsWith("update-ref -d")) return { code: 0, stdout: "", stderr: "" };
				return undefined;
			});

			await pruneCheckpointRefs(pi, "/cwd", sessionDir, "sess9", 30);

			const deleted = calls.filter((call) => call.startsWith("git update-ref -d"));
			expect(deleted).toEqual([`git update-ref -d ${CHECKPOINT_REF_PREFIX}/sess1/stale`]);
		} finally {
			fs.rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("keeps live refs regardless of age when retention is zero", async () => {
		const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-guard-refs-"));
		fs.writeFileSync(path.join(sessionDir, "2026-01-01T00-00-00-000Z_sess1.jsonl"), "");

		try {
			const old = Math.floor(Date.now() / 1000) - 400 * 86_400;
			const { pi, calls } = makePi((_command, args) => {
				const joined = args.join(" ");
				if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
				if (joined.startsWith("for-each-ref")) {
					return { code: 0, stdout: `${CHECKPOINT_REF_PREFIX}/sess1/old ${old}\n`, stderr: "" };
				}
				if (joined.startsWith("update-ref -d")) return { code: 0, stdout: "", stderr: "" };
				return undefined;
			});

			await pruneCheckpointRefs(pi, "/cwd", sessionDir, "sess9", 0);

			expect(calls.some((call) => call.startsWith("git update-ref -d"))).toBe(false);
		} finally {
			fs.rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("prunes nothing when the session directory is unreadable", async () => {
		const { pi, calls } = makePi((_command, args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
			if (joined.startsWith("for-each-ref")) {
				return { code: 0, stdout: `${CHECKPOINT_REF_PREFIX}/gone/u1\n`, stderr: "" };
			}
			return undefined;
		});
		const originalWarn = console.warn;
		console.warn = () => {};

		try {
			await pruneCheckpointRefs(pi, "/cwd", "/does/not/exist", "sess1", 30);
		} finally {
			console.warn = originalWarn;
		}

		expect(calls.some((call) => call.startsWith("git update-ref -d"))).toBe(false);
	});
});

describe("checkpoint index", () => {
	const stored: Checkpoint = { entryId: "a1", ref: "ref1", kind: "commit", fingerprint: "f1" };
	const entries = [entry("u1", null), entry("a1", "u1"), checkpointEntry("cp1", "a1", stored), entry("b1", "cp1")];

	it("resolves the nearest ancestor checkpoint", () => {
		const index = indexCheckpoints(entries);

		expect(resolveCheckpoint(index, entries, "b1")).toEqual({ checkpoint: stored, exact: false });
		expect(resolveCheckpoint(index, entries, "a1")).toEqual({ checkpoint: stored, exact: true });
		expect(resolveCheckpoint(index, entries, "u1")).toBeUndefined();
	});

	it("rejects malformed stored checkpoints", () => {
		expect(parseCheckpoint(undefined)).toBeUndefined();
		expect(parseCheckpoint({ entryId: "a1" })).toBeUndefined();
		expect(parseCheckpoint({ ...stored, kind: "tag" })).toBeUndefined();
		expect(parseCheckpoint(stored)).toEqual(stored);

		const index = indexCheckpoints([
			checkpointEntry("cp1", null, { ...stored, kind: "tag" } as unknown as Checkpoint),
		]);
		expect(index.byEntry.size).toBe(0);
		expect(index.last).toBeUndefined();
	});
});
