import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Checkpoint } from "./checkpoints";
import { maybeRestoreCode } from "./index";

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

const checkpoint: Checkpoint = { entryId: "a1", ref: "abc123", kind: "commit", fingerprint: "f1" };

const entries = [
	{ id: "a1", parentId: null, type: "message", timestamp: "", message: { role: "user" } },
	{ id: "b1", parentId: "a1", type: "message", timestamp: "", message: { role: "assistant" } },
] as unknown as SessionEntry[];

function makePi(respond: (args: string[]) => ExecResult | undefined): { pi: ExtensionAPI; calls: string[] } {
	const calls: string[] = [];
	const exec = async (_command: string, args: string[]): Promise<ExecResult> => {
		calls.push(args.join(" "));
		const result = respond(args);
		if (!result) throw new Error(`Unexpected command: ${args.join(" ")}`);
		return result;
	};
	return { pi: { exec } as unknown as ExtensionAPI, calls };
}

function makeCtx(hasUI: boolean): ExtensionContext {
	return {
		cwd: "/cwd",
		hasUI,
		sessionManager: { getBranch: () => entries },
		ui: {
			notify: () => {},
			select: async () => "Yes, restore code",
		},
	} as unknown as ExtensionContext;
}

function repoResponder(status: string): (args: string[]) => ExecResult | undefined {
	return (args) => {
		const joined = args.join(" ");
		if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
		if (joined === "status --porcelain") return { code: 0, stdout: status, stderr: "" };
		return undefined;
	};
}

describe("maybeRestoreCode", () => {
	it("does nothing when the restore mode is off", async () => {
		const { pi, calls } = makePi(() => undefined);
		const result = await maybeRestoreCode(
			pi,
			makeCtx(true),
			{ byEntry: new Map([["a1", checkpoint]]), last: checkpoint },
			"b1",
			"off",
			"Fork session",
		);

		expect(result).toBeUndefined();
		expect(calls).toEqual([]);
	});

	it("refuses automatic restore in headless runs when the tree is dirty", async () => {
		const { pi, calls } = makePi(repoResponder(" M a.ts\n"));
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		let result;
		try {
			result = await maybeRestoreCode(
				pi,
				makeCtx(false),
				{ byEntry: new Map([["a1", checkpoint]]), last: checkpoint },
				"b1",
				"auto",
				"Fork session",
			);
		} finally {
			console.warn = originalWarn;
		}

		expect(result).toEqual({ cancel: true });
		expect(calls.some((call) => call.startsWith("restore"))).toBe(false);
		expect(warnings).toHaveLength(1);
	});

	it("restores automatically in headless runs when the tree is clean", async () => {
		const { pi, calls } = makePi((args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --verify --quiet abc123^{tree}") return { code: 0, stdout: "t\n", stderr: "" };
			if (joined === "status --porcelain --untracked-files=all") return { code: 0, stdout: "", stderr: "" };
			if (joined.startsWith("restore --source=abc123")) return { code: 0, stdout: "", stderr: "" };
			return repoResponder("")(args);
		});

		const result = await maybeRestoreCode(
			pi,
			makeCtx(false),
			{ byEntry: new Map([["a1", checkpoint]]), last: checkpoint },
			"b1",
			"auto",
			"Fork session",
		);

		expect(result).toBeUndefined();
		expect(calls).toContain("restore --source=abc123 --staged --worktree -- .");
	});
});
