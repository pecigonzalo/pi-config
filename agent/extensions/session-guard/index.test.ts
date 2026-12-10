import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SETTINGS, type SessionGuardSettings } from "./config";
import { checkDirtyRepo } from "./index";

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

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

function makeCtx(
	hasUI: boolean,
	choice = "Yes, proceed anyway",
): {
	ctx: ExtensionContext;
	notifications: string[];
	prompts: string[];
} {
	const notifications: string[] = [];
	const prompts: string[] = [];
	const ctx = {
		cwd: "/cwd",
		hasUI,
		ui: {
			notify: (message: string) => notifications.push(message),
			select: async (message: string) => {
				prompts.push(message);
				return choice;
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, notifications, prompts };
}

function statusResponder(status: string): (args: string[]) => ExecResult | undefined {
	return (args) => {
		if (args.join(" ") === "status --porcelain") return { code: 0, stdout: status, stderr: "" };
		return undefined;
	};
}

function settings(overrides: Partial<SessionGuardSettings>): SessionGuardSettings {
	return { ...DEFAULT_SETTINGS, ...overrides };
}

describe("checkDirtyRepo", () => {
	it("does nothing when the policy is off", async () => {
		const { pi, calls } = makePi(() => undefined);
		const { ctx } = makeCtx(true);

		expect(await checkDirtyRepo(pi, ctx, settings({ dirtyRepo: "off" }), "fork")).toBeUndefined();
		expect(calls).toEqual([]);
	});

	it("ignores a clean tree and a directory outside git", async () => {
		const clean = makePi(statusResponder(""));
		expect(
			await checkDirtyRepo(clean.pi, makeCtx(true).ctx, settings({ dirtyRepo: "block" }), "fork"),
		).toBeUndefined();

		const outside = makePi(() => ({ code: 128, stdout: "", stderr: "not a repository" }));
		expect(
			await checkDirtyRepo(outside.pi, makeCtx(true).ctx, settings({ dirtyRepo: "block" }), "fork"),
		).toBeUndefined();
	});

	it("cancels on a dirty tree when the user declines", async () => {
		const { pi } = makePi(statusResponder(" M a.ts\n M b.ts\n"));
		const { ctx, prompts, notifications } = makeCtx(true, "No, let me commit first");

		expect(await checkDirtyRepo(pi, ctx, settings({ dirtyRepo: "warn" }), "fork")).toEqual({ cancel: true });
		expect(prompts[0]).toContain("2 uncommitted files");
		expect(prompts[0]).toContain("Code changes are not reverted.");
		expect(notifications).toEqual(["Commit your changes first"]);
	});

	it("proceeds on a dirty tree when the user accepts", async () => {
		const { pi } = makePi(statusResponder(" M a.ts\n"));
		const { ctx, prompts } = makeCtx(true, "Yes, proceed anyway");

		expect(await checkDirtyRepo(pi, ctx, settings({ dirtyRepo: "warn" }), "fork")).toBeUndefined();
		expect(prompts[0]).toContain("1 uncommitted file.");
	});

	it("blocks a dirty tree without prompting under the block policy", async () => {
		const { pi } = makePi(statusResponder(" M a.ts\n"));
		const { ctx, notifications, prompts } = makeCtx(true);

		expect(await checkDirtyRepo(pi, ctx, settings({ dirtyRepo: "block" }), "tree navigation")).toEqual({
			cancel: true,
		});
		expect(prompts).toEqual([]);
		expect(notifications[0]).toContain("Commit or stash before tree navigation");
	});

	it("cancels without a UI instead of asking", async () => {
		const { pi } = makePi(statusResponder(" M a.ts\n"));
		const { ctx, prompts } = makeCtx(false);

		expect(await checkDirtyRepo(pi, ctx, settings({ dirtyRepo: "warn" }), "fork")).toEqual({ cancel: true });
		expect(prompts).toEqual([]);
	});
});
