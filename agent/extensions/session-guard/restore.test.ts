import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Checkpoint } from "./checkpoints";
import { restoreCheckpoint } from "./restore";

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

type Responder = (args: string[]) => ExecResult | undefined;

function makePi(respond: Responder): { pi: ExtensionAPI; calls: string[] } {
	const calls: string[] = [];
	const exec = async (_command: string, args: string[]): Promise<ExecResult> => {
		calls.push(args.join(" "));
		const result = respond(args);
		if (!result) throw new Error(`Unexpected command: ${args.join(" ")}`);
		return result;
	};
	return { pi: { exec } as unknown as ExtensionAPI, calls };
}

const commitCheckpoint: Checkpoint = {
	entryId: "e1",
	ref: "abc123",
	kind: "commit",
	fingerprint: "f1",
};

const stashCheckpoint: Checkpoint = { ...commitCheckpoint, ref: "def456", kind: "stash" };

describe("restoreCheckpoint", () => {
	it("refuses to touch the tree when the ref is missing", async () => {
		const { pi, calls } = makePi((args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet abc123^{tree}") return { code: 1, stdout: "", stderr: "" };
			return undefined;
		});

		const result = await restoreCheckpoint(pi, "/cwd", commitCheckpoint);

		expect(result.error).toContain("missing or invalid");
		expect(calls).toEqual(["rev-parse --show-toplevel", "rev-parse --verify --quiet abc123^{tree}"]);
	});

	it("restores tracked paths without stashing a clean tree", async () => {
		const { pi, calls } = makePi((args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet abc123^{tree}") return { code: 0, stdout: "tree\n", stderr: "" };
			if (joined === "status --porcelain --untracked-files=all") return { code: 0, stdout: "", stderr: "" };
			if (joined === "restore --source=abc123 --staged --worktree -- .") {
				return { code: 0, stdout: "", stderr: "" };
			}
			return undefined;
		});

		const result = await restoreCheckpoint(pi, "/cwd", commitCheckpoint);

		expect(result).toEqual({ safetyStashRef: undefined });
		expect(calls.some((call) => call.startsWith("stash push"))).toBe(false);
		expect(calls).toContain("restore --source=abc123 --staged --worktree -- .");
	});

	it("stashes local changes before restoring and reports the stash ref", async () => {
		const { pi, calls } = makePi((args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet def456^{commit}") return { code: 0, stdout: "c\n", stderr: "" };
			if (joined === "rev-list --parents -n 1 def456") {
				return { code: 0, stdout: "def456 p1 p2\n", stderr: "" };
			}
			if (joined === "status --porcelain --untracked-files=all")
				return { code: 0, stdout: " M a.ts\n", stderr: "" };
			if (joined.startsWith("stash push")) return { code: 0, stdout: "Saved\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet stash@{0}") return { code: 0, stdout: "safe1\n", stderr: "" };
			if (joined === "stash apply --index def456") return { code: 0, stdout: "", stderr: "" };
			return undefined;
		});

		const result = await restoreCheckpoint(pi, "/cwd", stashCheckpoint);

		expect(result).toEqual({ safetyStashRef: "safe1" });
		const stashIndex = calls.findIndex((call) => call.startsWith("stash push"));
		const applyIndex = calls.indexOf("stash apply --index def456");
		expect(stashIndex).toBeGreaterThan(-1);
		expect(applyIndex).toBeGreaterThan(stashIndex);
	});

	it("keeps the safety stash ref when the restore itself fails", async () => {
		const { pi } = makePi((args) => {
			const joined = args.join(" ");
			if (joined === "rev-parse --show-toplevel") return { code: 0, stdout: "/repo\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet abc123^{tree}") return { code: 0, stdout: "tree\n", stderr: "" };
			if (joined === "status --porcelain --untracked-files=all")
				return { code: 0, stdout: " M a.ts\n", stderr: "" };
			if (joined.startsWith("stash push")) return { code: 0, stdout: "Saved\n", stderr: "" };
			if (joined === "rev-parse --verify --quiet stash@{0}") return { code: 0, stdout: "safe1\n", stderr: "" };
			if (joined.startsWith("restore --source=abc123")) return { code: 1, stdout: "", stderr: "conflict" };
			return undefined;
		});

		const result = await restoreCheckpoint(pi, "/cwd", commitCheckpoint);

		expect(result.error).toContain("git restore failed: conflict");
		expect(result.safetyStashRef).toBe("safe1");
	});

	it("reports when the working directory is not a git repository", async () => {
		const { pi } = makePi(() => ({ code: 128, stdout: "", stderr: "nope" }));
		expect(await restoreCheckpoint(pi, "/cwd", commitCheckpoint)).toEqual({
			error: "Not inside a git repository.",
			safetyStashRef: undefined,
		});
	});
});
