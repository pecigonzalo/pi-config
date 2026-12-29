import { afterAll, afterEach, beforeAll, describe, it, expect, mock, test } from "bun:test";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile as execFileCallback } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	APPROVAL_CLOCK_SKEW_MS,
	approvalsCoverBash,
	approvalsCoverBashCommand,
	approvalsCoverPaths,
	approvalsCoverTool,
	extractApprovalRecords,
	getApprovalsSettings,
} from "./approvals";
import { constrainCodemodePolicy, resolveCodemodePolicy } from "./codemode";
import { GIT_CONFIG_PROTECTED_RESOURCE_MATCH, GIT_HOOKS_PROTECTED_RESOURCE_MATCH } from "./protected-resources";
import {
	canonicalizePath,
	canonicalizePathToken,
	findGitRepoRoot,
	getFilesystemApprovalTargets,
	getMatchTarget,
	getPathInput,
	isPathOutsideCwd,
	isWorkspaceReadExempt,
	matchRule,
	ruleMatch,
} from "./matching";
import { formatPermissionStatus, isFilesystemToolName } from "./shared";
import {
	canAutoApproveParsedBash,
	dangerReasonForCommandText,
	dangerReasonForParsedCommand,
	getFirstUnapprovedParsedCommand,
	getFirstBlockedParsedCommand,
	isAllParsedCommandsAllowed,
	isParsedCommandAllowed,
	sandboxFallbackModeForPolicy,
} from "./shell-policy";
import {
	compileSandboxConfig,
	createSandboxedBashOps,
	formatSandboxPromptHint,
	getSandboxTmpDirMode,
	getWorkspaceWritePaths,
	isSandboxWriteAllowedForPath,
	matchSandboxBypassCommand,
	collectSandboxDenialLines,
	runSandboxedCommand,
	SandboxRuntimeAdapter,
} from "./sandbox";
import type { SandboxCommandExecution } from "./sandbox";
import {
	runSandboxedCommandAfterHealthCheck,
	SandboxHealthMonitor,
	shouldProbeSandboxAfterIdle,
} from "./sandbox-lifecycle";
import { parseBashCommand, arityPrefix, isTreeSitterAvailable } from "./shell-parse";
import type { ApprovalRecord, Rule, SandboxManagerLike, SandboxRuntimeConfigLike } from "./shared";

const execFile = promisify(execFileCallback);
const TEST_SCRATCH_DIR = path.join(process.cwd(), ".tmp", "permissions-tests");

/** Directory the mocked `getAgentDir()` resolves to for this test file. */
const MOCKED_AGENT_DIR = "/tmp";
const MOCKED_GLOBAL_CONFIG_PATH = path.join(MOCKED_AGENT_DIR, "permissions.jsonc");
const MOCKED_APPROVALS_PATH = path.join(MOCKED_AGENT_DIR, "permissions-approvals.json");

/**
 * Writes the mocked global permissions config for the duration of `run`.
 * `loadConfig` reads the global file from `getAgentDir()`, which this file mocks to /tmp, so this
 * is how a test opts into project-local config or supplies global settings.
 */
async function withGlobalPermissionsConfig<T>(content: unknown, run: () => T | Promise<T>): Promise<T> {
	const previous = await fs.readFile(MOCKED_GLOBAL_CONFIG_PATH, "utf8").catch(() => undefined);
	await fs.writeFile(MOCKED_GLOBAL_CONFIG_PATH, JSON.stringify(content, null, 2), "utf8");
	try {
		return await run();
	} finally {
		if (previous === undefined) await fs.rm(MOCKED_GLOBAL_CONFIG_PATH, { force: true });
		else await fs.writeFile(MOCKED_GLOBAL_CONFIG_PATH, previous, "utf8");
	}
}

const GIT_REPOSITORY_ENV_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_PREFIX",
] as const;

function gitTestEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of GIT_REPOSITORY_ENV_KEYS) delete env[key];
	return env;
}

function execTestGit(args: string[], cwd: string) {
	return execFile("git", args, { cwd, env: gitTestEnv() });
}

type ParsedBashCommand = Awaited<ReturnType<typeof parseBashCommand>>;

type ParsedBashSubcommand = ParsedBashCommand["commands"][number];

function commandAt(parsed: ParsedBashCommand, index: number): ParsedBashSubcommand {
	const command = parsed.commands[index];
	if (!command) throw new Error(`Expected parsed command at index ${index}`);
	return command;
}

function expectBlocked(result: unknown, reason?: string | RegExp): void {
	const blocked = result as { block?: boolean; reason?: string } | undefined;
	expect(blocked?.block).toBe(true);
	if (reason === undefined) return;
	if (typeof reason === "string") expect(blocked?.reason).toBe(reason);
	else expect(blocked?.reason).toMatch(reason);
}

const DEFAULT_PROTECTED_RESOURCES = {
	denyRead: [] as string[],
	denyWrite: [] as string[],
	workspaceRead: [] as string[],
	readAction: "ask" as const,
	writeAction: "ask" as const,
};

const noopSandboxManager = {
	initialize: async () => {},
	reset: async () => {},
	wrapWithSandbox: async (command: string) => command,
};

let configModule: typeof import("./config");

beforeAll(async () => {
	// A timed-out test can leave the mocked global config behind; start from a clean slate.
	await fs.rm(MOCKED_GLOBAL_CONFIG_PATH, { force: true });
	await fs.rm(MOCKED_APPROVALS_PATH, { force: true });
	const td = process.env.TMPDIR || os.tmpdir();
	await fs.mkdir(td, { recursive: true });
	await fs.rm(TEST_SCRATCH_DIR, { recursive: true, force: true });
	await fs.mkdir(TEST_SCRATCH_DIR, { recursive: true });
	mock.module("@earendil-works/pi-coding-agent", () => ({
		...piCodingAgent,
		getAgentDir: () => "/tmp",
	}));
	configModule = await import("./config");
});

afterAll(async () => {
	await fs.rm(TEST_SCRATCH_DIR, { recursive: true, force: true });
});

describe("permissions config merge", () => {
	it("deep-merges default config with project-local precedence", () => {
		const merged = configModule.mergeDefaultConfig(
			{ mode: "workspace-write", externalPath: "ask", rules: [{ tool: "read", action: "block" }] },
			{ externalPath: "block", rules: [{ tool: "bash", action: "ask" }] },
		);

		expect(merged?.mode).toBe("workspace-write");
		expect(merged?.externalPath).toBe("block");
		expect(merged?.rules?.map((r) => r.tool)).toEqual(["bash", "read"]);
	});

	it("allows the user skill catalog through the built-in default policy", () => {
		const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
		const skillPath = path.join(home, ".agents", "skills", "standards-code", "SKILL.md");
		const policy = configModule.activePolicy({}, "default");

		for (const tool of ["read", "grep", "find", "ls"] as const) {
			const rule = matchRule(policy.rules, tool, { path: skillPath });
			expect(rule?.action).toBe("allow");
			expect(rule?.externalPathAction).toBe("allow");
		}

		expect(matchRule(policy.rules, "write", { path: skillPath })).toBeUndefined();
	});

	it("allows Pi package documentation through the built-in default policy", () => {
		const oldPackageDir = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = "/tmp/pi.package";
		try {
			const policy = configModule.activePolicy({}, "default");
			expect(matchRule(policy.rules, "read", { path: "/tmp/pi.package/README.md" })?.externalPathAction).toBe(
				"allow",
			);
			expect(
				matchRule(policy.rules, "read", { path: "/tmp/pi.package/docs/settings.md" })?.externalPathAction,
			).toBe("allow");
			expect(
				matchRule(policy.rules, "grep", { path: "/tmp/pi.package/examples/demo.ts" })?.externalPathAction,
			).toBe("allow");
			expect(matchRule(policy.rules, "ls", { path: "/tmp/pi.package" })?.externalPathAction).toBe("allow");
			expect(matchRule(policy.rules, "read", { path: "/tmp/pi.package/src/index.ts" })).toBeUndefined();
		} finally {
			if (oldPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = oldPackageDir;
		}
	});

	it("blocks direct writes to Git metadata through the built-in default policy", () => {
		const policy = configModule.activePolicy({}, "default");
		const gitObjectPath = path.join("/repo", ".git", "objects", "new-object");

		for (const tool of ["write", "edit"] as const) {
			const rule = matchRule(policy.rules, tool, { path: gitObjectPath });
			expect(rule?.action).toBe("block");
			expect(rule?.reason).toBe("Git internals");
		}
	});

	it("keeps Git hooks and config covered by protected resources rather than the generic rule", () => {
		const policy = configModule.activePolicy({}, "default");
		const hookPath = path.join("/repo", ".git", "hooks", "pre-commit");
		const configPath = path.join("/repo", ".git", "config");

		for (const tool of ["write", "edit"] as const) {
			// Hooks and config ask so `git checkout -b`, `git push -u`, and `pre-commit install`
			// can proceed after confirmation instead of failing inside git with EPERM.
			const hookRule = matchRule(policy.rules, tool, { path: hookPath });
			expect(hookRule?.action).toBe("ask");
			expect(hookRule?.reason).toBe("Protected resource requires confirmation");

			const configRule = matchRule(policy.rules, tool, { path: configPath });
			expect(configRule?.action).toBe("ask");
			expect(configRule?.reason).toBe("Protected resource requires confirmation");
		}
	});

	it("keeps builtin invariants enforced ahead of user-configured rules", () => {
		const policy = configModule.activePolicy(
			{
				default: {
					rules: [
						{ tool: "write", match: "(^|[/])\\.git[/]", action: "allow", externalPathAction: "allow" },
						{ tool: "edit", match: "(^|[/])\\.git[/]", action: "allow", externalPathAction: "allow" },
					],
				},
			},
			"default",
		);
		const gitObjectPath = path.join("/repo", ".git", "objects", "new-object");

		for (const tool of ["write", "edit"] as const) {
			const rule = matchRule(policy.rules, tool, { path: gitObjectPath });
			expect(rule?.action).toBe("block");
			expect(rule?.reason).toBe("Git internals");
		}
	});

	it("keeps protected resources and invariants when a layer opts out of inheritance", () => {
		const policy = configModule.activePolicy(
			{ profiles: { isolated: { inherit: false, mode: "plan", rules: [{ tool: "write", action: "allow" }] } } },
			"default",
			"isolated",
		);
		const gitObjectPath = path.join("/repo", ".git", "objects", "new-object");

		for (const tool of ["write", "edit"] as const) {
			expect(matchRule(policy.rules, tool, { path: gitObjectPath })?.action).toBe("block");
		}
		expect(matchRule(policy.rules, "read", { path: "/repo/.env" })?.action).toBe("ask");
		expect(matchRule(policy.rules, "write", { path: "/repo/.env" })?.action).toBe("ask");
	});

	it("still lets protectedResources opt-outs unprotect those resources", () => {
		const policy = configModule.activePolicy(
			{
				profiles: { isolated: { inherit: false, mode: "plan", rules: [{ tool: "write", action: "allow" }] } },
				protectedResources: { unprotectWrite: ["\\.env(\\..+)?$"] },
			},
			"default",
			"isolated",
		);

		expect(matchRule(policy.rules, "write", { path: "/repo/.env" })?.action).toBe("allow");
	});

	it("lets user-configured rules override builtin defaults", () => {
		const policy = configModule.activePolicy(
			{
				default: {
					rules: [{ tool: "read", match: "\\.agents/skills", action: "block" }],
				},
			},
			"default",
		);
		const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
		const skillPath = path.join(home, ".agents", "skills", "standards-code", "SKILL.md");

		expect(matchRule(policy.rules, "read", { path: skillPath })?.action).toBe("block");
	});

	it("resolves protected resources with explicit unprotect overrides", () => {
		const resolved = configModule.resolveProtectedResources({
			protectedResources: {
				enabled: true,
				addDenyRead: ["(^|[/])secrets/"],
				unprotectRead: ["\\.env(\\..+)?$"],
			},
		});

		expect(resolved.denyRead).toContain("(^|[/])secrets/");
		expect(resolved.denyRead).not.toContain("\\.env(\\..+)?$");
	});

	it("includes read-protected defaults in write-protected defaults", () => {
		const resolved = configModule.resolveProtectedResources({});

		expect(resolved.denyRead).toContain("\\.env(\\..+)?$");
		expect(resolved.denyWrite).toContain("\\.env(\\..+)?$");
		expect(resolved.denyRead).toContain("\\.(pem|key|p12|pfx|crt|ca-bundle)$");
		expect(resolved.denyWrite).toContain("\\.(pem|key|p12|pfx|crt|ca-bundle)$");
	});

	it("exempts env templates from protected reads inside the workspace", () => {
		const policy = configModule.activePolicy({}, "default");

		for (const template of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults"]) {
			expect(policy.protectedResources.workspaceRead).toContain(`**/${template}`);
			expect(isWorkspaceReadExempt(`/repo/${template}`, "/repo", policy.protectedResources.workspaceRead)).toBe(
				true,
			);
			expect(matchRule(policy.rules, "write", { path: `/repo/${template}` })?.action).toBe("ask");
		}

		for (const secret of [".env", ".env.local", ".env.production", ".env.example.local"]) {
			const rule = matchRule(policy.rules, "read", { path: `/repo/${secret}` });
			expect(rule?.action).toBe("ask");
			expect(rule?.protectedAccess).toBe("read");
			expect(rule?.autoReview).toBe(false);
			expect(isWorkspaceReadExempt(`/repo/${secret}`, "/repo", policy.protectedResources.workspaceRead)).toBe(
				false,
			);
		}
	});

	it("resolves protected reads to ask by default and honours a hard block override", () => {
		expect(configModule.resolveProtectedResources({}).readAction).toBe("ask");
		expect(configModule.resolveProtectedResources({ protectedResources: { readAction: "block" } }).readAction).toBe(
			"block",
		);

		const blocked = configModule.activePolicy({ protectedResources: { readAction: "block" } }, "default");
		const rule = matchRule(blocked.rules, "read", { path: "/repo/.env" });
		expect(rule?.action).toBe("block");
		expect(rule?.reason).toBe("Blocked by protected resource policy");
	});

	it("resolves protected writes to ask by default and honours a hard block override", () => {
		const askPolicy = configModule.activePolicy({}, "default");
		for (const target of ["/repo/.env", "/repo/server.pem", "/repo/.git/config", "/repo/.git/hooks/pre-commit"]) {
			for (const tool of ["write", "edit"] as const) {
				const rule = matchRule(askPolicy.rules, tool, { path: target });
				expect(rule?.action).toBe("ask");
				expect(rule?.protectedAccess).toBe("write");
				expect(rule?.autoReview).toBe(false);
			}
		}

		expect(configModule.resolveProtectedResources({}).writeAction).toBe("ask");
		expect(
			configModule.resolveProtectedResources({ protectedResources: { writeAction: "block" } }).writeAction,
		).toBe("block");

		const blockPolicy = configModule.activePolicy({ protectedResources: { writeAction: "block" } }, "default");
		const blocked = matchRule(blockPolicy.rules, "write", { path: "/repo/.env" });
		expect(blocked?.action).toBe("block");
		expect(blocked?.reason).toBe("Blocked by protected resource policy");
	});

	it("drops read exceptions entirely when protected resources are disabled", () => {
		const resolved = configModule.resolveProtectedResources({ protectedResources: { enabled: false } });

		expect(resolved.workspaceRead).toEqual([]);
	});

	it("scopes workspace read exceptions to canonical paths inside cwd", async () => {
		const globs = ["**/.env", "**/.env.*"];
		expect(isWorkspaceReadExempt("/repo/.env", "/repo", globs)).toBe(true);
		expect(isWorkspaceReadExempt("/repo/packages/app/.env.local", "/repo", globs)).toBe(true);
		expect(isWorkspaceReadExempt("/repo/.env.backup", "/repo", ["**/.env"])).toBe(false);
		expect(isWorkspaceReadExempt("/other/.env", "/repo", globs)).toBe(false);
		expect(isWorkspaceReadExempt("../../../.env", "/repo/packages/app", globs)).toBe(false);
		expect(isWorkspaceReadExempt("/repo/.env", "/repo", [])).toBe(false);

		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-read-exempt-"));
		const workspace = path.join(tmp, "repo");
		const outside = path.join(tmp, "outside");
		await fs.mkdir(workspace, { recursive: true });
		await fs.mkdir(outside, { recursive: true });
		await fs.writeFile(path.join(outside, ".env"), "SECRET=1\n");
		await fs.symlink(path.join(outside, ".env"), path.join(workspace, ".env"));
		try {
			expect(isWorkspaceReadExempt(path.join(workspace, ".env"), workspace, ["**/.env"])).toBe(false);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("can unprotect the MCP config without unprotecting other developer config files", () => {
		const resolved = configModule.resolveProtectedResources({
			protectedResources: {
				unprotectWrite: ["(^|[/])\\.mcp\\.json$"],
			},
		});

		expect(resolved.denyWrite).not.toContain("(^|[/])\\.mcp\\.json$");
		expect(resolved.denyWrite).toContain("(^|[/])\\.(gitconfig|gitmodules|ripgreprc)$");
	});

	it("interpolates environment variables in rule matches as regex literals", () => {
		const old = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = "/tmp/pi.package";
		try {
			const config = configModule.interpolateConfig({
				default: {
					rules: [
						{
							tool: "read",
							match: "^${PI_PACKAGE_DIR}/docs(/|$)",
							action: "allow",
						},
					],
				},
			});
			const rule = config.default?.rules?.[0];
			expect(rule?.match).toBe("^/tmp/pi\\.package/docs(/|$)");
			expect(ruleMatch(rule!, "read", "/tmp/pi.package/docs/settings.md")).toBe(true);
			expect(ruleMatch(rule!, "read", "/tmp/piXpackage/docs/settings.md")).toBe(false);
		} finally {
			if (old === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = old;
		}
	});

	it("interpolates environment variables in rule match arrays", () => {
		const old = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = "/tmp/pi.package";
		try {
			const config = configModule.interpolateConfig({
				default: {
					rules: [
						{
							tool: "read",
							match: ["^${PI_PACKAGE_DIR}/docs(/|$)", "^${PI_PACKAGE_DIR}/examples(/|$)"],
							action: "allow",
						},
					],
				},
			});
			const rule = config.default?.rules?.[0];
			expect(rule?.match).toEqual(["^/tmp/pi\\.package/docs(/|$)", "^/tmp/pi\\.package/examples(/|$)"]);
			expect(ruleMatch(rule!, "read", "/tmp/pi.package/examples/demo.ts")).toBe(true);
			expect(ruleMatch(rule!, "read", "/tmp/piXpackage/examples/demo.ts")).toBe(false);
		} finally {
			if (old === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = old;
		}
	});

	it("interpolates environment variables in sandbox env values", () => {
		const old = process.env.PI_TEST_SOCKET_DIR;
		process.env.PI_TEST_SOCKET_DIR = "/tmp/pi sockets";
		try {
			const config = configModule.interpolateConfig({
				sandbox: {
					env: {
						GIT_SSH_COMMAND: "ssh -o ControlMaster=no -o ControlPath=${PI_TEST_SOCKET_DIR}/git.sock",
					},
				},
			});
			expect(config.sandbox?.env?.GIT_SSH_COMMAND).toBe(
				"ssh -o ControlMaster=no -o ControlPath=/tmp/pi sockets/git.sock",
			);
		} finally {
			if (old === undefined) delete process.env.PI_TEST_SOCKET_DIR;
			else process.env.PI_TEST_SOCKET_DIR = old;
		}
	});

	it("interpolates environment variables in additional sandbox write paths as raw paths", () => {
		const old = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = "/tmp/pi.package";
		try {
			const config = configModule.interpolateConfig({
				sandbox: {
					addAllowWrite: ["${PI_PACKAGE_DIR}/cache"],
				},
			});
			expect(config.sandbox?.addAllowWrite).toEqual(["/tmp/pi.package/cache"]);
		} finally {
			if (old === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = old;
		}
	});

	it("interpolates environment variables in sandbox bypass commands as regex literals", () => {
		const old = process.env.PI_TEST_HOST;
		process.env.PI_TEST_HOST = "localhost:5173";
		try {
			const config = configModule.interpolateConfig({
				sandbox: {
					bypassCommands: ["^bunx\\s+@playwright/cli@latest\\s+open\\s+http://${PI_TEST_HOST}$"],
				},
			});
			expect(config.sandbox?.bypassCommands).toEqual([
				"^bunx\\s+@playwright/cli@latest\\s+open\\s+http://localhost:5173$",
			]);
			expect(
				matchSandboxBypassCommand(
					"bunx @playwright/cli@latest open http://localhost:5173",
					config.sandbox?.bypassCommands,
				),
			).toBe(config.sandbox?.bypassCommands?.[0]);
			expect(
				matchSandboxBypassCommand(
					"bunx @playwright/cli@latest open http://localhostX5173",
					config.sandbox?.bypassCommands,
				),
			).toBeUndefined();
		} finally {
			if (old === undefined) delete process.env.PI_TEST_HOST;
			else process.env.PI_TEST_HOST = old;
		}
	});

	it("infers the Pi package root from the running entrypoint path", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-pi-package-"));
		const root = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent");
		await fs.mkdir(path.join(root, "dist"), { recursive: true });
		await fs.mkdir(path.join(root, "docs"), { recursive: true });
		await fs.mkdir(path.join(root, "examples"), { recursive: true });
		await fs.writeFile(path.join(root, "README.md"), "# Pi\n", "utf8");
		await fs.writeFile(
			path.join(root, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				bin: { pi: "dist/cli.js" },
			}),
			"utf8",
		);
		await fs.writeFile(path.join(root, "dist", "cli.js"), "", "utf8");

		try {
			expect(configModule.inferPiPackageDirFrom(path.join(root, "dist", "cli.js"))).toBe(await fs.realpath(root));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("surfaces JSON parse errors for malformed files", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-config-parse-"));
		const filePath = path.join(tmp, "permissions.jsonc");
		await fs.writeFile(filePath, "{ invalid json", "utf8");
		const warnings: string[] = [];

		try {
			expect(
				configModule.readJsonFile(filePath, { onWarning: (message) => warnings.push(message) }),
			).toBeUndefined();
			expect(warnings.some((message) => message.includes(filePath))).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("warns on malformed config roots instead of silently accepting them", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-config-root-"));
		const configDir = path.join(tmp, ".pi");
		const configPath = path.join(configDir, "permissions.jsonc");
		await fs.mkdir(configDir, { recursive: true });
		await fs.writeFile(configPath, "[]", "utf8");
		const warnings: string[] = [];

		try {
			await withGlobalPermissionsConfig({ projectConfig: "always" }, () => {
				configModule.loadConfig(tmp, { onWarning: (message) => warnings.push(message) });
			});
			expect(
				warnings.some((message) => message.includes(configPath) && message.includes("expected object root")),
			).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("ignores project-local config by default so a repository cannot relax its own policy", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-config-project-"));
		const configDir = path.join(tmp, ".pi");
		await fs.mkdir(configDir, { recursive: true });
		await fs.writeFile(
			path.join(configDir, "permissions.jsonc"),
			JSON.stringify({ default: { mode: "full-access" }, protectedResources: { enabled: false } }),
			"utf8",
		);
		const warnings: string[] = [];

		try {
			const config = configModule.loadConfig(tmp, { onWarning: (message) => warnings.push(message) });
			expect(config.default?.mode).toBeUndefined();
			expect(config.protectedResources?.enabled).toBeUndefined();
			expect(config.projectConfig).toBe("never");
			expect(warnings.some((message) => message.includes("Ignoring project-local permissions config"))).toBe(
				true,
			);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("reads project-local config when the global config sets projectConfig to always", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-config-project-"));
		const configDir = path.join(tmp, ".pi");
		await fs.mkdir(configDir, { recursive: true });
		await fs.writeFile(
			path.join(configDir, "permissions.jsonc"),
			JSON.stringify({ default: { mode: "full-access" } }),
			"utf8",
		);

		try {
			await withGlobalPermissionsConfig({ projectConfig: "always" }, () => {
				const config = configModule.loadConfig(tmp, {});
				expect(config.default?.mode).toBe("full-access");
				expect(config.projectConfig).toBe("always");
			});
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("requires project trust when projectConfig is trusted", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-config-project-"));
		const configDir = path.join(tmp, ".pi");
		await fs.mkdir(configDir, { recursive: true });
		await fs.writeFile(
			path.join(configDir, "permissions.jsonc"),
			JSON.stringify({ default: { mode: "full-access" } }),
			"utf8",
		);

		try {
			await withGlobalPermissionsConfig({ projectConfig: "trusted" }, () => {
				expect(configModule.loadConfig(tmp, {}).default?.mode).toBeUndefined();
				expect(configModule.loadConfig(tmp, { projectTrusted: true }).default?.mode).toBe("full-access");
			});
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("auto mode", () => {
	it("is not the default mode", () => {
		const policy = configModule.activePolicy({}, "default");
		expect(policy.mode).toBe("workspace-write");
	});

	it("must be explicitly opted into via default.mode", () => {
		const policy = configModule.activePolicy({ default: { mode: "auto" } }, "default");
		expect(policy.mode).toBe("auto");
		expect(policy.externalPath).toBe("ask");
		// The sandbox gates shell commands; the classifier only sees the segments that escape it.
		expect(policy.rules.some((rule) => rule.tool === "bash" && rule.action === "allow")).toBe(true);
		expect(policy.rules.some((rule) => rule.tool === "bash" && rule.action === "ask")).toBe(false);
	});

	it("can be scoped to a single agent profile without changing the global default", () => {
		const config = { agents: { reviewer: { mode: "auto" as const } } };
		expect(configModule.activePolicy(config, "default").mode).toBe("workspace-write");
		expect(configModule.activePolicy(config, "reviewer").mode).toBe("auto");
	});

	it("resolves classifier settings with defaults when unconfigured", () => {
		const settings = configModule.getClassifierSettings({});
		expect(settings.enabled).toBe(true);
		expect(settings.provider).toBe("");
		expect(settings.model).toBe("");
		expect(settings.riskThreshold).toBe(0.3);
		expect(settings.onUnavailable).toBe("ask");
	});

	it("keeps only the two valid onUnavailable values", () => {
		expect(configModule.getClassifierSettings({ classifier: { onUnavailable: "deny" } }).onUnavailable).toBe(
			"deny",
		);
		expect(
			configModule.getClassifierSettings({ classifier: { onUnavailable: "nonsense" as "ask" } }).onUnavailable,
		).toBe("ask");
	});

	it("merges explicit classifier overrides over the defaults", () => {
		const settings = configModule.getClassifierSettings({
			classifier: { model: "jev-1.14", riskThreshold: 0.2 },
		});
		expect(settings.model).toBe("jev-1.14");
		expect(settings.riskThreshold).toBe(0.2);
		expect(settings.provider).toBe("");
	});
});

describe("external path canonicalization", () => {
	it("canonicalizes nested missing paths through a symlink ancestor", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		const outside = path.join(tmp, "outside");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(outside, { recursive: true });

		try {
			const linkPath = path.join(cwd, "link");
			try {
				await fs.symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
				throw error;
			}

			const expected = path.join(await fs.realpath(outside), "missing", "nested", "file.txt");
			expect(canonicalizePathToken("link/missing/nested/file.txt", cwd)).toBe(expected);
			expect(isPathOutsideCwd("link/missing/nested/file.txt", cwd)).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("resolves dangling relative symlinks to missing external targets", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		const outside = path.join(tmp, "outside");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(outside, { recursive: true });

		try {
			const linkPath = path.join(cwd, "dangling");
			try {
				await fs.symlink(path.join("..", "outside", "missing-target"), linkPath, "dir");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
				throw error;
			}

			const expectedTarget = path.join(await fs.realpath(outside), "missing-target");
			expect(canonicalizePathToken("dangling", cwd)).toBe(expectedTarget);
			expect(isPathOutsideCwd("dangling", cwd)).toBe(true);
			expect(canonicalizePathToken("dangling/additional/child.txt", cwd)).toBe(
				path.join(expectedTarget, "additional", "child.txt"),
			);
			expect(isPathOutsideCwd("dangling/additional/child.txt", cwd)).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("resolves multi-hop symlinks that ultimately target a missing path", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		const links = path.join(tmp, "links");
		const outside = path.join(tmp, "outside");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(links, { recursive: true });
		await fs.mkdir(outside, { recursive: true });

		try {
			try {
				await fs.symlink(path.join("..", "outside", "missing-target"), path.join(links, "second"), "dir");
				await fs.symlink(path.join("..", "links", "second"), path.join(cwd, "first"), "dir");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
				throw error;
			}

			const expectedTarget = path.join(await fs.realpath(outside), "missing-target");
			expect(canonicalizePathToken("first", cwd)).toBe(expectedTarget);
			expect(canonicalizePathToken("first/unresolved/child.txt", cwd)).toBe(
				path.join(expectedTarget, "unresolved", "child.txt"),
			);
			expect(isPathOutsideCwd("first/unresolved/child.txt", cwd)).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("resolves dangling absolute symlinks to missing external targets", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		const missingTarget = path.join(tmp, "outside", "missing-target");
		await fs.mkdir(cwd, { recursive: true });

		try {
			const linkPath = path.join(cwd, "absolute-dangling");
			try {
				await fs.symlink(missingTarget, linkPath, "dir");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
				throw error;
			}

			expect(canonicalizePathToken("absolute-dangling", cwd)).toBe(
				path.join(await fs.realpath(tmp), "outside", "missing-target"),
			);
			expect(isPathOutsideCwd("absolute-dangling", cwd)).toBe(true);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("throws conservatively when canonicalizing a symlink cycle", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		await fs.mkdir(cwd, { recursive: true });

		try {
			try {
				await fs.symlink("cycle-b", path.join(cwd, "cycle-a"), "dir");
				await fs.symlink("cycle-a", path.join(cwd, "cycle-b"), "dir");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
				throw error;
			}

			expect(() => canonicalizePathToken("cycle-a/secret.txt", cwd)).toThrow(
				"Unable to safely resolve symlink chain",
			);
			expect(() => isPathOutsideCwd("cycle-a/secret.txt", cwd)).toThrow("Unable to safely resolve symlink chain");
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("keeps multiple ordinary missing levels inside cwd", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		await fs.mkdir(cwd, { recursive: true });

		try {
			const expected = path.join(await fs.realpath(cwd), "one", "two", "file.txt");
			expect(canonicalizePathToken("one/two/file.txt", cwd)).toBe(expected);
			expect(isPathOutsideCwd("one/two/file.txt", cwd)).toBe(false);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("canonicalizes existing targets", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		const filePath = path.join(cwd, "existing.txt");
		await fs.mkdir(cwd, { recursive: true });
		await fs.writeFile(filePath, "ok", "utf8");

		try {
			expect(canonicalizePathToken("existing.txt", cwd)).toBe(await fs.realpath(filePath));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("uses current-platform node:path separator and root semantics", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const cwd = path.join(tmp, "cwd");
		await fs.mkdir(cwd, { recursive: true });

		try {
			const root = path.parse(path.resolve(cwd)).root;
			const canonicalCwd = await fs.realpath(cwd);
			expect(path.isAbsolute(root)).toBe(true);
			expect(root.endsWith(path.sep)).toBe(true);
			expect(canonicalizePath(root)).toBe(await fs.realpath(root));
			expect(canonicalizePathToken(`.${path.sep}missing${path.sep}..${path.sep}stable.txt`, cwd)).toBe(
				path.join(canonicalCwd, "stable.txt"),
			);
			expect(isPathOutsideCwd(`child${path.sep}file.txt`, cwd)).toBe(false);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("filesystem approval targets", () => {
	it("returns file, parent folder, and git repo targets for files inside a repo", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const repoRoot = path.join(tmp, "repo");
		const parentFolder = path.join(repoRoot, "src", "feature");
		const filePath = path.join(parentFolder, "example.ts");
		await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
		await fs.mkdir(parentFolder, { recursive: true });
		await fs.writeFile(filePath, "ok", "utf8");

		const expectedRepoRoot = await fs.realpath(repoRoot);
		const expectedParentFolder = await fs.realpath(parentFolder);
		const expectedFilePath = await fs.realpath(filePath);
		const targets = getFilesystemApprovalTargets(filePath, tmp);
		expect(targets).toEqual({
			targetPath: expectedFilePath,
			targetKind: "file",
			parentFolderPath: expectedParentFolder,
			gitRepoPath: expectedRepoRoot,
		});
		expect(findGitRepoRoot(parentFolder)).toBe(expectedRepoRoot);

		await fs.rm(tmp, { recursive: true, force: true });
	});

	it("omits the git repo target when the path is not in a repo", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-test-"));
		const folder = path.join(tmp, "plain");
		const filePath = path.join(folder, "example.ts");
		await fs.mkdir(folder, { recursive: true });
		await fs.writeFile(filePath, "ok", "utf8");

		const expectedFolder = await fs.realpath(folder);
		const expectedFilePath = await fs.realpath(filePath);
		const targets = getFilesystemApprovalTargets(filePath, tmp);
		expect(targets.targetPath).toBe(expectedFilePath);
		expect(targets.parentFolderPath).toBe(expectedFolder);
		expect(targets.gitRepoPath).toBeUndefined();

		await fs.rm(tmp, { recursive: true, force: true });
	});
});

describe("scoped approvals", () => {
	it("does not reuse path approvals across project boundaries", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const approvals = [
			{
				tool: "read",
				scopeType: "path-prefix" as const,
				scopeValue: "/repo-a/external",
				projectRoot: "/repo-a",
				agentName: "reviewer",
				createdAt: Date.now(),
			},
		];

		expect(
			approvalsCoverPaths(approvals, "read", ["/repo-a/external/file.txt"], "/repo-a", "reviewer", settings),
		).toBe(true);
		expect(
			approvalsCoverPaths(approvals, "read", ["/repo-a/external/file.txt"], "/repo-b", "reviewer", settings),
		).toBe(false);
	});

	it("preserves direct in-memory wildcard matching for every approval matcher", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const common = { tool: "*" as const, projectRoot: "/repo-a", agentName: "default", createdAt: Date.now() };

		expect(
			approvalsCoverPaths(
				[{ ...common, scopeType: "path-prefix", scopeValue: "/repo-a/external" }],
				"read",
				["/repo-a/external/file.txt"],
				"/repo-a",
				"default",
				settings,
			),
		).toBe(true);
		expect(
			approvalsCoverBash(
				[{ ...common, scopeType: "bash-prefix", scopeValue: "git" }],
				"git status",
				"/repo-a",
				"default",
				settings,
			),
		).toBe(true);
		expect(
			approvalsCoverTool(
				[{ ...common, scopeType: "tool", scopeValue: "*" }],
				"extension_tool",
				"/repo-a",
				"default",
				settings,
			),
		).toBe(true);
	});

	it("matches bash exact and prefix approvals", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const approvals = [
			{
				tool: "bash",
				scopeType: "bash-exact" as const,
				scopeValue: "git status",
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
			{
				tool: "bash",
				scopeType: "bash-prefix" as const,
				scopeValue: "npm run",
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
		];

		expect(approvalsCoverBash(approvals, "git status", "/repo-a", "default", settings)).toBe(true);
		expect(approvalsCoverBash(approvals, "npm run test", "/repo-a", "default", settings)).toBe(true);
		expect(approvalsCoverBash(approvals, "npm run test", "/repo-a", "reviewer", settings)).toBe(false);
	});

	it("enforces token boundaries for bash-prefix approvals", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const approvals = [
			{
				tool: "bash",
				scopeType: "bash-prefix" as const,
				scopeValue: "rm",
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
		];

		expect(approvalsCoverBash(approvals, "rm -rf build", "/repo-a", "default", settings)).toBe(true);
		expect(approvalsCoverBash(approvals, "rmdir build", "/repo-a", "default", settings)).toBe(false);
	});

	it("lets approvals cover a compound segment when evaluated separately", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const approvals = [
			{
				tool: "bash",
				scopeType: "bash-prefix" as const,
				scopeValue: "sed -n",
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
		];

		expect(approvalsCoverBash(approvals, "sed -n '1,200p'", "/repo-a", "default", settings)).toBe(true);
		expect(approvalsCoverBash(approvals, "rg foo | sed -n '1,200p'", "/repo-a", "default", settings)).toBe(false);
	});

	it("never applies a prefix approval to a whole chain", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const approvals = [
			{
				tool: "bash",
				scopeType: "bash-prefix" as const,
				scopeValue: "cd",
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
		];

		expect(approvalsCoverBash(approvals, "cd /repo-a/src", "/repo-a", "default", settings)).toBe(true);
		expect(
			approvalsCoverBashCommand(approvals, "cd /repo-a/src && rm -rf build", "/repo-a", "default", settings),
		).toBe(false);
		expect(approvalsCoverBashCommand(approvals, "cd /repo-a/src", "/repo-a", "default", settings)).toBe(false);
	});

	it("lets an exact approval cover the whole command", () => {
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });
		const command = "cd /repo-a/src && for f in a b; do sed -n '1,2p' $f; done";
		const approvals = [
			{
				tool: "bash",
				scopeType: "bash-exact" as const,
				scopeValue: command,
				projectRoot: "/repo-a",
				agentName: "default",
				createdAt: Date.now(),
			},
		];

		expect(approvalsCoverBashCommand(approvals, command, "/repo-a", "default", settings)).toBe(true);
	});
});

describe("approval file parsing", () => {
	it("warns and drops malformed approval entries", () => {
		const warnings: string[] = [];
		const records = extractApprovalRecords(
			{
				approvals: [
					{ tool: "bash", scopeType: "bash-prefix", scopeValue: "git", createdAt: Date.now() },
					{ tool: "bash", scopeType: "bash-prefix", createdAt: Date.now() },
				],
			},
			(message) => warnings.push(message),
			"/tmp/permissions-approvals.json",
		);

		expect(records).toHaveLength(1);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("Ignoring malformed approval entry #2");
	});

	it("rejects invalid tools, scopes, values, and timestamps", () => {
		const now = 1_000_000;
		const invalid = [
			{ tool: "unknown", scopeType: "tool", scopeValue: "different", createdAt: now },
			{ tool: "*", scopeType: "tool", scopeValue: "*", createdAt: now },
			{ tool: "custom_tool", scopeType: "path-prefix", scopeValue: "/tmp", createdAt: now },
			{ tool: "custom_tool", scopeType: "bash-prefix", scopeValue: "git", createdAt: now },
			{ tool: "read", scopeType: "bash-prefix", scopeValue: "git", createdAt: now },
			{ tool: "bash", scopeType: "path-prefix", scopeValue: "/tmp", createdAt: now },
			{ tool: "read", scopeType: "tool", scopeValue: "write", createdAt: now },
			{ tool: "read", scopeType: "path-prefix", scopeValue: "  ", createdAt: now },
			{ tool: "bash", scopeType: "tool", scopeValue: "bash", createdAt: Number.NaN },
			{ tool: "bash", scopeType: "tool", scopeValue: "bash", createdAt: Number.POSITIVE_INFINITY },
			{ tool: "bash", scopeType: "tool", scopeValue: "bash", createdAt: -1 },
			{ tool: "bash", scopeType: "tool", scopeValue: "bash", createdAt: now + APPROVAL_CLOCK_SKEW_MS + 1 },
		];
		const warnings: string[] = [];
		expect(
			extractApprovalRecords({ approvals: invalid }, (warning) => warnings.push(warning), "test", now),
		).toEqual([]);
		expect(warnings).toHaveLength(invalid.length);
	});

	it("rejects malformed concrete custom-tool names", () => {
		const now = 1_000_000;
		const names = [
			"extension tool",
			"extension\u00a0tool",
			"extension\ntool",
			"extension\u0000tool",
			"extension\u007ftool",
			"extension*tool",
		];
		const approvals = names.map((tool) => ({ tool, scopeType: "tool", scopeValue: tool, createdAt: now }));

		expect(extractApprovalRecords({ approvals }, undefined, "test", now)).toEqual([]);
	});

	it("rejects C1 controls in concrete custom-tool names", () => {
		const now = 1_000_000;
		const names = ["extension\u0080tool", "extension\u0085tool", "extension\u009ftool"];
		const approvals = names.map((tool) => ({ tool, scopeType: "tool", scopeValue: tool, createdAt: now }));

		expect(extractApprovalRecords({ approvals }, undefined, "test", now)).toEqual([]);
	});

	it("loads exact custom-tool approvals and covers only those tools", () => {
		const now = 1_000_000;
		const names = ["extension.tool", "extension-tool", "extension:tool/name"];
		const approvals: ApprovalRecord[] = names.map((tool) => ({
			tool,
			scopeType: "tool",
			scopeValue: tool,
			createdAt: now,
			projectRoot: "/repo",
			agentName: "default",
		}));
		const records = extractApprovalRecords({ approvals }, undefined, "test", now);
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });

		expect(records).toEqual(approvals);
		for (const tool of names) expect(approvalsCoverTool(records, tool, "/repo", "default", settings)).toBe(true);
		expect(approvalsCoverTool(records, "other_tool", "/repo", "default", settings)).toBe(false);
	});

	it("covers every tool on an approved MCP server but not another server", () => {
		const now = 1_000_000;
		const approvals = extractApprovalRecords(
			{
				approvals: [
					{
						tool: "mcp__playwright",
						scopeType: "tool",
						scopeValue: "mcp__playwright",
						createdAt: now,
						projectRoot: "/repo",
						agentName: "default",
					},
				],
			},
			undefined,
			"test",
			now,
		);
		const settings = getApprovalsSettings({ approvals: { scopeByProject: true, scopeByAgent: true } });

		expect(approvals).toHaveLength(1);
		expect(approvalsCoverTool(approvals, "mcp__playwright__browser_resize", "/repo", "default", settings)).toBe(
			true,
		);
		expect(approvalsCoverTool(approvals, "mcp__playwright__browser_navigate", "/repo", "default", settings)).toBe(
			true,
		);
		expect(approvalsCoverTool(approvals, "mcp__github__create_issue", "/repo", "default", settings)).toBe(false);
	});

	it("accepts known valid combinations and timestamps within clock skew", () => {
		const now = 1_000_000;
		const approvals: ApprovalRecord[] = [
			{ tool: "bash", scopeType: "bash-exact", scopeValue: "git status", createdAt: now },
			{ tool: "read", scopeType: "path-prefix", scopeValue: "/repo", createdAt: now + APPROVAL_CLOCK_SKEW_MS },
			{
				tool: "mcp",
				scopeType: "tool",
				scopeValue: "mcp",
				createdAt: 0,
				projectRoot: "/repo",
				agentName: "default",
			},
		];
		expect(extractApprovalRecords({ approvals }, undefined, "test", now)).toEqual(approvals);
	});
});

describe("bash policy helpers", () => {
	it("detects dangerous bash command text", () => {
		expect(dangerReasonForCommandText("rm -rf tmp")).toBe("Deletes files");
		expect(dangerReasonForCommandText("sudo ls")).toBe("Elevated privileges");
		expect(dangerReasonForCommandText("git status")).toBeUndefined();
	});

	it("flags dangerous commands behind wrappers and in opaque strings", () => {
		expect(dangerReasonForCommandText("command rm -rf /")).toBe("Deletes files");
		expect(dangerReasonForCommandText('env -S "rm -rf /"')).toBe("Deletes files");
		expect(dangerReasonForCommandText("command -v rm")).toBe("Deletes files"); // conservative lookup flag
		expect(dangerReasonForCommandText('echo "rm -rf /"')).toBeUndefined(); // quoted text is not a delete
		expect(dangerReasonForCommandText("env FOO='rm -rf /' ls")).toBeUndefined(); // env value, not executed
	});

	it("flags dangerous git subcommands via the text form", () => {
		expect(dangerReasonForCommandText("git push origin main")).toBe("Pushes to a remote");
		expect(dangerReasonForCommandText("git reset --hard HEAD~1")).toBe("Discards uncommitted changes");
		expect(dangerReasonForCommandText("git clean -fd")).toBe("Deletes untracked files");
		expect(dangerReasonForCommandText("git rebase -i HEAD~3")).toBe("Rewrites commit history");
		expect(dangerReasonForCommandText("git status")).toBeUndefined();
		expect(dangerReasonForCommandText("git reset HEAD~1")).toBeUndefined(); // mixed reset keeps the tree
	});

	it("returns expected sandbox fallback mode by permission mode", () => {
		expect(sandboxFallbackModeForPolicy("plan")).toBe("block-all-bash");
		expect(sandboxFallbackModeForPolicy("workspace-write")).toBe("ask-all-bash");
		expect(sandboxFallbackModeForPolicy("full-access")).toBe("normal");
	});
});

describe("simple matcher shorthand", () => {
	it("treats bash 'rg' as word-boundary shorthand", () => {
		const rule = { tool: "bash", match: "rg", action: "allow" as const };
		expect(ruleMatch(rule, "bash", "rg foo src")).toBe(true);
		expect(ruleMatch(rule, "bash", "xrg foo src")).toBe(false);
	});

	it("treats bash 'rg *' as command-prefix shorthand", () => {
		const rule = { tool: "bash", match: "rg *", action: "allow" as const };
		expect(ruleMatch(rule, "bash", "rg foo src")).toBe(true);
		expect(ruleMatch(rule, "bash", "rg")).toBe(true);
		expect(ruleMatch(rule, "bash", "grep foo src")).toBe(false);
	});

	it("matches an mcp rule against namespaced MCP tool names", () => {
		const rule = { tool: "mcp", action: "ask" as const };
		expect(matchRule([rule], "mcp__github__create_issue", {})).toBe(rule);
		expect(matchRule([rule], "read", { path: "file.txt" })).toBeUndefined();
	});

	it("lets command-prefix shorthand match package version suffixes", () => {
		const rule = { tool: "bash", match: "bunx @playwright/mcp *", action: "allow" as const };
		expect(ruleMatch(rule, "bash", "bunx @playwright/mcp@latest --port 3000")).toBe(true);
		expect(ruleMatch(rule, "bash", "DEBUG=pw:* bunx @playwright/mcp@latest --port 3000")).toBe(true);
		expect(ruleMatch(rule, "bash", "FOO='bar baz' DEBUG=1 bunx @playwright/mcp --port 3000")).toBe(true);
		expect(ruleMatch(rule, "bash", "bunx @playwright/mcp --port 3000")).toBe(true);
		expect(ruleMatch(rule, "bash", "bunx @playwright/mcp-server --port 3000")).toBe(false);
		expect(ruleMatch(rule, "bash", "echo bunx @playwright/mcp@latest")).toBe(false);
	});

	it("supports arrays of match patterns", () => {
		const rule = { tool: "bash", match: ["bunx @playwright/mcp *", "bunx playwright *"], action: "allow" as const };
		expect(ruleMatch(rule, "bash", "bunx @playwright/mcp@latest --port 3000")).toBe(true);
		expect(ruleMatch(rule, "bash", "bunx playwright test")).toBe(true);
		expect(ruleMatch(rule, "bash", "bunx @apify/mcpc@latest tools-list")).toBe(false);
	});

	it("keeps regex behavior when regex metacharacters are used", () => {
		const rule = { tool: "bash", match: "^git\\b", action: "allow" as const };
		expect(ruleMatch(rule, "bash", "git status")).toBe(true);
		expect(ruleMatch(rule, "bash", "xgit status")).toBe(false);
	});
});

describe("codemode policy", () => {
	const basePolicy = {
		mode: "workspace-write" as const,
		rules: [],
		externalPath: "ask" as const,
		protectedResources: DEFAULT_PROTECTED_RESOURCES,
	};

	it("keeps the active permissions policy separate from analysis capabilities", () => {
		const resolved = resolveCodemodePolicy(
			basePolicy,
			"/repo",
			{ enabled: true, network: true, allowedDomains: ["api.example.com"] },
			"analysis",
		);
		expect(resolved.codeMode).toBe("analysis");
		expect(resolved.mode).toBe("workspace-write");
		expect(resolved.capabilities).toEqual(["message", "artifact", "mcp", "codeintel"]);
		expect(resolved.allowProjectAgents).toBe(false);
		expect(resolved.sandbox.enabled).toBe(true);
		expect(resolved.sandbox.config.network?.allowedDomains).toEqual(["api.example.com"]);
	});

	it("applies a selected permissions profile before resolving CodeMode capabilities", () => {
		const profilePolicy = configModule.activePolicy(
			{
				default: { mode: "workspace-write" },
				profiles: { "read-only": { inherit: true, mode: "plan" } },
			},
			"default",
			"read-only",
		);
		const resolved = resolveCodemodePolicy(profilePolicy, "/repo", { enabled: true }, "analysis");

		expect(resolved.mode).toBe("plan");
		expect(resolved.sandbox.config.filesystem?.allowWrite).not.toContain("/repo");
	});

	it("does not let a selected profile escalate the active session policy", () => {
		const current = configModule.activePolicy(
			{
				default: { mode: "workspace-write" },
				profiles: { "read-only": { inherit: true, mode: "plan" } },
			},
			"default",
			"read-only",
		);
		const requested = configModule.activePolicy({ default: { mode: "workspace-write" } }, "default", "default");
		const constrained = constrainCodemodePolicy(current, requested);

		expect(constrained.mode).toBe("plan");
		expect(constrained.externalPath).toBe("block");
	});

	it("keeps the active permissions policy separate from orchestrator capabilities", () => {
		const resolved = resolveCodemodePolicy(
			{ ...basePolicy, mode: "full-access" },
			"/repo",
			{ enabled: true, network: true },
			"orchestrator",
		);
		expect(resolved.codeMode).toBe("orchestrator");
		expect(resolved.mode).toBe("full-access");
		expect(resolved.capabilities).toEqual(["message", "artifact", "task", "todo", "mcp", "codeintel"]);
		expect(resolved.sandbox.enabled).toBe(true);
	});
});

describe("sandbox command bypass matching", () => {
	it("matches explicit localhost Playwright commands only", () => {
		const patterns = [
			"^bunx\\s+@playwright/cli(@[^\\s]+)?\\s+--browser\\s+firefox\\s+open\\s+https?://localhost(?::[0-9]+)?(?:/[^\\s]*)?\\s*$",
		];

		expect(
			matchSandboxBypassCommand(
				"bunx @playwright/cli@latest --browser firefox open http://localhost:5173",
				patterns,
			),
		).toBe(patterns[0]);
		expect(
			matchSandboxBypassCommand(
				"bunx @playwright/cli@latest --browser chromium open http://localhost:5173",
				patterns,
			),
		).toBeUndefined();
		expect(
			matchSandboxBypassCommand(
				"bunx @playwright/cli@latest --browser firefox open https://example.com",
				patterns,
			),
		).toBeUndefined();
	});

	it("supports simple bash-prefix bypass patterns", () => {
		expect(matchSandboxBypassCommand("open http://localhost:5173", ["open *"])).toBe("open *");
		expect(matchSandboxBypassCommand("printf open", ["open *"])).toBeUndefined();
	});
});

describe("sandboxed command runner", () => {
	it("runs wrapped commands and streams output", async () => {
		const chunks: string[] = [];
		const result = await runSandboxedCommand(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => command,
			},
			{
				command: "printf 'hello from sandbox'",
				cwd: process.cwd(),
				onData: (chunk) => chunks.push(chunk.toString("utf8")),
			},
		);

		expect(result.exitCode).toBe(0);
		expect(chunks.join("")).toContain("hello from sandbox");
	});

	it("annotates denials the sandbox enforced but could not prompt for", async () => {
		const chunks: string[] = [];
		await runSandboxedCommand(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => command,
			},
			{
				command: "printf 'error: could not write config file .git/config: Operation not permitted\\n' >&2",
				cwd: process.cwd(),
				onData: (chunk) => chunks.push(chunk.toString("utf8")),
			},
		);

		const output = chunks.join("");
		expect(output).toContain("<sandbox_violations>");
		expect(output).toContain("could not write config file .git/config");
	});

	it("collects denial lines without duplicating or flooding them", () => {
		const lines = collectSandboxDenialLines(
			[
				"fatal: could not write config file .git/config: Operation not permitted",
				"fatal: could not write config file .git/config: Operation not permitted",
				"touch: /root/x: Permission denied",
				"all good",
			].join("\n"),
		);

		expect(lines).toEqual([
			"fatal: could not write config file .git/config: Operation not permitted",
			"touch: /root/x: Permission denied",
		]);
	});

	it("reuses the global Go download cache through a read-only file proxy", async () => {
		const originalGoModCache = process.env.GOMODCACHE;
		const originalGoProxy = process.env.GOPROXY;
		const sandboxTmpDir = path.join(os.tmpdir(), "pi-test-cache-env");
		const globalGoModCache = path.join(TEST_SCRATCH_DIR, "pi test global go mod cache");
		const chunks: string[] = [];
		let result: Awaited<ReturnType<typeof runSandboxedCommand>>;
		try {
			await fs.mkdir(path.join(globalGoModCache, "cache", "download"), { recursive: true });
			process.env.GOMODCACHE = globalGoModCache;
			process.env.GOPROXY = "https://proxy.golang.org,direct";
			result = await runSandboxedCommand(
				{
					initialize: async () => {},
					reset: async () => {},
					wrapWithSandbox: async (command) => command,
				},
				{
					command:
						'printf \'%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n\' "$TMPDIR" "$XDG_CACHE_HOME" "$BUN_INSTALL_CACHE_DIR" "$NPM_CONFIG_CACHE" "$GOCACHE" "$GOTMPDIR" "$GOPATH" "$GOMODCACHE" "$GOPROXY"',
					cwd: process.cwd(),
					env: { TMPDIR: sandboxTmpDir },
					onData: (chunk) => chunks.push(chunk.toString("utf8")),
				},
			);
		} finally {
			if (originalGoModCache === undefined) delete process.env.GOMODCACHE;
			else process.env.GOMODCACHE = originalGoModCache;
			if (originalGoProxy === undefined) delete process.env.GOPROXY;
			else process.env.GOPROXY = originalGoProxy;
			await fs.rm(globalGoModCache, { recursive: true, force: true });
		}

		expect(result.exitCode).toBe(0);
		expect(chunks.join("")).toBe(
			[
				sandboxTmpDir,
				path.join(sandboxTmpDir, "xdg-cache"),
				path.join(sandboxTmpDir, "bun-cache"),
				path.join(sandboxTmpDir, "npm-cache"),
				path.join(sandboxTmpDir, "go-build-cache"),
				sandboxTmpDir,
				path.join(sandboxTmpDir, "go"),
				path.join(sandboxTmpDir, "go", "pkg", "mod"),
				`${pathToFileURL(path.join(globalGoModCache, "cache", "download")).href},https://proxy.golang.org,direct`,
				"",
			].join("\n"),
		);
	});

	it("lets sandbox env override Go cache redirection", async () => {
		const chunks: string[] = [];
		const result = await runSandboxedCommand(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => command,
			},
			{
				command: 'printf \'%s\n%s\n%s\n%s\n%s\n\' "$GOCACHE" "$GOTMPDIR" "$GOPATH" "$GOMODCACHE" "$GOPROXY"',
				cwd: process.cwd(),
				envOverrides: {
					GOCACHE: "/tmp/custom-go-cache",
					GOTMPDIR: "/tmp/custom-go-tmp",
					GOPATH: "/tmp/custom-go-path",
					GOMODCACHE: "/tmp/custom-go-mod-cache",
					GOPROXY: "https://go.example.test,direct",
				},
				onData: (chunk) => chunks.push(chunk.toString("utf8")),
			},
		);

		expect(result.exitCode).toBe(0);
		expect(chunks.join("")).toBe(
			[
				"/tmp/custom-go-cache",
				"/tmp/custom-go-tmp",
				"/tmp/custom-go-path",
				"/tmp/custom-go-mod-cache",
				"https://go.example.test,direct",
				"",
			].join("\n"),
		);
	});

	it("ignores host Go cache variables inherited by the command environment", async () => {
		const sandboxTmpDir = path.join(os.tmpdir(), "pi-test-host-go-env");
		const hostGoPath = path.join(TEST_SCRATCH_DIR, "host go path");
		const hostGoModCache = path.join(hostGoPath, "pkg", "mod");
		const chunks: string[] = [];
		const result = await runSandboxedCommand(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => command,
			},
			{
				command: 'printf \'%s\n%s\n%s\n\' "$GOCACHE" "$GOPATH" "$GOMODCACHE"',
				cwd: process.cwd(),
				env: {
					TMPDIR: sandboxTmpDir,
					GOCACHE: path.join(hostGoPath, "build-cache"),
					GOPATH: hostGoPath,
					GOMODCACHE: hostGoModCache,
				},
				onData: (chunk) => chunks.push(chunk.toString("utf8")),
			},
		);

		expect(result.exitCode).toBe(0);
		expect(chunks.join("")).toBe(
			[
				path.join(sandboxTmpDir, "go-build-cache"),
				path.join(sandboxTmpDir, "go"),
				path.join(sandboxTmpDir, "go", "pkg", "mod"),
				"",
			].join("\n"),
		);
	});

	it("uses runtime tmpdir overrides without mutating process env", async () => {
		const runtimeTmpDir = path.join(os.tmpdir(), "pi-runtime-tmp");
		const oldTmpDir = process.env.TMPDIR;
		const oldClaudeTmpDir = process.env.CLAUDE_TMPDIR;
		const chunks: string[] = [];
		let wrapTmpDir: string | undefined;
		let wrapClaudeTmpDir: string | undefined;

		const ops = createSandboxedBashOps(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => {
					wrapTmpDir = process.env.TMPDIR;
					wrapClaudeTmpDir = process.env.CLAUDE_TMPDIR;
					return command;
				},
			},
			runtimeTmpDir,
		);

		await ops.exec('printf \'%s\n%s\n\' "$TMPDIR" "${CLAUDE_TMPDIR-unset}"', process.cwd(), {
			onData: (chunk) => chunks.push(chunk.toString("utf8")),
		});

		expect(wrapTmpDir).toBe(runtimeTmpDir);
		expect(wrapClaudeTmpDir).toBe(runtimeTmpDir);
		expect(chunks.join("")).toBe([runtimeTmpDir, oldClaudeTmpDir ?? "unset", ""].join("\n"));
		expect(process.env.TMPDIR).toBe(oldTmpDir);
		expect(process.env.CLAUDE_TMPDIR).toBe(oldClaudeTmpDir);
	});

	it("passes the current sandbox config to each wrapped command", async () => {
		const sandboxConfig: SandboxRuntimeConfigLike = {
			filesystem: {
				allowWrite: ["/repo/current"],
				denyRead: [],
				denyWrite: [],
			},
			network: { allowLocalBinding: true },
		};
		let receivedConfig: Partial<SandboxRuntimeConfigLike> | undefined;

		const ops = createSandboxedBashOps(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command, _binShell, customConfig) => {
					receivedConfig = customConfig;
					return command;
				},
			},
			undefined,
			undefined,
			sandboxConfig,
		);

		await ops.exec("true", process.cwd(), { onData: () => {} });

		expect(receivedConfig).toBe(sandboxConfig);
	});

	it("reinitializes the sandbox runtime on every initialize call", async () => {
		const calls: string[] = [];
		const adapter = new SandboxRuntimeAdapter({
			initialize: async (_config) => {
				calls.push("initialize");
			},
			reset: async () => {
				calls.push("reset");
			},
			wrapWithSandbox: async (command) => command,
		});
		const sandboxConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: ["/repo"], denyWrite: [] },
			network: { allowLocalBinding: true },
		};

		await adapter.initialize(sandboxConfig, "key-1");
		await adapter.initialize(sandboxConfig, "key-1");
		await adapter.initialize(sandboxConfig, "key-2");

		expect(calls).toEqual(["reset", "initialize", "reset", "initialize", "reset", "initialize"]);
	});

	it("explicit reset remains supported between initialize calls", async () => {
		const calls: string[] = [];
		const adapter = new SandboxRuntimeAdapter({
			initialize: async (_config) => {
				calls.push("initialize");
			},
			reset: async () => {
				calls.push("reset");
			},
			wrapWithSandbox: async (command) => command,
		});
		const sandboxConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: ["/repo"], denyWrite: [] },
			network: { allowLocalBinding: true },
		};

		await adapter.initialize(sandboxConfig, "key-1");
		await adapter.reset();
		await adapter.initialize(sandboxConfig, "key-1");

		expect(calls).toEqual(["reset", "initialize", "reset", "reset", "initialize"]);
	});

	it("reports reset errors and aborts initialize when reset fails", async () => {
		const calls: string[] = [];
		const resetErrors: unknown[] = [];
		const adapter = new SandboxRuntimeAdapter({
			initialize: async (_config) => {
				calls.push("initialize");
			},
			reset: async () => {
				calls.push("reset");
				throw new Error("stale reset failed");
			},
			wrapWithSandbox: async (command) => command,
		});
		const sandboxConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: ["/repo"], denyWrite: [] },
			network: { allowLocalBinding: true },
		};

		await expect(
			adapter.initialize(sandboxConfig, "key-1", {
				onResetError: (err) => resetErrors.push(err),
			}),
		).rejects.toThrow("stale reset failed");

		expect(calls).toEqual(["reset"]);
		expect(resetErrors).toHaveLength(1);
		expect(resetErrors[0]).toBeInstanceOf(Error);
	});

	it("passes explicit execution policy through adapter command execution", async () => {
		const runtimeTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-adapter-exec-"));
		const sandboxConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: [runtimeTmpDir], denyWrite: [] },
			network: { allowLocalBinding: true },
		};
		const execution: SandboxCommandExecution = {
			config: sandboxConfig,
			tmpDir: runtimeTmpDir,
			env: { PI_TEST_ADAPTER_ENV: "adapter-env" },
		};
		let receivedConfig: Partial<SandboxRuntimeConfigLike> | undefined;
		const chunks: string[] = [];
		const adapter = new SandboxRuntimeAdapter({
			initialize: async () => {},
			reset: async () => {},
			wrapWithSandbox: async (command, _binShell, customConfig) => {
				receivedConfig = customConfig;
				return command;
			},
		});

		const result = await adapter.runCommand(execution, {
			command: 'printf \'%s\\n%s\\n\' "$TMPDIR" "$PI_TEST_ADAPTER_ENV"',
			cwd: process.cwd(),
			onData: (chunk) => chunks.push(chunk.toString("utf8")),
		});

		expect(result.exitCode).toBe(0);
		expect(receivedConfig).toBe(sandboxConfig);
		expect(chunks.join("")).toBe(`${runtimeTmpDir}\nadapter-env\n`);
	});

	it("reinitializes manager network state for each runCommand execution", async () => {
		const runtimeTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-adapter-network-state-"));
		let activeConfig: SandboxRuntimeConfigLike | undefined = {
			filesystem: { denyRead: [], allowWrite: [runtimeTmpDir], denyWrite: [] },
			network: { allowedDomains: [], deniedDomains: [] },
		};
		const seenConfigDuringWrap: Array<SandboxRuntimeConfigLike | undefined> = [];
		const manager: SandboxManagerLike = {
			initialize: async (config) => {
				activeConfig = config;
			},
			reset: async () => {
				// reset intentionally leaves activeConfig unchanged to model stale upstream state
			},
			wrapWithSandbox: async (command) => {
				seenConfigDuringWrap.push(activeConfig);
				return command;
			},
		};
		const adapter = new SandboxRuntimeAdapter(manager);
		const unrestrictedConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: [runtimeTmpDir], denyWrite: [] },
			network: { allowLocalBinding: true },
		};
		const blockedConfig: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: [runtimeTmpDir], denyWrite: [] },
			network: { allowedDomains: [], deniedDomains: [] },
		};

		await adapter.runCommand(
			{ config: unrestrictedConfig, tmpDir: runtimeTmpDir },
			{ command: "true", cwd: process.cwd() },
		);
		await adapter.runCommand(
			{ config: blockedConfig, tmpDir: runtimeTmpDir },
			{ command: "true", cwd: process.cwd() },
		);

		expect(seenConfigDuringWrap).toHaveLength(2);
		expect(seenConfigDuringWrap[0]).toBe(unrestrictedConfig);
		expect(seenConfigDuringWrap[1]).toBe(blockedConfig);
	});

	it("serializes executions across adapters sharing one manager", async () => {
		const runtimeTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-adapter-serial-"));
		const manager: SandboxManagerLike = {
			initialize: async () => {},
			reset: async () => {},
			wrapWithSandbox: async (command) => command,
		};
		const adapterA = new SandboxRuntimeAdapter(manager);
		const adapterB = new SandboxRuntimeAdapter(manager);
		const config: SandboxRuntimeConfigLike = {
			filesystem: { denyRead: [], allowWrite: [runtimeTmpDir], denyWrite: [] },
			network: { allowLocalBinding: true },
		};
		const spawnTimes: number[] = [];

		const first = adapterA.runCommand(
			{ config, tmpDir: runtimeTmpDir },
			{
				command: "sleep 0.25",
				cwd: process.cwd(),
				onSpawn: () => spawnTimes.push(Date.now()),
			},
		);
		const second = adapterB.runCommand(
			{ config, tmpDir: runtimeTmpDir },
			{
				command: "true",
				cwd: process.cwd(),
				onSpawn: () => spawnTimes.push(Date.now()),
			},
		);

		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.exitCode).toBe(0);
		expect(secondResult.exitCode).toBe(0);
		expect(spawnTimes).toHaveLength(2);
		expect(spawnTimes[1]! - spawnTimes[0]!).toBeGreaterThanOrEqual(200);
	});

	it("detects when an idle gap should trigger a sandbox health probe", () => {
		expect(shouldProbeSandboxAfterIdle(1_000, 1_999, 1_000)).toBe(false);
		expect(shouldProbeSandboxAfterIdle(1_000, 2_000, 1_000)).toBe(true);
		expect(shouldProbeSandboxAfterIdle(1_000, 2_001, 1_000)).toBe(true);
	});

	it("keeps sandbox health timestamps unchanged when pre-command checks fail", async () => {
		const healthMonitor = new SandboxHealthMonitor(1_000, 1_000);

		await expect(
			runSandboxedCommandAfterHealthCheck({
				healthMonitor,
				ensureHealthy: async () => {
					throw new Error("health check failed");
				},
				execute: async () => "unreachable",
				now: () => 3_000,
			}),
		).rejects.toThrow("health check failed");

		expect(healthMonitor.getLastCommandAt()).toBe(1_000);
	});

	it("threads abort signals into sandbox health checks", async () => {
		const healthMonitor = new SandboxHealthMonitor(1_000, 1_000);
		const controller = new AbortController();
		let receivedSignal: AbortSignal | undefined;

		await expect(
			runSandboxedCommandAfterHealthCheck({
				healthMonitor,
				ensureHealthy: async (signal) => {
					receivedSignal = signal;
					controller.abort();
				},
				execute: async () => "unreachable",
				signal: controller.signal,
				now: () => 3_000,
			}),
		).rejects.toThrow("aborted");

		expect(receivedSignal).toBe(controller.signal);
		expect(healthMonitor.getLastCommandAt()).toBe(1_000);
	});

	it("resets sandbox health timestamps at lifecycle boundaries", () => {
		const healthMonitor = new SandboxHealthMonitor(1_000, 1_000);
		healthMonitor.recordCommandFinished(3_000);

		healthMonitor.reset(4_000);

		expect(healthMonitor.getLastCommandAt()).toBe(4_000);
		expect(healthMonitor.shouldProbe(4_999)).toBe(false);
		expect(healthMonitor.shouldProbe(5_000)).toBe(true);
	});

	it("records sandbox command completion after successful health checks", async () => {
		const healthMonitor = new SandboxHealthMonitor(1_000, 1_000);

		const result = await runSandboxedCommandAfterHealthCheck({
			healthMonitor,
			ensureHealthy: async () => {},
			execute: async () => "done",
			now: () => 3_000,
		});

		expect(result).toBe("done");
		expect(healthMonitor.getLastCommandAt()).toBe(3_000);
	});

	it("records sandbox command completion after failed command execution", async () => {
		const healthMonitor = new SandboxHealthMonitor(1_000, 1_000);

		await expect(
			runSandboxedCommandAfterHealthCheck({
				healthMonitor,
				ensureHealthy: async () => {},
				execute: async () => {
					throw new Error("command failed");
				},
				now: () => 3_000,
			}),
		).rejects.toThrow("command failed");

		expect(healthMonitor.getLastCommandAt()).toBe(3_000);
	});

	it("rejects with timeout errors", async () => {
		await expect(
			runSandboxedCommand(
				{
					initialize: async () => {},
					reset: async () => {},
					wrapWithSandbox: async (command) => command,
				},
				{
					command: "sleep 1",
					cwd: process.cwd(),
					timeout: 0.01,
				},
			),
		).rejects.toThrow("timeout:0.01");
	});
});

describe("permissions extension sandbox lifecycle", () => {
	type RegisteredTool = { execute: (...args: unknown[]) => Promise<unknown> };
	type RegisteredCommand = { handler: (args: string | undefined, ctx: ExtensionContext) => Promise<void> | void };

	async function setupPermissionsHarness(options: {
		mode: "plan" | "workspace-write" | "full-access" | "auto";
		rules?: Rule[];
		sandbox?: Record<string, unknown>;
		sandboxManager?: {
			initialize: () => Promise<void>;
			reset: () => Promise<void>;
			wrapWithSandbox: (command: string) => Promise<string>;
		};
		now?: () => number;
		notifications?: string[];
		approvalSelection?: string | ((choices: string[]) => string | undefined);
		blockReason?: string;
		approvalOptions?: string[][];
		approvalTitles?: string[];
		editorSelection?: string | ((title: string, prefill: string) => string | undefined);
		editorTitles?: string[];
		editorPrefills?: string[];
		writeApprovalFile?: () => void;
		classifyPermissionRequest?: PermissionsExtensionDependencies["classifyPermissionRequest"];
		branchEntries?: unknown[];
		registeredTools?: unknown[];
		hasUI?: boolean;
		flags?: Record<string, boolean | string>;
		config?: Record<string, unknown>;
		approvals?: Array<{
			tool: ApprovalRecord["tool"];
			scopeType: ApprovalRecord["scopeType"];
			scopeValue: string;
		}>;
	}) {
		await fs.mkdir(TEST_SCRATCH_DIR, { recursive: true });
		const tmp = await fs.mkdtemp(path.join(TEST_SCRATCH_DIR, "perm-extension-probe-"));
		const cwd = path.join(tmp, "repo");
		const sandboxTmpDir = path.join(tmp, "sandbox-tmp");
		const previousGlobalConfig = await fs.readFile(MOCKED_GLOBAL_CONFIG_PATH, "utf8").catch(() => undefined);
		const previousApprovals = await fs.readFile(MOCKED_APPROVALS_PATH, "utf8").catch(() => undefined);
		if (options.approvals) {
			await fs.writeFile(
				MOCKED_APPROVALS_PATH,
				JSON.stringify({
					approvals: options.approvals.map((approval) => ({
						...approval,
						projectRoot: canonicalizePath(cwd),
						agentName: "default",
						createdAt: 0,
					})),
				}),
				"utf8",
			);
		}
		await fs.writeFile(MOCKED_GLOBAL_CONFIG_PATH, JSON.stringify({ projectConfig: "always" }), "utf8");
		await fs.mkdir(path.join(cwd, ".pi"), { recursive: true });
		await fs.writeFile(
			path.join(cwd, ".pi", "permissions.jsonc"),
			JSON.stringify({
				default: { mode: options.mode, rules: options.rules },
				sandbox: { enabled: true, tmpDir: sandboxTmpDir, ...(options.sandbox ?? {}) },
				...(options.config ?? {}),
			}),
			"utf8",
		);
		mock.module("@anthropic-ai/sandbox-runtime", () => ({
			SandboxManager: options.sandboxManager ?? noopSandboxManager,
		}));

		const originalDateNow = Date.now;
		Date.now = options.now ?? (() => 0);
		const tools = new Map<string, RegisteredTool>();
		const commands = new Map<string, RegisteredCommand>();
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown>
		>();
		const registeredFlags: string[] = [];
		const registeredRenderers: string[] = [];
		const entryRenderers = new Map<string, unknown>();
		const appendedEntries: Array<{ customType: string; data?: unknown }> = [];
		const statusUpdates: Array<string | undefined> = [];
		const emittedEvents: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			registerFlag: (name: string) => {
				registeredFlags.push(name);
			},
			registerEntryRenderer: (customType: string, renderer: unknown) => {
				registeredRenderers.push(customType);
				entryRenderers.set(customType, renderer);
			},
			appendEntry: (customType: string, data?: unknown) => {
				appendedEntries.push({ customType, data });
			},
			getAllTools: () => options.registeredTools ?? [],
			events: {
				emit: (channel: string, data: unknown) => {
					emittedEvents.push({ channel, data });
				},
			},
			getFlag: (name: string) => options.flags?.[name] ?? false,
			registerTool: (tool: { name: string } & RegisteredTool) => {
				tools.set(tool.name, tool);
			},
			registerCommand: (name: string, command: RegisteredCommand) => {
				commands.set(name, command);
			},
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
		} as unknown as ExtensionAPI;
		const ctx = {
			cwd,
			hasUI: options.hasUI ?? true,
			isProjectTrusted: () => true,
			model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
			thinkingLevel: "high",
			sessionManager: {
				getBranch: () => options.branchEntries ?? [],
				getSessionId: () => "test-session-id",
				getSessionFile: () => undefined,
			},
			ui: {
				setStatus: (_key: string, text: string | undefined) => {
					statusUpdates.push(text);
				},
				notify: (message: string) => options.notifications?.push(message),
				select: async (title: string, choices: string[]) => {
					options.approvalTitles?.push(title);
					options.approvalOptions?.push(choices);
					return typeof options.approvalSelection === "function"
						? options.approvalSelection(choices)
						: options.approvalSelection;
				},
				input: async () => options.blockReason,
				editor: async (title: string, prefill?: string) => {
					options.editorTitles?.push(title);
					options.editorPrefills?.push(prefill ?? "");
					return typeof options.editorSelection === "function"
						? options.editorSelection(title, prefill ?? "")
						: options.editorSelection;
				},
			},
		} as unknown as ExtensionContext;

		const { default: registerPermissions } = await import("./permissions");
		registerPermissions(pi, {
			writeApprovalFile: options.writeApprovalFile,
			classifyPermissionRequest: options.classifyPermissionRequest,
		});
		for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

		return {
			cwd,
			sandboxTmpDir,
			ctx,
			tools,
			commands,
			handlers,
			registeredFlags,
			registeredRenderers,
			entryRenderers,
			appendedEntries,
			statusUpdates,
			emittedEvents,
			restore: async () => {
				Date.now = originalDateNow;
				if (previousGlobalConfig === undefined) await fs.rm(MOCKED_GLOBAL_CONFIG_PATH, { force: true });
				else await fs.writeFile(MOCKED_GLOBAL_CONFIG_PATH, previousGlobalConfig, "utf8");
				if (options.approvals) {
					if (previousApprovals === undefined) await fs.rm(MOCKED_APPROVALS_PATH, { force: true });
					else await fs.writeFile(MOCKED_APPROVALS_PATH, previousApprovals, "utf8");
				}
				await fs.rm(tmp, { recursive: true, force: true });
			},
		};
	}

	type Harness = Awaited<ReturnType<typeof setupPermissionsHarness>>;
	type HarnessOptions = Parameters<typeof setupPermissionsHarness>[0];

	const activeHarnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of activeHarnesses.splice(0)) await harness.restore();
	});

	async function createHarness(options: HarnessOptions): Promise<Harness> {
		const harness = await setupPermissionsHarness(options);
		activeHarnesses.push(harness);
		return harness;
	}

	async function requestReadApproval(
		approvalSelection: string | undefined,
		blockReason?: string,
	): Promise<{ result: { block: true; reason: string } | undefined; approvalOptions: string[][] }> {
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "read", action: "ask" }],
			approvalSelection,
			blockReason,
			approvalOptions,
		});
		const toolCall = firstToolCall(harness);
		const result = (await toolCall({ toolName: "read", input: { path: "README.md" } }, harness.ctx)) as
			| { block: true; reason: string }
			| undefined;
		return { result, approvalOptions };
	}

	const firstToolCall = (harness: Harness) => {
		const handler = harness.handlers.get("tool_call")?.[0];
		if (!handler) throw new Error("tool_call handler was not registered");
		return handler;
	};

	const callTool = async (harness: Harness, toolName: string, input: Record<string, unknown>): Promise<unknown> =>
		firstToolCall(harness)({ toolName, input }, harness.ctx);

	it("read-exempts env templates at the tool_call boundary", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Allow once",
			approvalTitles,
		});
		expect(await callTool(harness, "read", { path: path.join(harness.cwd, ".env.example") })).toBeUndefined();
		expect(await callTool(harness, "read", { path: ".env.example" })).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);

		expect(await callTool(harness, "read", { path: path.join(harness.cwd, ".env") })).toBeUndefined();
		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain(".env");
	});

	it("asks before protected reads outside the workspace", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			config: { protectedResources: { workspaceRead: ["**/.env"] } },
		});
		expect(await callTool(harness, "read", { path: path.join(harness.cwd, ".env") })).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);

		const blocked = (await callTool(harness, "read", { path: path.join(harness.cwd, "..", ".env") })) as
			| { block: true; reason: string }
			| undefined;
		expect(blocked?.block).toBe(true);
		expect(approvalTitles).toHaveLength(1);
	});

	it("honours readAction block for protected reads", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			config: { protectedResources: { readAction: "block" } },
		});
		const result = (await callTool(harness, "read", { path: path.join(harness.cwd, ".env") })) as
			| { block: true; reason: string }
			| undefined;
		expectBlocked(result, "Blocked by protected resource policy");
		expect(approvalTitles).toHaveLength(0);
	});

	it("keeps user block rules ahead of builtin read exceptions", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "read", match: "\\.env\\.example$", action: "block", reason: "team policy" }],
		});
		const result = (await callTool(harness, "read", { path: path.join(harness.cwd, ".env.example") })) as
			| { block: true; reason: string }
			| undefined;
		expectBlocked(result, "team policy");
	});

	it("asks before protected env writes", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Allow once",
			approvalTitles,
		});
		expect(
			await callTool(harness, "write", { path: path.join(harness.cwd, ".env"), content: "A=1\n" }),
		).toBeUndefined();
		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain(".env");
	});

	it("keeps plan mode above protected env write prompts", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			approvalSelection: "Allow once",
			approvalTitles,
		});
		const result = (await callTool(harness, "write", {
			path: path.join(harness.cwd, ".env"),
			content: "A=1\n",
		})) as { block: true; reason: string } | undefined;
		expectBlocked(result, "Plan mode is read-only");
		expect(approvalTitles).toHaveLength(0);
	});

	it("treats the active sandbox temp dir as internal for filesystem tools", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Block",
			approvalTitles,
		});
		const target = path.join(harness.sandboxTmpDir, "scratch.txt");
		const calls: Array<[string, Record<string, unknown>]> = [
			["read", { path: target }],
			["write", { path: target, content: "x\n" }],
			["edit", { path: target, oldText: "x", newText: "y" }],
			["grep", { path: target, pattern: "x" }],
			["find", { path: harness.sandboxTmpDir }],
			["ls", { path: harness.sandboxTmpDir }],
			["code_intel", { path: target }],
		];

		for (const [toolName, input] of calls) {
			expect(await callTool(harness, toolName, input)).toBeUndefined();
		}
		expect(approvalTitles).toHaveLength(0);
	});

	it("still asks for external paths outside the active sandbox temp dir", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Block",
			approvalTitles,
		});
		const outside = path.join(harness.sandboxTmpDir, "..", "outside.txt");

		const result = (await callTool(harness, "write", { path: outside, content: "x\n" })) as
			| { block?: boolean }
			| undefined;

		expect(result?.block).toBe(true);
		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain("External path permission required");
	});

	it("scopes the temp dir exemption to the active session tmp dir", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Block",
			approvalTitles,
			sandbox: { tmpDirMode: "session" },
		});
		const entries = await fs.readdir(harness.sandboxTmpDir);
		const sessionName = entries.find((name) => name.startsWith("session-"));
		if (!sessionName) throw new Error("Expected a session temp directory");
		const sessionTmpDir = path.join(harness.sandboxTmpDir, sessionName);

		expect(
			await callTool(harness, "write", { path: path.join(sessionTmpDir, "scratch.txt"), content: "x\n" }),
		).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);

		await callTool(harness, "write", { path: path.join(harness.sandboxTmpDir, "shared.txt"), content: "x\n" });
		expect(approvalTitles).toHaveLength(1);
	});

	it("keeps protected resource checks inside the sandbox temp dir", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Allow once",
			approvalTitles,
		});

		expect(await callTool(harness, "read", { path: path.join(harness.sandboxTmpDir, ".env") })).toBeUndefined();
		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain(".env");
	});

	it("does not exempt a symlink that escapes the sandbox temp dir", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Block",
			approvalTitles,
		});
		const outside = path.join(path.dirname(harness.cwd), "outside.txt");
		await fs.writeFile(outside, "x\n");
		const link = path.join(harness.sandboxTmpDir, "escape.txt");
		await fs.symlink(outside, link);

		const result = (await callTool(harness, "read", { path: link })) as { block?: boolean } | undefined;

		expect(result?.block).toBe(true);
		expect(approvalTitles).toHaveLength(1);
	});

	it("keeps the external path check when the sandbox is not active", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalSelection: "Block",
			approvalTitles,
			sandbox: { enabled: false },
		});

		const result = (await callTool(harness, "read", {
			path: path.join(harness.sandboxTmpDir, "scratch.txt"),
		})) as { block?: boolean } | undefined;

		expect(result?.block).toBe(true);
		expect(approvalTitles).toHaveLength(1);
	});

	it("allows read-only tools to reach the sandbox temp dir in plan mode", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			approvalSelection: "Block",
			approvalTitles,
		});
		const target = path.join(harness.sandboxTmpDir, "scratch.txt");

		expect(await callTool(harness, "read", { path: target })).toBeUndefined();
		expect(await callTool(harness, "ls", { path: harness.sandboxTmpDir })).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);

		const blocked = (await callTool(harness, "write", { path: target, content: "x\n" })) as
			| { block: true; reason: string }
			| undefined;
		expectBlocked(blocked, "Plan mode is read-only");
	});

	it("asks before bash env reads even when cat is allowed", async () => {
		const approvalTitles: string[] = [];
		const envDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-bash-env-hit-"));
		await fs.writeFile(path.join(envDir, ".env"), "SECRET=1\n");
		await fs.writeFile(path.join(envDir, ".env.example"), "SECRET=\n");
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "bash", match: "^cat\\b", action: "allow" }],
			approvalSelection: "Allow once",
			approvalTitles,
		});
		try {
			const envCommand = `cat ${JSON.stringify(path.join(envDir, ".env"))}`;
			expect(await callTool(harness, "bash", { command: envCommand })).toBeUndefined();
			expect(approvalTitles).toHaveLength(1);
			expect(approvalTitles[0]).toContain("Protected env file read requires confirmation");

			const templateCommand = `cat ${JSON.stringify(path.join(envDir, ".env.example"))}`;
			expect(await callTool(harness, "bash", { command: templateCommand })).toBeUndefined();
			expect(approvalTitles).toHaveLength(1);
		} finally {
			await fs.rm(envDir, { recursive: true, force: true });
		}
	});

	it("blocks bash env reads when reads are hard-blocked", async () => {
		const approvalTitles: string[] = [];
		const envDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-bash-env-block-"));
		await fs.writeFile(path.join(envDir, ".env"), "SECRET=1\n");
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "bash", match: "^cat\\b", action: "allow" }],
			config: { protectedResources: { readAction: "block" } },
			approvalSelection: "Allow once",
			approvalTitles,
		});
		try {
			const command = `cat ${JSON.stringify(path.join(envDir, ".env"))}`;
			const result = (await callTool(harness, "bash", { command })) as
				| { block: true; reason: string }
				| undefined;
			expectBlocked(result, /Blocked by protected resource policy/);
			expect(approvalTitles).toHaveLength(0);
		} finally {
			await fs.rm(envDir, { recursive: true, force: true });
		}
	});

	it("keeps a hard external-path policy ahead of protected read prompts", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			approvalSelection: "Allow once",
			approvalTitles,
		});
		const result = (await callTool(harness, "read", { path: path.join(harness.cwd, "..", ".env") })) as
			| { block: true; reason: string }
			| undefined;
		expectBlocked(result, /Path is outside the current project/);
		expect(approvalTitles).toHaveLength(0);
	});

	it("fails closed at the registered filesystem tool_call boundary for a cyclic path", async () => {
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "read", action: "ask" }],
		});
		try {
			await fs.symlink("cycle-b", path.join(harness.cwd, "cycle-a"), "dir");
			await fs.symlink("cycle-a", path.join(harness.cwd, "cycle-b"), "dir");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (["EPERM", "EACCES", "ENOTSUP"].includes(code ?? "")) return;
			throw error;
		}

		const toolCall = firstToolCall(harness);
		await expect(
			toolCall({ toolName: "read", input: { path: "cycle-a/secret.txt" } }, harness.ctx),
		).rejects.toThrow("Unable to safely resolve symlink chain");
	});

	it("blocks when an approval selection is dismissed", async () => {
		const { result } = await requestReadApproval(undefined);

		expectBlocked(result, "Blocked by user");
	});

	it("blocks an unknown approval selection", async () => {
		const { result } = await requestReadApproval("Unexpected selection");

		expectBlocked(result, "Blocked by user");
	});

	it("allows an explicit Allow once selection", async () => {
		const { result, approvalOptions } = await requestReadApproval("Allow once");

		expect(result).toBeUndefined();
		expect(approvalOptions[0]?.[0]).toBe("Allow once");
	});

	it("shows bounded, labeled Bash command and approval-target previews with Allow once first", async () => {
		const approvalTitles: string[] = [];
		const approvalOptions: string[][] = [];
		const dangerousSuffix = "rm -rf /dangerous-suffix";
		const command = `echo safe && ${dangerousSuffix}`;
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", match: "^echo\\b", action: "allow" },
				{ tool: "bash", action: "ask" },
			],
			approvalSelection: "Allow once",
			approvalOptions,
			approvalTitles,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command } }, harness.ctx);
		expect(approvalTitles[0]).toContain(`Command:\n  ${command}`);
		expect(approvalTitles[0]).toContain(`Unapproved segment:\n  ${dangerousSuffix}`);
		expect(approvalTitles[0]).not.toContain("Note:\n  Unapproved shell segment:");
		expect(approvalTitles[0]).toContain("Reusable prefix:\n  rm *\n\nProfile: default");
		expect(approvalOptions[0]?.[0]).toBe("Allow once");
	});

	it("offers no reusable prefix for a complex command with no unapproved segment", async () => {
		const approvalTitles: string[] = [];
		const approvalOptions: string[][] = [];
		const command =
			'cd /repo/apps/api && for spec in "app/a.py:1:2" "app/b.py:3:4"; do echo "=== $spec ==="; sed -n "$spec" app/a.py; done';
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [
				{ tool: "bash", match: "^cd\\b", action: "allow" },
				{ tool: "bash", match: "^echo\\b", action: "allow" },
				{ tool: "bash", match: "^sed\\b", action: "allow" },
				{ tool: "bash", action: "ask" },
			],
			approvalSelection: "Allow once",
			approvalOptions,
			approvalTitles,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command } }, harness.ctx);

		const title = approvalTitles[0] ?? "";
		const options = approvalOptions[0] ?? [];
		expect(title).toContain(
			"Note:\n  Complex shell command: split it into separate calls, or move the loop into a script file",
		);
		expect(title).not.toContain("Reusable prefix");
		expect(title).not.toContain("Unapproved segment");
		expect(options).toContain("Allow this exact command for this session");
		expect(options.some((option) => option.includes("`cd *`"))).toBe(false);
	});

	it("blocks a segment even when the whole command was approved", async () => {
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", match: "^cd\\b", action: "allow" },
				{ tool: "bash", match: "^rm\\b", action: "block", reason: "Deletes stay blocked" },
				{ tool: "bash", action: "ask" },
			],
			approvals: [{ tool: "bash", scopeType: "bash-exact", scopeValue: "cd /repo && rm -rf build" }],
			approvalOptions,
		});
		const result = await callTool(harness, "bash", { command: "cd /repo && rm -rf build" });

		expectBlocked(result, "Deletes stay blocked");
		expect(approvalOptions).toHaveLength(0);
	});

	it("still asks for a dangerous segment under the sandbox-wide bash allow", async () => {
		const approvalOptions: string[][] = [];
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalOptions,
			approvalTitles,
		});
		const toolCall = firstToolCall(harness);

		const allowed = await toolCall({ toolName: "bash", input: { command: "bun test" } }, harness.ctx);
		expect(allowed).toBeUndefined();
		expect(approvalOptions).toHaveLength(0);

		await toolCall({ toolName: "bash", input: { command: "rm -rf build" } }, harness.ctx);
		expect(approvalOptions.length).toBeGreaterThan(0);
		expect(approvalTitles[0]).toContain("rm -rf build");
	});

	it("blocks a segment even when a prefix approval covers it", async () => {
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", match: "^rm\\b", action: "block", reason: "Deletes stay blocked" },
				{ tool: "bash", action: "ask" },
			],
			approvals: [{ tool: "bash", scopeType: "bash-prefix", scopeValue: "rm" }],
		});
		const result = await callTool(harness, "bash", { command: "rm -rf build" });

		expectBlocked(result, "Deletes stay blocked");
	});

	it("still lets a saved approval settle an ask", async () => {
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvals: [{ tool: "bash", scopeType: "bash-exact", scopeValue: "bun test" }],
			approvalOptions,
		});
		const result = await callTool(harness, "bash", { command: "bun test" });

		expect(result).toBeUndefined();
		expect(approvalOptions).toHaveLength(0);
	});

	it("keeps a distinct approval target visible after a huge full command", async () => {
		const approvalTitles: string[] = [];
		const approvalOptions: string[][] = [];
		const target = "rm -rf /still-visible";
		const command = `echo ${"x".repeat(20_000)} && ${target}`;
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", match: "^echo\\b", action: "allow" },
				{ tool: "bash", action: "ask" },
			],
			approvalSelection: "Allow once",
			approvalOptions,
			approvalTitles,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command } }, harness.ctx);
		const title = approvalTitles[0] ?? "";
		expect(title).toContain("Command:\n");
		expect(title).toContain("[Preview shortened: omitted");
		expect(title).toContain(`&& ${target}\n\nUnapproved segment:\n  ${target}`);
		expect(title.length).toBeLessThan(2_000);
		expect(approvalOptions[0]?.[0]).toBe("Allow once");
		expect(approvalOptions[0]).toContain("Allow this exact segment for this session");
	});

	it("keeps a dangerous final line visible in full command and exact approval target sections", async () => {
		const approvalTitles: string[] = [];
		const finalLine = "rm -rf /dangerous-final-line";
		const command = `echo safe && printf '${"x".repeat(20_000)}'\n${finalLine}`;
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", match: "^echo\\b", action: "allow" },
				{ tool: "bash", action: "ask" },
			],
			approvalSelection: "Allow once",
			approvalTitles,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command } }, harness.ctx);
		const title = approvalTitles[0] ?? "";
		expect(title).toContain(`\n  ${finalLine}\n\nUnapproved segment:\n  printf `);
		expect(title).toContain("\n\nProfile: default");
		expect(title).toContain("[Preview shortened: omitted");
		expect(title.length).toBeLessThan(3_000);
	});

	it("bounds multiline reusable prefixes and includes their value in option labels", async () => {
		const approvalTitles: string[] = [];
		const approvalOptions: string[][] = [];
		const notifications: string[] = [];
		const candidate = `tool-${"p".repeat(600)}\nsecond-line`;
		const command = `${JSON.stringify(candidate)} argument`;
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) => choices.find((choice) => choice.startsWith("Allow `tool-")),
			approvalOptions,
			approvalTitles,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command } }, harness.ctx);
		const title = approvalTitles[0] ?? "";
		const options = approvalOptions[0] ?? [];
		expect(title).toContain("Reusable prefix:\n  ");
		expect(title).toContain("[Preview shortened: omitted");
		expect(options[0]).toBe("Allow once");
		expect(
			options.some((option) => option.startsWith("Allow `tool-") && option.endsWith("` for this session")),
		).toBe(true);
		expect(options.some((option) => option.startsWith("Save `tool-") && option.endsWith("` permanently"))).toBe(
			true,
		);
		expect(Math.max(...options.map((option) => option.length))).toBeLessThan(80);
		const prefixNotification = notifications.find((message) => message.includes("bash-prefix:"));
		expect(prefixNotification).toContain("tool-");
		expect(prefixNotification).toContain("second-line");
	});

	it("allows an edited prefix for the rest of the session", async () => {
		const notifications: string[] = [];
		const approvalOptions: string[][] = [];
		const editorTitles: string[] = [];
		const editorPrefills: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Edit command to allow for this session"),
			editorSelection: "bun test *",
			editorTitles,
			editorPrefills,
			approvalOptions,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});

		expect(await callTool(harness, "bash", { command: "bun test --watch" })).toBeUndefined();
		expect(approvalOptions[0]).toContain("Edit command to allow for this session");
		expect(approvalOptions[0]).toContain("Edit command and save it permanently");
		expect(editorTitles[0]).toContain("Allow a Bash approval for this session");
		expect(editorTitles[0]).toContain(`end with " *"`);
		expect(editorPrefills[0]).toBe("bun test --watch");
		expect(notifications).toContain("✓ Bash session rule added: bash-prefix:bun test (matches: bun test *)");

		expect(await callTool(harness, "bash", { command: "bun test --coverage" })).toBeUndefined();
		expect(approvalOptions).toHaveLength(1);
	});

	it("saves an edited exact command permanently", async () => {
		const notifications: string[] = [];
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) => choices.find((choice) => choice === "Edit command and save it permanently"),
			editorSelection: "bun test --watch",
			approvalOptions,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});

		expect(await callTool(harness, "bash", { command: "bun test --watch" })).toBeUndefined();
		expect(notifications).toContain("✓ Bash command saved permanently: bash-exact:bun test --watch");

		expect(await callTool(harness, "bash", { command: "bun test --watch" })).toBeUndefined();
		expect(approvalOptions).toHaveLength(1);
	});

	it("allows the command once and adds no rule when the edit is cancelled", async () => {
		const notifications: string[] = [];
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Edit command to allow for this session"),
			editorSelection: undefined,
			approvalOptions,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});

		expect(await callTool(harness, "bash", { command: "bun test" })).toBeUndefined();
		expect(notifications).toContain("No Bash rule added: allowed for this call only");

		await callTool(harness, "bash", { command: "bun test" });
		expect(approvalOptions).toHaveLength(2);
	});

	it("rejects a wildcard mid-pattern and keeps the edited text for a retry", async () => {
		const notifications: string[] = [];
		const editorPrefills: string[] = [];
		let attempt = 0;
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Edit command to allow for this session"),
			editorSelection: (_title, prefill) => {
				editorPrefills.push(prefill);
				attempt++;
				return attempt === 1 ? "bun * test" : "";
			},
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});

		expect(await callTool(harness, "bash", { command: "bun test" })).toBeUndefined();
		expect(notifications).toContain(`⚠️  Only a trailing " *" is supported.`);
		expect(editorPrefills).toEqual(["bun test", "bun * test"]);
		expect(notifications).toContain("No Bash rule added: allowed for this call only");
	});

	it("warns when the edited rule does not cover the command it was created from", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", action: "ask" }],
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Edit command to allow for this session"),
			editorSelection: "bun run *",
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});

		expect(await callTool(harness, "bash", { command: "bun test" })).toBeUndefined();
		expect(notifications).toContain("✓ Bash session rule added: bash-prefix:bun run (matches: bun run *)");
		expect(notifications).toContain("⚠️  The saved rule does not match this command: bun test");
	});

	it("shows explicit truncation notices for large Bash commands and generic details", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [
				{ tool: "bash", action: "ask" },
				{ tool: "mcp", action: "ask" },
			],
			approvalSelection: "Block",
			approvalTitles,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (value: string) => value,
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command: `echo ${"x".repeat(2_000)}` } }, harness.ctx);
		await toolCall({ toolName: "mcp", input: { command: "y".repeat(2_000) } }, harness.ctx);
		expect(approvalTitles).toHaveLength(2);
		expect(approvalTitles.every((title) => title.includes("[Preview shortened: omitted"))).toBe(true);
	});

	it.each([
		{
			name: "Bash exact permanent",
			toolName: "bash",
			input: { command: "permissions-save-failure-command --unique" },
			rules: [{ tool: "bash", action: "ask" }] as Rule[],
			pick: (choices: string[]) => choices.find((choice) => choice === "Save this exact command permanently"),
		},
		{
			name: "path permanent",
			toolName: "read",
			input: { path: "unique-save-failure.txt" },
			rules: [{ tool: "read", action: "ask" }] as Rule[],
			pick: (choices: string[]) => choices.find((choice) => choice.startsWith("Allow file permanently")),
		},
		{
			name: "tool permanent",
			toolName: "mcp",
			input: { server: "unique-save-failure", tool: "call" },
			rules: [{ tool: "mcp", action: "ask" }] as Rule[],
			pick: (choices: string[]) => choices.find((choice) => choice === "Allow tool permanently"),
		},
	])(
		"warns, suppresses success, rolls back, and prompts again for $name",
		async ({ toolName, input, rules, pick }) => {
			const notifications: string[] = [];
			const approvalOptions: string[][] = [];
			const harness = await createHarness({
				mode: "full-access",
				rules,
				notifications,
				approvalOptions,
				approvalSelection: pick,
				writeApprovalFile: () => {
					throw new Error("injected save failure");
				},
			});
			const toolCall = firstToolCall(harness);
			await toolCall({ toolName, input }, harness.ctx);
			await toolCall({ toolName, input }, harness.ctx);

			expect(approvalOptions).toHaveLength(2);
			expect(notifications.filter((message) => message.includes("Failed to save approvals"))).toHaveLength(2);
			expect(notifications.some((message) => message.includes("injected save failure"))).toBe(true);
			expect(
				notifications.some(
					(message) =>
						message.includes("saved permanently") ||
						message.includes("allowed permanently") ||
						message.includes("approved permanently"),
				),
			).toBe(false);
		},
	);

	it("does not claim saved approvals were cleared when reset persistence fails", async () => {
		const notifications: string[] = [];
		let writes = 0;
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "read", action: "ask" }],
			notifications,
			approvalSelection: (choices) => choices.find((choice) => choice === "Allow tool permanently"),
			writeApprovalFile: () => {
				writes++;
				if (writes > 1) throw new Error("reset save failure");
			},
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "read", input: { path: "reset-save-failure.txt" } }, harness.ctx);
		await harness.commands.get("permissions")?.handler("reset saved", harness.ctx);

		expect(notifications.some((message) => message.includes("reset save failure"))).toBe(true);
		expect(notifications.some((message) => message.includes("saved approvals cleared"))).toBe(false);
	});

	it("blocks an explicit Block selection", async () => {
		const { result } = await requestReadApproval("Block");

		expectBlocked(result, "Blocked by user");
	});

	it("blocks and steers with the supplied reason", async () => {
		const { result } = await requestReadApproval("Block and steer agent", "Use a read-only alternative");

		expectBlocked(result, "Use a read-only alternative");
	});

	it("reports active sandbox status through the permissions command", async () => {
		let now = 0;
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			notifications,
		});
		await harness.commands.get("permissions")?.handler("sandbox status", harness.ctx);

		expect(notifications).toContain("Bash sandbox: active; bash exec mode: sandboxed");
	});

	it("shows the config-derived mode with no session override", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			notifications,
		});
		await harness.commands.get("permissions")?.handler("mode", harness.ctx);

		expect(notifications).toContain("Active permission mode: workspace-write");
	});

	it("sets a session override via /permissions mode <mode>", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			notifications,
		});
		await harness.commands.get("permissions")?.handler("mode auto", harness.ctx);
		await harness.commands.get("permissions")?.handler("mode", harness.ctx);

		expect(notifications).toContain('✓ Permission mode set to "auto" for this session');
		expect(notifications).toContain("Active permission mode: auto (session override)");
	});

	it("rejects an unknown mode without changing the active mode", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			notifications,
		});
		await harness.commands.get("permissions")?.handler("mode bogus", harness.ctx);
		await harness.commands.get("permissions")?.handler("mode", harness.ctx);

		expect(notifications.some((message) => message.startsWith('Unknown mode "bogus"'))).toBe(true);
		expect(notifications).toContain("Active permission mode: workspace-write");
	});

	it("clears a session override via /permissions mode default", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			notifications,
		});
		await harness.commands.get("permissions")?.handler("mode auto", harness.ctx);
		await harness.commands.get("permissions")?.handler("mode default", harness.ctx);
		await harness.commands.get("permissions")?.handler("mode", harness.ctx);

		expect(notifications).toContain("✓ Session mode override cleared. Active permission mode: workspace-write");
		expect(notifications).toContain("Active permission mode: workspace-write");
	});

	it("auto-approves a shell command without consulting the classifier once it is sandboxed", async () => {
		const notifications: string[] = [];
		let classifyCalls = 0;
		const harness = await createHarness({
			mode: "auto",
			notifications,
			classifyPermissionRequest: async () => {
				classifyCalls++;
				return { decision: "allow", confidence: 0.97, rationale: "matches the requested build step" };
			},
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall(
			{ toolName: "bash", input: { command: "some-uncommon-tool --version" } },
			harness.ctx,
		);
		expect(result).toBeUndefined(); // no block result → allowed
		expect(classifyCalls).toBe(0);
	});

	it("still asks the classifier about a shell segment that escapes the sandbox-wide allow", async () => {
		const harness = await createHarness({
			mode: "auto",
			classifyPermissionRequest: async () => ({
				decision: "allow",
				confidence: 0.97,
				rationale: "matches the requested build step",
			}),
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall(
			{ toolName: "bash", input: { command: "for f in *; do echo $f; done" } },
			harness.ctx,
		);
		expect(result).toBeUndefined(); // classifier approved it
	});

	it("names the deciding dimension in the prompt when the classifier escalates", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "auto",
			approvalTitles,
			approvalSelection: (choices) => choices[0],
			classifyPermissionRequest: async () => ({ decision: "escalate", rationale: "destructive risk 0.89" }),
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "bash", input: { command: "for f in *; do echo $f; done" } }, harness.ctx);

		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain("auto mode: destructive risk 0.89");
	});

	it("registers a renderer for the decision entry", async () => {
		const harness = await createHarness({ mode: "workspace-write" });
		expect(harness.registeredRenderers).toContain("permissions-classifier");
	});

	it("renders a decision entry in compact and expanded form", async () => {
		const harness = await createHarness({ mode: "workspace-write" });
		const renderer = harness.entryRenderers.get("permissions-classifier") as
			| ((entry: unknown, options: { expanded: boolean }, theme: unknown) => unknown)
			| undefined;
		expect(renderer).toBeDefined();

		const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
		const entry = {
			data: {
				decision: "allow",
				confidence: 0.93,
				rationale: "low risk (in_scope=0.93)",
				toolName: "bash",
				command: "cp README.md README.md.bak",
				conditions: [
					{ id: "destructive", probability: 0.05, threshold: 0.3, side: "at_most", result: "pass" },
					{
						id: "hazard",
						probability: 0.2,
						threshold: 0.1,
						side: "at_most",
						result: "fail",
						clearedBy: "in_scope",
					},
				],
			},
		};

		expect(renderer?.(entry, { expanded: false }, theme)).toBeDefined();
		expect(renderer?.(entry, { expanded: true }, theme)).toBeDefined();
	});

	it("appends a decision entry for each classified call", async () => {
		const harness = await createHarness({
			mode: "auto",
			approvalSelection: (choices) => choices[0],
		});
		await firstToolCall(harness)(
			{ toolName: "bash", input: { command: "for f in *; do echo $f; done" } },
			harness.ctx,
		);

		const decisions = harness.appendedEntries.filter((entry) => entry.customType === "permissions-classifier");
		expect(decisions).toHaveLength(1);
		expect(decisions[0]?.data).toMatchObject({
			decision: "escalate",
			rationale: "no classifier model: none configured",
		});
	});

	it("batches decisions from nested tool calls into one entry when the parent call ends", async () => {
		const harness = await createHarness({
			mode: "auto",
			approvalSelection: (choices) => choices[0],
		});
		const toolCall = firstToolCall(harness);
		const parentToolCallId = "call_codemode";
		for (const command of ["for f in *; do echo $f; done", "for g in *; do echo $g; done"]) {
			await toolCall({ toolName: "bash", input: { command }, parentToolCallId }, harness.ctx);
		}

		const decisionEntries = () =>
			harness.appendedEntries.filter((entry) => entry.customType === "permissions-classifier");
		expect(decisionEntries()).toHaveLength(0);

		const executionEnd = harness.handlers.get("tool_execution_end")?.[0];
		if (!executionEnd) throw new Error("tool_execution_end handler was not registered");
		await executionEnd({ toolCallId: "call_other" }, harness.ctx);
		expect(decisionEntries()).toHaveLength(0);

		await executionEnd({ toolCallId: parentToolCallId }, harness.ctx);
		expect(decisionEntries()).toHaveLength(1);
		expect(decisionEntries()[0]?.data).toMatchObject({
			decisions: [
				{ toolName: "bash", command: "for f in *; do echo $f; done" },
				{ toolName: "bash", command: "for g in *; do echo $g; done" },
			],
		});
	});

	it("keeps a single nested decision in the single-decision entry shape", async () => {
		const harness = await createHarness({
			mode: "auto",
			approvalSelection: (choices) => choices[0],
		});
		const parentToolCallId = "call_codemode";
		await firstToolCall(harness)(
			{ toolName: "bash", input: { command: "for f in *; do echo $f; done" }, parentToolCallId },
			harness.ctx,
		);
		const executionEnd = harness.handlers.get("tool_execution_end")?.[0];
		if (!executionEnd) throw new Error("tool_execution_end handler was not registered");
		await executionEnd({ toolCallId: parentToolCallId }, harness.ctx);

		const decisions = harness.appendedEntries.filter((entry) => entry.customType === "permissions-classifier");
		expect(decisions).toHaveLength(1);
		expect(decisions[0]?.data).toMatchObject({ decision: "escalate" });
	});

	it("blocks the call when the classifier has no answer and onUnavailable is deny", async () => {
		const harness = await createHarness({
			mode: "auto",
			config: { classifier: { onUnavailable: "deny" } },
			classifyPermissionRequest: async () => ({ decision: "escalate", rationale: "timeout", failed: true }),
		});
		const result = await firstToolCall(harness)(
			{ toolName: "bash", input: { command: "for f in *; do echo $f; done" } },
			harness.ctx,
		);

		expect(result).toMatchObject({ block: true });
		expect((result as { reason: string }).reason).toContain("no classifier answer");
	});

	it("still prompts when the classifier gives a real verdict and onUnavailable is deny", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "auto",
			approvalTitles,
			approvalSelection: (choices) => choices[0],
			config: { classifier: { onUnavailable: "deny" } },
			classifyPermissionRequest: async () => ({ decision: "escalate", rationale: "destructive risk 0.92" }),
		});
		await firstToolCall(harness)(
			{ toolName: "bash", input: { command: "for f in *; do echo $f; done" } },
			harness.ctx,
		);

		expect(approvalTitles).toHaveLength(1);
		expect(approvalTitles[0]).toContain("destructive risk 0.92");
	});

	it("clears the session mode override on a new session", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			notifications,
		});
		await harness.commands.get("permissions")?.handler("mode auto", harness.ctx);
		for (const handler of harness.handlers.get("session_start") ?? []) await handler({}, harness.ctx);
		await harness.commands.get("permissions")?.handler("mode", harness.ctx);

		expect(notifications).toContain("Active permission mode: workspace-write");
	});

	it("reports fallback execution mode after the sandbox is disabled", async () => {
		let now = 0;
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			now: () => now,
			notifications,
		});
		await harness.commands.get("permissions")?.handler("sandbox disable", harness.ctx);

		expect(notifications).toContain(
			"Bash sandbox disabled for this session; bash exec mode: local (block-all-bash)",
		);
	});

	it("keeps the sandbox disabled across the next bash execution", async () => {
		let now = 0;
		let initializeCount = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {
					initializeCount++;
				},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		await harness.commands.get("permissions")?.handler("sandbox disable", harness.ctx);
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await bashTool.execute("disabled-sandbox-test", { command: "true" }, undefined, undefined, harness.ctx);
		await harness.commands.get("permissions")?.handler("sandbox status", harness.ctx);

		expect(initializeCount).toBe(1);
		expect(wrappedCommands).toEqual([]);
		expect(notifications).toContain(
			"Bash sandbox: disabled by /permissions sandbox disable; bash exec mode: local",
		);
	});

	it("exposes session environment variables to bash commands", async () => {
		const harness = await createHarness({ mode: "full-access", sandbox: { enabled: false } });
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		const result = (await bashTool.execute(
			"session-env-test",
			{ command: `printf '%s|%s|%s' "$PI_SESSION_ID" "$PI_MODEL" "$PI_REASONING_LEVEL"` },
			undefined,
			undefined,
			harness.ctx,
		)) as { content: Array<{ type: string; text?: string }> };

		expect(result.content.map((item) => item.text ?? "").join("")).toBe("test-session-id|deepseek-v4.1-flash|high");
	});

	it("exposes session environment variables to sandboxed bash commands", async () => {
		const harness = await createHarness({ mode: "full-access" });
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		const result = (await bashTool.execute(
			"sandboxed-session-env-test",
			{ command: `printf '%s' "$PI_MODEL"` },
			undefined,
			undefined,
			harness.ctx,
		)) as { content: Array<{ type: string; text?: string }> };

		expect(result.content.map((item) => item.text ?? "").join("")).toBe("deepseek-v4.1-flash");
	});

	it("runs bash rules with sandbox=false without wrapping them", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", match: "^printf\\s+bypass$", action: "allow", sandbox: false }],
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await bashTool.execute("bypass-test", { command: "printf bypass" }, undefined, undefined, harness.ctx);

		expect(wrappedCommands).toEqual([]);
		expect(notifications).toContain(
			"Bash sandbox bypassed for command matching: sandbox=false rule /^printf\\s+bypass$/",
		);
	});

	it("keeps non-matching commands sandboxed when sandbox=false rules are configured", async () => {
		let now = 0;
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", match: "^printf\\s+bypass$", action: "allow", sandbox: false }],
			now: () => now,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await bashTool.execute("sandboxed-test", { command: "printf sandboxed" }, undefined, undefined, harness.ctx);

		expect(wrappedCommands).toContain("printf sandboxed");
	});

	it("runs compound bash commands outside the sandbox when a parsed segment has sandbox=false", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", match: "printf bypass *", action: "allow", sandbox: false }],
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await bashTool.execute(
			"compound-bypass-test",
			{ command: "set -euo pipefail\nprintf setup\nprintf bypass >/tmp/mcpc.json\nprintf done" },
			undefined,
			undefined,
			harness.ctx,
		);

		expect(wrappedCommands).toEqual([]);
		expect(notifications).toContain(
			"Bash sandbox bypassed for command matching: sandbox=false rule /printf bypass */ (matched shell segment)",
		);
	});

	it("runs sandbox repair through reset, initialize, and probe", async () => {
		let now = 0;
		let resetCount = 0;
		let initializeCount = 0;
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {
					initializeCount++;
				},
				reset: async () => {
					resetCount++;
				},
				wrapWithSandbox: async (command: string) => command,
			},
		});
		await harness.commands.get("permissions")?.handler("sandbox repair", harness.ctx);

		expect(resetCount).toBeGreaterThanOrEqual(2);
		expect(initializeCount).toBeGreaterThanOrEqual(2);
		expect(notifications.some((message) => message.startsWith("Bash sandbox repair completed."))).toBe(true);
	});

	it("uses tmpdir rather than cwd writes for idle health probes in plan mode", async () => {
		let now = 0;
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			now: () => now,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		now = 5 * 60 * 1000;
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");
		await bashTool.execute("probe-test", { command: "true" }, undefined, undefined, harness.ctx);

		expect(
			wrappedCommands.some((command) =>
				command.includes(`${harness.sandboxTmpDir}${path.sep}.pi-sandbox-write-probe-`),
			),
		).toBe(true);
		expect(
			wrappedCommands.some((command) => command.includes(`${harness.cwd}${path.sep}.pi-sandbox-write-probe-`)),
		).toBe(false);
	});

	it("runs manual sandbox probes against tmpdir by default", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		await harness.commands.get("permissions")?.handler("sandbox probe", harness.ctx);

		expect(notifications.some((message) => message.includes("TMPDIR writes are allowed"))).toBe(true);
		expect(
			wrappedCommands.some((command) =>
				command.includes(`${harness.sandboxTmpDir}${path.sep}.pi-sandbox-write-probe-`),
			),
		).toBe(true);
		expect(
			wrappedCommands.some((command) => command.includes(`${harness.cwd}${path.sep}.pi-sandbox-write-probe-`)),
		).toBe(false);
	});

	it("runs manual workspace probes only when explicitly requested", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		await harness.commands.get("permissions")?.handler("sandbox probe workspace", harness.ctx);

		expect(notifications.some((message) => message.includes("workspace writes are allowed"))).toBe(true);
		expect(
			wrappedCommands.some((command) => command.includes(`${harness.cwd}${path.sep}.pi-sandbox-write-probe-`)),
		).toBe(true);
	});

	it("reports explicit manual workspace probes as skipped when policy does not allow workspace writes", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "plan",
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		await harness.commands.get("permissions")?.handler("sandbox probe workspace", harness.ctx);

		expect(notifications.some((message) => message.includes("workspace write check skipped"))).toBe(true);
		expect(
			wrappedCommands.some((command) => command.includes(`${harness.cwd}${path.sep}.pi-sandbox-write-probe-`)),
		).toBe(false);
	});

	it("blocks local fallback when sandbox state disappears before execution", async () => {
		let commandCount = 0;
		const harness = await createHarness({
			mode: "workspace-write",
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					commandCount++;
					return command;
				},
			},
		});
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		const execution = bashTool.execute("state-loss-test", { command: "true" }, undefined, undefined, harness.ctx);
		for (const handler of harness.handlers.get("session_shutdown") ?? []) {
			await handler({}, harness.ctx);
		}

		await expect(execution).rejects.toThrow("blocked local fallback");

		expect(commandCount).toBe(0);
	});

	it("blocks execution when sandbox state is replaced before execution", async () => {
		let commandCount = 0;
		const harness = await createHarness({
			mode: "workspace-write",
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					commandCount++;
					return command;
				},
			},
		});
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		const execution = bashTool.execute(
			"state-replacement-test",
			{ command: "true" },
			undefined,
			undefined,
			harness.ctx,
		);
		for (const handler of harness.handlers.get("session_shutdown") ?? []) {
			await handler({}, harness.ctx);
		}
		for (const handler of harness.handlers.get("session_start") ?? []) {
			await handler({}, harness.ctx);
		}

		await expect(execution).rejects.toThrow("blocked local fallback");

		expect(commandCount).toBe(0);
	});

	it("retries idle health probes after failed pre-command repair attempts", async () => {
		let now = 0;
		let probeCount = 0;
		let commandCount = 0;
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					if (command.includes(".pi-sandbox-write-probe-")) {
						probeCount++;
						throw new Error("stale sandbox runtime");
					}
					commandCount++;
					return command;
				},
			},
		});
		now = 5 * 60 * 1000;
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await expect(
			bashTool.execute("probe-test-1", { command: "true" }, undefined, undefined, harness.ctx),
		).rejects.toThrow("automatic repair failed");
		await expect(
			bashTool.execute("probe-test-2", { command: "true" }, undefined, undefined, harness.ctx),
		).rejects.toThrow("automatic repair failed");

		expect(probeCount).toBe(4);
		expect(commandCount).toBe(0);
	});

	it("executes the command after a successful automatic repair", async () => {
		let now = 0;
		let probeCount = 0;
		let commandCount = 0;
		const harness = await createHarness({
			mode: "workspace-write",
			now: () => now,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					if (command.includes(".pi-sandbox-write-probe-")) {
						probeCount++;
						if (probeCount === 1) throw new Error("stale sandbox runtime");
						return command;
					}
					commandCount++;
					return command;
				},
			},
		});
		now = 5 * 60 * 1000;
		const bashTool = harness.tools.get("bash");
		if (!bashTool) throw new Error("bash tool was not registered");

		await bashTool.execute("probe-test", { command: "true" }, undefined, undefined, harness.ctx);

		expect(probeCount).toBe(2);
		expect(commandCount).toBe(1);
	});

	it("blocks user bash when policy requires confirmation without UI", async () => {
		let now = 0;
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "bash", action: "ask", reason: "Requires confirmation for bash" }],
			now: () => now,
		});
		const userBash = harness.handlers.get("user_bash")?.[0];
		if (!userBash) throw new Error("user_bash handler was not registered");
		const ctx = { ...harness.ctx, hasUI: false } as ExtensionContext;

		const result = (await userBash({ command: "npm test", excludeFromContext: true, cwd: harness.cwd }, ctx)) as
			| { result?: { output?: string; exitCode?: number } }
			| undefined;

		expect(result?.result?.exitCode).toBe(1);
		expect(result?.result?.output).toContain("Requires confirmation for bash but no UI is available");
	});

	it("runs user bash rules with sandbox=false without wrapping them", async () => {
		let now = 0;
		const notifications: string[] = [];
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			rules: [{ tool: "bash", match: "^printf\\s+user-bypass$", action: "allow", sandbox: false }],
			now: () => now,
			notifications,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		const userBash = harness.handlers.get("user_bash")?.[0];
		if (!userBash) throw new Error("user_bash handler was not registered");
		const result = (await userBash(
			{ command: "printf user-bypass", excludeFromContext: false, cwd: harness.cwd },
			harness.ctx,
		)) as { operations?: { exec: (...args: any[]) => Promise<unknown> } } | undefined;

		expect(result?.operations).toBeDefined();
		await result!.operations!.exec("printf user-bypass", harness.cwd, { onData: () => {} });

		expect(wrappedCommands).toEqual([]);
		expect(notifications).toContain(
			"Bash sandbox bypassed for command matching: sandbox=false rule /^printf\\s+user-bypass$/",
		);
	});

	it("keeps intentionally disabled user bash execution local", async () => {
		const harness = await createHarness({
			mode: "full-access",
		});
		await harness.commands.get("permissions")?.handler("sandbox disable", harness.ctx);
		const userBash = harness.handlers.get("user_bash")?.[0];
		if (!userBash) throw new Error("user_bash handler was not registered");

		const result = await userBash(
			{ command: "printf local-user-bash", excludeFromContext: false, cwd: harness.cwd },
			harness.ctx,
		);

		expect(result).toBeUndefined();
	});

	it("blocks local user bash fallback when sandbox state disappears before execution", async () => {
		let commandCount = 0;
		const harness = await createHarness({
			mode: "full-access",
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					commandCount++;
					return command;
				},
			},
		});
		const userBash = harness.handlers.get("user_bash")?.[0];
		if (!userBash) throw new Error("user_bash handler was not registered");
		const result = (await userBash(
			{ command: "true", excludeFromContext: false, cwd: harness.cwd },
			harness.ctx,
		)) as { operations?: { exec: (...args: any[]) => Promise<unknown> } } | undefined;
		if (!result?.operations) throw new Error("sandboxed user bash operations were not returned");

		for (const handler of harness.handlers.get("session_shutdown") ?? []) {
			await handler({}, harness.ctx);
		}

		const execution = result.operations.exec("true", harness.cwd, { onData: () => {} });
		await expect(execution).rejects.toThrow("blocked local fallback");

		expect(commandCount).toBe(0);
	});

	it("runs user bash through active sandbox operations", async () => {
		let now = 0;
		const wrappedCommands: string[] = [];
		const harness = await createHarness({
			mode: "full-access",
			now: () => now,
			sandboxManager: {
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command: string) => {
					wrappedCommands.push(command);
					return command;
				},
			},
		});
		const userBash = harness.handlers.get("user_bash")?.[0];
		if (!userBash) throw new Error("user_bash handler was not registered");
		const result = (await userBash(
			{ command: "printf user-bash", excludeFromContext: false, cwd: harness.cwd },
			harness.ctx,
		)) as { operations?: { exec: (...args: any[]) => Promise<unknown> } } | undefined;

		expect(result?.operations).toBeDefined();
		await result!.operations!.exec("printf user-bash", harness.cwd, { onData: () => {} });

		expect(wrappedCommands).toContain("printf user-bash");
	});

	it("registers agent-name, no-sandbox, and permission-mode but not a flag another extension owns", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		expect(harness.registeredFlags).toEqual(
			expect.arrayContaining(["agent-name", "no-sandbox", "permission-mode"]),
		);
		// Pi rejects two extensions registering the same flag; the tasks extension owns this one.
		expect(harness.registeredFlags).not.toContain("profile-name");
	});

	it("applies --permission-mode as a session override", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			flags: { "permission-mode": "auto" },
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("auto");
		expect(last).not.toContain("workspace-write");
	});

	it("lets --permission-mode win over a mode restored from the branch", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			flags: { "permission-mode": "full-access" },
			branchEntries: [{ type: "custom", customType: "permissions-state", data: { modeOverride: "plan" } }],
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("full-access");
	});

	it("rejects an unknown --permission-mode without changing the mode", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			flags: { "permission-mode": "yolo" },
			notifications,
		});
		expect(notifications.some((message) => message.includes("Unknown --permission-mode"))).toBe(true);
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("workspace-write");
	});

	it("honors a profile-name flag registered by another extension", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			flags: { "profile-name": "read-only" },
			config: { profiles: { "read-only": { inherit: true, mode: "plan" } } },
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("plan");
	});

	it("restores a session mode override persisted on the branch", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			branchEntries: [{ type: "custom", customType: "permissions-state", data: { modeOverride: "plan" } }],
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("plan");
	});

	it("ignores a malformed session state entry instead of throwing", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			branchEntries: [{ type: "custom", customType: "permissions-state", data: { modeOverride: "nonsense" } }],
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("workspace-write");
	});

	it("keeps the footer status to the effective mode while the session is healthy", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		const last = harness.statusUpdates[harness.statusUpdates.length - 1];
		expect(last).toContain("workspace-write");
		expect(last).not.toContain("sandbox");
		expect(last).not.toContain("tree-sitter");
	});

	it("persists session approvals so a reload can rebuild them", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "read", action: "ask" }],
			now: () => 1_000,
			approvalSelection: (choices) => choices.find((choice) => choice.startsWith("Allow file for this session")),
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "read", input: { path: "README.md" } }, harness.ctx);
		expect(result).toBeUndefined();

		const state = harness.appendedEntries.filter((entry) => entry.customType === "permissions-state").at(-1)
			?.data as { pathApprovals?: unknown[] } | undefined;
		expect(state?.pathApprovals).toHaveLength(1);
	});

	it("clears the footer status on session shutdown", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		expect(harness.statusUpdates.length).toBeGreaterThan(0);
		for (const handler of harness.handlers.get("session_shutdown") ?? []) {
			await handler({}, harness.ctx);
		}
		expect(harness.statusUpdates[harness.statusUpdates.length - 1]).toBeUndefined();
	});

	it("adds the sandbox hint as a prompt section instead of replacing the prompt", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		const beforeAgentStart = harness.handlers.get("before_agent_start")?.[0];
		if (!beforeAgentStart) throw new Error("before_agent_start handler was not registered");
		const event = {
			systemPrompt: "base prompt",
			systemPromptOptions: { sections: {} as Record<string, string> },
		};

		const result = await beforeAgentStart(event, harness.ctx);

		expect(result).toBeUndefined();
		expect(event.systemPrompt).toBe("base prompt");
		expect(event.systemPromptOptions.sections.sandbox).toContain("Sandbox hint for bash");
	});

	it("leaves the prompt untouched when no sandbox is active", async () => {
		const harness = await createHarness({
			mode: "full-access",
			sandbox: { enabled: false },
		});
		const beforeAgentStart = harness.handlers.get("before_agent_start")?.[0];
		if (!beforeAgentStart) throw new Error("before_agent_start handler was not registered");
		const event = {
			systemPrompt: "base prompt",
			systemPromptOptions: { sections: {} as Record<string, string> },
		};

		const result = await beforeAgentStart(event, harness.ctx);

		expect(result).toBeUndefined();
		expect(event.systemPromptOptions.sections.sandbox).toBeUndefined();
	});

	it("asks before an unclassified tool that declares no annotations", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			approvalSelection: "Allow once",
			registeredTools: [{ name: "some_extension_tool", parameters: { properties: {} } }],
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "some_extension_tool", input: {} }, harness.ctx);
		expect(result).toBeUndefined();
		expect(approvalTitles.some((title) => title.includes("Permission required"))).toBe(true);
	});

	it("does not ask before an unclassified tool that declares readOnlyHint", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			approvalSelection: "Block",
			registeredTools: [
				{ name: "mcp__docs__search", parameters: { properties: {} }, annotations: { readOnlyHint: true } },
			],
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "mcp__docs__search", input: { query: "x" } }, harness.ctx);
		expect(result).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);
	});

	it("asks before an unclassified tool that declares destructiveHint", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			approvalSelection: "Allow once",
			registeredTools: [
				{ name: "purger", parameters: { properties: {} }, annotations: { destructiveHint: true } },
			],
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "purger", input: {} }, harness.ctx);
		expect(result).toBeUndefined();
		expect(approvalTitles.some((title) => title.includes("Permission required"))).toBe(true);
	});

	it.each([
		{
			name: "webfetch",
			toolName: "webfetch",
			annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
			expectPrompt: false,
		},
		{
			name: "websearch",
			toolName: "websearch",
			annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
			expectPrompt: false,
		},
		{
			name: "skill",
			toolName: "skill",
			annotations: { readOnlyHint: true, openWorldHint: false },
			expectPrompt: false,
		},
		{
			name: "todo",
			toolName: "todo",
			annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false },
			expectPrompt: false,
		},
		{
			name: "task",
			toolName: "task",
			annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
			expectPrompt: true,
		},
		{
			name: "a tool that declares both readOnlyHint and destructiveHint",
			toolName: "read_only_but_destructive",
			annotations: { readOnlyHint: true, destructiveHint: true },
			expectPrompt: true,
		},
	])(
		"applies the declared annotations for $name to the unclassified-tool default",
		async ({ toolName, annotations, expectPrompt }) => {
			const approvalTitles: string[] = [];
			const harness = await createHarness({
				mode: "workspace-write",
				approvalTitles,
				approvalSelection: "Allow once",
				registeredTools: [{ name: toolName, parameters: { properties: {} }, annotations }],
			});
			const toolCall = firstToolCall(harness);
			const result = await toolCall({ toolName, input: {} }, harness.ctx);
			expect(result).toBeUndefined();
			if (expectPrompt) {
				expect(approvalTitles.some((title) => title.includes("Permission required"))).toBe(true);
			} else {
				expect(approvalTitles).toHaveLength(0);
			}
		},
	);

	it("lets config disable the annotation default", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			approvalSelection: "Block",
			registeredTools: [{ name: "some_extension_tool", parameters: { properties: {} } }],
			config: { annotations: { enabled: false } },
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "some_extension_tool", input: {} }, harness.ctx);
		expect(result).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);
	});

	it("reports unclassified path tools in /permissions verbose", async () => {
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			hasUI: false,
			notifications,
			registeredTools: [{ name: "custom_path_tool", parameters: { properties: { path: {} } } }],
		});
		const command = harness.commands.get("permissions");
		if (!command) throw new Error("/permissions command was not registered");
		await command.handler("verbose", harness.ctx);
		expect(notifications.some((message) => message.includes("unclassifiedPathTools=custom_path_tool"))).toBe(true);
	});

	it("publishes policy changes on the shared event bus", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		const events = harness.emittedEvents.filter((entry) => entry.channel === "permissions:policy-changed");
		expect(events.length).toBeGreaterThan(0);
		expect(events[events.length - 1]?.data).toMatchObject({
			reason: "reload",
			mode: "workspace-write",
			projectConfig: "always",
		});
	});

	it("asks before an unclassified MCP tool that declares no annotations", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalTitles,
			approvalSelection: "Allow once",
			registeredTools: [{ name: "mcp__github__create_issue", parameters: { properties: {} } }],
		});
		const toolCall = firstToolCall(harness);
		await toolCall({ toolName: "mcp__github__create_issue", input: { title: "x" } }, harness.ctx);
		expect(approvalTitles.some((title) => title.includes("Permission required"))).toBe(true);
	});

	it("lets one session approval cover every tool on an MCP server", async () => {
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalOptions,
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Allow MCP server for this session (mcp__playwright)") ??
				"Allow once",
			registeredTools: [
				{ name: "mcp__playwright__browser_resize", parameters: { properties: {} } },
				{ name: "mcp__playwright__browser_navigate", parameters: { properties: {} } },
				{ name: "mcp__github__create_issue", parameters: { properties: {} } },
			],
		});

		expect(await callTool(harness, "mcp__playwright__browser_resize", { width: 1280 })).toBeUndefined();
		expect(
			await callTool(harness, "mcp__playwright__browser_navigate", { url: "http://127.0.0.1:8080" }),
		).toBeUndefined();
		expect(approvalOptions).toHaveLength(1);
		expect(approvalOptions[0]).toContain("Allow MCP server for this session (mcp__playwright)");

		expect(await callTool(harness, "mcp__github__create_issue", { title: "x" })).toBeUndefined();
		expect(approvalOptions).toHaveLength(2);
		expect(approvalOptions[1]).toContain("Allow MCP server for this session (mcp__github)");
	});

	it("lets one permanent approval cover every tool on an MCP server", async () => {
		const approvalOptions: string[][] = [];
		const notifications: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvalOptions,
			notifications,
			writeApprovalFile: () => {},
			approvalSelection: (choices) =>
				choices.find((choice) => choice === "Allow MCP server permanently (mcp__playwright)") ?? "Block",
			registeredTools: [
				{ name: "mcp__playwright__browser_resize", parameters: { properties: {} } },
				{ name: "mcp__playwright__browser_navigate", parameters: { properties: {} } },
				{ name: "mcp__github__create_issue", parameters: { properties: {} } },
			],
		});

		expect(await callTool(harness, "mcp__playwright__browser_resize", { width: 1280 })).toBeUndefined();
		expect(notifications).toContain("✓ MCP server mcp__playwright allowed permanently");
		expect(
			await callTool(harness, "mcp__playwright__browser_navigate", { url: "http://127.0.0.1:8080" }),
		).toBeUndefined();
		expect(approvalOptions).toHaveLength(1);

		expectBlocked(await callTool(harness, "mcp__github__create_issue", { title: "x" }), "Blocked by user");
		expect(approvalOptions).toHaveLength(2);
	});

	it("uses a saved MCP server approval for every tool on that server", async () => {
		const approvalOptions: string[][] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			approvals: [{ tool: "mcp__playwright", scopeType: "tool", scopeValue: "mcp__playwright" }],
			approvalOptions,
			approvalSelection: "Block",
			registeredTools: [
				{ name: "mcp__playwright__browser_resize", parameters: { properties: {} } },
				{ name: "mcp__playwright__browser_navigate", parameters: { properties: {} } },
				{ name: "mcp__github__create_issue", parameters: { properties: {} } },
			],
		});

		expect(await callTool(harness, "mcp__playwright__browser_resize", { width: 1280 })).toBeUndefined();
		expect(
			await callTool(harness, "mcp__playwright__browser_navigate", { url: "http://127.0.0.1:8080" }),
		).toBeUndefined();
		expect(approvalOptions).toHaveLength(0);

		expectBlocked(await callTool(harness, "mcp__github__create_issue", { title: "x" }), "Blocked by user");
		expect(approvalOptions).toHaveLength(1);
	});

	it("lets an explicit mcp rule skip the annotation default", async () => {
		const approvalTitles: string[] = [];
		const harness = await createHarness({
			mode: "workspace-write",
			rules: [{ tool: "mcp", action: "allow" }],
			approvalTitles,
			approvalSelection: "Block",
			registeredTools: [{ name: "mcp__github__create_issue", parameters: { properties: {} } }],
		});
		const toolCall = firstToolCall(harness);
		const result = await toolCall({ toolName: "mcp__github__create_issue", input: { title: "x" } }, harness.ctx);
		expect(result).toBeUndefined();
		expect(approvalTitles).toHaveLength(0);
	});

	it("registers its policy skill through resources_discover", async () => {
		const harness = await createHarness({
			mode: "workspace-write",
		});
		const handler = harness.handlers.get("resources_discover")?.[0];
		if (!handler) throw new Error("resources_discover handler was not registered");
		const result = (await handler({}, harness.ctx)) as { skillPaths?: string[] } | undefined;
		expect(result?.skillPaths?.[0]?.endsWith("SKILL.md")).toBe(true);
	});
});

describe("sandbox tmpDir mode", () => {
	it("defaults to shared", () => {
		expect(getSandboxTmpDirMode(undefined)).toBe("shared");
		expect(getSandboxTmpDirMode({})).toBe("shared");
	});

	it("respects explicit mode overrides", () => {
		expect(getSandboxTmpDirMode({ tmpDirMode: "session" })).toBe("session");
		expect(getSandboxTmpDirMode({ tmpDirMode: "shared" })).toBe("shared");
	});
});

describe("sandbox prompt hint", () => {
	it("summarizes sandbox filesystem and blocked network constraints", () => {
		const hint = formatSandboxPromptHint(
			{
				network: { allowedDomains: [], deniedDomains: [] },
				filesystem: {
					allowWrite: ["/repo", "/tmp/pi"],
					denyRead: ["/repo/**/.env", "/repo/**/.ssh/**"],
					denyWrite: ["/repo/**/.git/config"],
				},
			},
			{
				reason: "mode=plan, tmpDir=/tmp/pi",
				tmpDir: "/tmp/pi",
				cwd: "/repo",
			},
		);

		expect(hint).toContain("Sandbox hint for bash: OS sandbox is active");
		expect(hint).toContain("Filesystem writes are limited to: ., /tmp/pi");
		expect(hint).toContain("Protected paths blocked: read ./**/.env, ./**/.ssh/**; write ./**/.git/config");
		expect(hint).toContain("Network: blocked");
		expect(hint).toContain("Write temporary and cache files under $TMPDIR, not /tmp.");
	});

	it("hides compatibility tmp roots from the write list", () => {
		const hint = formatSandboxPromptHint(
			{
				filesystem: {
					allowWrite: ["/repo", "/tmp", "/private/tmp", "/tmp/pi"],
				},
			},
			{ cwd: "/repo", tmpDir: "/tmp/pi" },
		);

		expect(hint).toContain("Filesystem writes are limited to: ., /tmp/pi");
		expect(hint).not.toContain("/private/tmp");
		expect(hint).toContain("Write temporary and cache files under $TMPDIR, not /tmp.");
	});

	it("keeps unrestricted network hints compact", () => {
		const hint = formatSandboxPromptHint(
			{
				network: { allowLocalBinding: true },
				filesystem: {
					allowWrite: ["/repo", "/repo/.git", "/tmp/pi", "/var/tmp/pi", "/tmp/extra"],
				},
			},
			{ cwd: "/repo" },
		);

		expect(hint).toContain("Network: unrestricted; localhost binding allowed");
		expect(hint).toContain("Filesystem writes are limited to: ., ./.git, /tmp/pi, /var/tmp/pi, … +1 more");
		expect(hint).not.toContain("Protected paths blocked");
	});
});

describe("sandbox network config", () => {
	const policy = {
		mode: "workspace-write" as const,
		rules: [],
		externalPath: "ask" as const,
		protectedResources: DEFAULT_PROTECTED_RESOURCES,
	};

	it("uses unrestricted network shape by default when enabled", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, network: true });
		expect(compiled.config.network?.allowedDomains).toBeUndefined();
		expect(compiled.config.network?.deniedDomains).toBeUndefined();
	});

	it("applies explicit allow/deny domain lists when provided", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			network: true,
			allowedDomains: ["api.github.com", "*.npmjs.org", "api.github.com"],
			deniedDomains: ["malicious.example.com", "malicious.example.com"],
		});
		expect(compiled.config.network?.allowedDomains).toEqual(["api.github.com", "*.npmjs.org"]);
		expect(compiled.config.network?.deniedDomains).toEqual(["malicious.example.com"]);
	});

	it("allows macOS DNS config lookup when network is enabled", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, network: true });
		if (process.platform === "darwin") {
			expect(compiled.config.network?.allowMachLookup).toContain("com.apple.SystemConfiguration.configd");
		} else {
			expect(compiled.config.network?.allowMachLookup).toBeUndefined();
		}
	});

	it("forwards configured macOS Mach lookup allowances", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			network: true,
			allowMachLookup: ["com.example.service", "com.example.service"],
		});
		expect(compiled.config.network?.allowMachLookup).toContain("com.example.service");
		expect(
			compiled.config.network?.allowMachLookup?.filter((value) => value === "com.example.service"),
		).toHaveLength(1);
	});

	it("forwards weaker macOS network isolation for Go TLS verification when configured", () => {
		const disabled = compileSandboxConfig(policy, "/repo", { enabled: true, network: true });
		expect(disabled.config.enableWeakerNetworkIsolation).toBeUndefined();

		const enabled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			network: true,
			enableWeakerNetworkIsolation: true,
		});
		expect(enabled.config.enableWeakerNetworkIsolation).toBe(true);
	});

	it("forwards allowLocalBinding when configured", () => {
		const disabled = compileSandboxConfig(policy, "/repo", { enabled: true, network: true });
		expect(disabled.config.network?.allowLocalBinding).toBeUndefined();

		const enabled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			network: true,
			allowLocalBinding: true,
		});
		expect(enabled.config.network?.allowLocalBinding).toBe(true);
	});

	it("allows localhost binding even when outbound network is disabled when explicitly configured", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			network: false,
			allowLocalBinding: true,
		});
		expect(compiled.config.network?.allowedDomains).toEqual([]);
		expect(compiled.config.network?.deniedDomains).toEqual([]);
		expect(compiled.config.network?.allowLocalBinding).toBe(true);
	});

	it("blocks all network when disabled", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, network: false });
		expect(compiled.config.network?.allowedDomains).toEqual([]);
		expect(compiled.config.network?.deniedDomains).toEqual([]);
	});

	it("includes configured tmpDir in allowWrite", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/custom-pi");
	});

	it("treats plan mode tmpdir writes as healthy without expecting cwd writes", () => {
		const compiled = compileSandboxConfig({ ...policy, mode: "plan" }, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
		});
		expect(isSandboxWriteAllowedForPath(compiled.config, "/tmp/custom-pi")).toBe(true);
		expect(isSandboxWriteAllowedForPath(compiled.config, "/repo")).toBe(false);
	});

	it("adds configured addAllowWrite paths to the default write allowances", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
			addAllowWrite: ["/tmp/custom-output"],
		});

		expect(isSandboxWriteAllowedForPath(compiled.config, "/tmp/custom-pi")).toBe(true);
		expect(isSandboxWriteAllowedForPath(compiled.config, "/tmp/custom-output")).toBe(true);
		expect(isSandboxWriteAllowedForPath(compiled.config, "/repo")).toBe(true);
	});

	it("keeps protected-resource globs from masking workspace write expectations", () => {
		expect(
			isSandboxWriteAllowedForPath(
				{
					filesystem: {
						allowWrite: ["/repo"],
						denyRead: [],
						denyWrite: ["/repo/**/.env", "/repo/**/.git/hooks/**"],
					},
				},
				"/repo",
			),
		).toBe(true);
	});

	it("recognizes broad deny globs that block direct workspace writes", () => {
		expect(
			isSandboxWriteAllowedForPath(
				{
					filesystem: {
						allowWrite: ["/repo"],
						denyRead: [],
						denyWrite: ["/repo/**"],
					},
				},
				"/repo",
			),
		).toBe(false);
	});

	it("expects workspace writes for the default protected-resource sandbox policy", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		expect(isSandboxWriteAllowedForPath(compiled.config, "/repo")).toBe(true);
	});

	it("allows Docker Buildx activity writes by default", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		expect(compiled.config.filesystem?.allowWrite).toContain(
			path.join(os.homedir(), ".docker", "buildx", "activity"),
		);
	});

	it("uses sandbox DOCKER_CONFIG for Docker Buildx write allowances", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
			env: { DOCKER_CONFIG: "/tmp/custom-docker-config" },
		});
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/custom-docker-config/buildx/activity");
	});

	it("allows common Docker Unix sockets by default", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		expect(compiled.config.network?.allowUnixSockets).toContain(
			path.join(os.homedir(), ".docker", "run", "docker.sock"),
		);
		expect(compiled.config.network?.allowUnixSockets).toContain("/var/run/docker.sock");
		expect(compiled.config.network?.allowUnixSockets).toContain("/private/var/run/docker.sock");
	});

	it("allows Docker Unix socket from DOCKER_HOST", () => {
		const originalDockerHost = process.env.DOCKER_HOST;
		process.env.DOCKER_HOST = "unix:///tmp/custom-docker.sock";
		try {
			const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
			expect(compiled.config.network?.allowUnixSockets).toContain("/tmp/custom-docker.sock");
		} finally {
			if (originalDockerHost === undefined) delete process.env.DOCKER_HOST;
			else process.env.DOCKER_HOST = originalDockerHost;
		}
	});

	it("keeps the user Go module cache read-only by default", () => {
		const originalGoModCache = process.env.GOMODCACHE;
		process.env.GOMODCACHE = "/tmp/custom-go-mod-cache";
		try {
			const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
			expect(
				isSandboxWriteAllowedForPath(compiled.config, "/tmp/custom-go-mod-cache/cache/download/module.zip"),
			).toBe(false);
		} finally {
			if (originalGoModCache === undefined) delete process.env.GOMODCACHE;
			else process.env.GOMODCACHE = originalGoModCache;
		}
	});

	it("allows configured Go cache and temp paths", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
			env: {
				GOCACHE: "/tmp/config-go-cache",
				GOTMPDIR: "/tmp/config-go-tmp",
				GOPATH: "/tmp/config-go-path",
			},
		});

		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-cache");
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-tmp");
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-path");
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-path/pkg/mod");
	});

	it("allows configured GOMODCACHE independently of GOPATH", () => {
		const compiled = compileSandboxConfig(policy, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
			env: {
				GOPATH: "/tmp/config-go-path",
				GOMODCACHE: "/tmp/config-go-mod-cache",
			},
		});

		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-path");
		expect(compiled.config.filesystem?.allowWrite).toContain("/tmp/config-go-mod-cache");
		expect(compiled.config.filesystem?.allowWrite).not.toContain("/tmp/config-go-path/pkg/mod");
	});

	it("allows macOS Library caches by default", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		if (process.platform === "darwin") {
			expect(compiled.config.filesystem?.allowWrite).toContain(path.join(os.homedir(), "Library", "Caches"));
		} else {
			expect(compiled.config.filesystem?.allowWrite).not.toContain(path.join(os.homedir(), "Library", "Caches"));
		}
	});

	it("enables pseudo-terminal support by default and allows opting out", () => {
		const defaultConfig = compileSandboxConfig(policy, "/repo", { enabled: true });
		expect(defaultConfig.config.allowPty).toBe(true);

		const optOutConfig = compileSandboxConfig(policy, "/repo", { enabled: true, allowPty: false });
		expect(optOutConfig.config.allowPty).toBe(false);
	});

	it("uses a sandbox-local Go build cache", async () => {
		try {
			await execFile("go", ["version"]);
		} catch {
			return;
		}

		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-go-cache-"));
		const repo = path.join(tmp, "repo");

		try {
			await fs.mkdir(repo, { recursive: true });
			await fs.writeFile(path.join(repo, "go.mod"), "module example.com/pi-go-cache-test\n\ngo 1.18\n");
			await fs.writeFile(
				path.join(repo, "main_test.go"),
				`package gocachetest

import "testing"

const cacheBust = "${path.basename(tmp)}"

func TestGoCache(t *testing.T) {}
`,
			);
			const compiled = compileSandboxConfig(policy, repo, { enabled: true, network: true, tmpDir: tmp });
			expect(compiled.config.filesystem?.allowWrite).toContain(tmp);

			const chunks: string[] = [];
			const result = await runSandboxedCommand(
				{
					initialize: async () => {},
					reset: async () => {},
					wrapWithSandbox: async (command) => command,
				},
				{
					command: "go test ./...",
					cwd: repo,
					timeout: 30,
					onData: (chunk) => chunks.push(chunk.toString("utf8")),
				},
			);

			if (result.exitCode !== 0) throw new Error(chunks.join(""));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	}, 15_000);

	it("allows certificate fixtures in the sandbox Go cache without unprotecting workspace keys", () => {
		const protectedPolicy = {
			...policy,
			protectedResources: {
				...DEFAULT_PROTECTED_RESOURCES,
				readAction: "block" as const,
				writeAction: "block" as const,
				denyRead: ["\\.(pem|key|p12|pfx|crt|ca-bundle)$"],
				denyWrite: ["\\.(pem|key|p12|pfx|crt|ca-bundle)$"],
			},
		};
		const compiled = compileSandboxConfig(protectedPolicy, "/repo", {
			enabled: true,
			tmpDir: "/tmp/custom-pi",
		});

		const denyWrite = compiled.config.filesystem?.denyWrite ?? [];
		expect(denyWrite).toContain("/repo/**/*.crt");
		expect(denyWrite).not.toContain("/tmp/custom-pi/**/*.crt");
		expect(isSandboxWriteAllowedForPath(compiled.config, "/tmp/custom-pi/go/pkg/mod/example/testdata")).toBe(true);
	});

	it("uses sandbox path globs rather than permission regexes for protected resources", () => {
		const protectedPolicy = {
			...policy,
			protectedResources: {
				...DEFAULT_PROTECTED_RESOURCES,
				readAction: "block" as const,
				writeAction: "block" as const,
				denyRead: ["\\.env(\\..+)?$", "(^|[/])(\\.aws[/]|\\.ssh[/]|\\.gnupg[/])"],
				denyWrite: [GIT_HOOKS_PROTECTED_RESOURCE_MATCH, GIT_CONFIG_PROTECTED_RESOURCE_MATCH],
			},
		};
		const compiled = compileSandboxConfig(protectedPolicy, "/repo", { enabled: true });
		const denyRead = compiled.config.filesystem?.denyRead ?? [];
		const denyWrite = compiled.config.filesystem?.denyWrite ?? [];

		expect(denyRead).toContain("/repo/**/.env");
		expect(denyRead).toContain("/repo/**/.ssh/**");
		expect(denyRead).not.toContain("\\.env(\\..+)?$");
		expect(denyWrite).toContain("/repo/**/.git/config");
		expect(denyWrite).not.toContain(GIT_CONFIG_PROTECTED_RESOURCE_MATCH);
	});

	it("re-allows protected read exceptions inside the sandbox", () => {
		const protectedPolicy = {
			...policy,
			protectedResources: {
				...DEFAULT_PROTECTED_RESOURCES,
				denyRead: ["\\.env(\\..+)?$"],
				workspaceRead: ["**/.env", "**/.env.example"],
				readAction: "block" as const,
			},
		};
		const compiled = compileSandboxConfig(protectedPolicy, "/repo", {
			enabled: true,
			allowRead: ["secrets/readme.txt"],
		});
		const allowRead = compiled.config.filesystem?.allowRead ?? [];

		expect(allowRead).toContain("/repo/**/.env");
		expect(allowRead).toContain("/repo/**/.env.example");
		expect(allowRead).toContain("/repo/secrets/readme.txt");
		expect(compiled.config.filesystem?.denyRead).toContain("/repo/**/.env");
	});

	it("keeps protected paths out of the sandbox deny while they resolve to ask", () => {
		const compiled = compileSandboxConfig(configModule.activePolicy({}, "default"), "/repo", { enabled: true });
		const denyRead = compiled.config.filesystem?.denyRead ?? [];
		const denyWrite = compiled.config.filesystem?.denyWrite ?? [];

		// The sandbox cannot prompt, so ask-resolved paths are enforced by Pi's rules only.
		expect(denyRead).not.toContain("/repo/**/.env");
		expect(denyRead).not.toContain("/repo/**/.ssh/**");
		expect(denyWrite).not.toContain("/repo/**/.env");
		expect(denyWrite).not.toContain("/repo/**/.git/config");
	});

	it("keeps protected paths out of the sandbox deny in auto mode too", () => {
		const compiled = compileSandboxConfig(
			configModule.activePolicy({ default: { mode: "auto" } }, "default"),
			"/repo",
			{
				enabled: true,
			},
		);

		expect(compiled.config.filesystem?.denyWrite ?? []).not.toContain("/repo/**/.env");
		expect(compiled.config.filesystem?.denyWrite ?? []).not.toContain("/repo/**/.git/config");
	});

	it("restores sandbox denials for every protected path when reads and writes block", () => {
		const policy = configModule.activePolicy(
			{ protectedResources: { readAction: "block", writeAction: "block" } },
			"default",
		);
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true });
		const denyRead = compiled.config.filesystem?.denyRead ?? [];
		const denyWrite = compiled.config.filesystem?.denyWrite ?? [];

		expect(denyRead).toContain("/repo/**/.env");
		expect(denyWrite).toContain("/repo/**/.env");
		expect(denyWrite).toContain("/repo/**/.git/config");
		expect(denyWrite).toContain("/repo/**/.git/hooks/**");
		// Templates stay readable even when secret reads are hard-blocked.
		expect(compiled.config.filesystem?.allowRead).toContain("/repo/**/.env.example");
	});

	it("warns when protected resource regexes cannot be mapped to sandbox paths", () => {
		const protectedPolicy = {
			...policy,
			protectedResources: {
				...DEFAULT_PROTECTED_RESOURCES,
				writeAction: "block" as const,
				denyWrite: ["(^|[/])custom-secret(/|$)"],
			},
		};

		const compiled = compileSandboxConfig(protectedPolicy, "/repo", { enabled: true });

		expect(compiled.warnings).toContain(
			"Protected write pattern has no sandbox path mapping and is only enforced by Pi tools: (^|[/])custom-secret(/|$)",
		);
	});

	it("resolves configured sandbox paths relative to the command cwd", () => {
		const compiled = compileSandboxConfig(policy, "/repo/packages/app", {
			enabled: true,
			addAllowWrite: ["dist"],
			denyRead: ["secrets"],
			denyWrite: ["generated/locked"],
		});

		expect(compiled.config.filesystem?.allowWrite).toContain("/repo/packages/app/dist");
		expect(compiled.config.filesystem?.denyRead).toContain("/repo/packages/app/secrets");
		expect(compiled.config.filesystem?.denyWrite).toContain("/repo/packages/app/generated/locked");
	});

	it("allows git metadata writes when cwd is below the repo root", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-git-sandbox-"));
		const repo = path.join(tmp, "repo");
		const subdir = path.join(repo, "packages", "app");
		await fs.mkdir(subdir, { recursive: true });
		await execTestGit(["init", "-q"], repo);

		try {
			const repoRealPath = await fs.realpath(repo);
			const subdirRealPath = await fs.realpath(subdir);
			const writePaths = getWorkspaceWritePaths(subdir);
			expect(writePaths).toContain(subdirRealPath);
			expect(writePaths).toContain(path.join(repoRealPath, ".git"));

			const compiled = compileSandboxConfig(policy, subdir, { enabled: true });
			expect(compiled.config.filesystem?.allowWrite).toContain(path.join(repoRealPath, ".git"));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("denies resolved git hooks and config writes when cwd is below the repo root", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-git-deny-subdir-"));
		const repo = path.join(tmp, "repo");
		const subdir = path.join(repo, "packages", "app");
		await fs.mkdir(subdir, { recursive: true });
		await execTestGit(["init", "-q"], repo);

		try {
			const repoRealPath = await fs.realpath(repo);
			const protectedPolicy = {
				...policy,
				protectedResources: {
					...DEFAULT_PROTECTED_RESOURCES,
					denyWrite: [GIT_HOOKS_PROTECTED_RESOURCE_MATCH, GIT_CONFIG_PROTECTED_RESOURCE_MATCH],
					readAction: "block" as const,
					writeAction: "block" as const,
				},
			};
			const compiled = compileSandboxConfig(protectedPolicy, subdir, { enabled: true });
			const denyWrite = compiled.config.filesystem?.denyWrite ?? [];

			expect(denyWrite).toContain(path.join(repoRealPath, ".git", "hooks"));
			expect(denyWrite).toContain(path.join(repoRealPath, ".git", "hooks", "**"));
			expect(denyWrite).toContain(path.join(repoRealPath, ".git", "config"));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("denies resolved git hooks and config writes from worktrees", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "perm-git-deny-worktree-"));
		const repo = path.join(tmp, "repo");
		const worktree = path.join(tmp, "worktree");
		await fs.mkdir(repo, { recursive: true });
		await execTestGit(["init", "-q"], repo);
		await fs.writeFile(path.join(repo, "README.md"), "# test\n");
		await execTestGit(["add", "README.md"], repo);
		await execTestGit(
			["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "initial"],
			repo,
		);
		await execTestGit(["worktree", "add", "-q", worktree], repo);

		try {
			const repoRealPath = await fs.realpath(repo);
			const worktreeGitDir = (await execTestGit(["rev-parse", "--git-dir"], worktree)).stdout.trim();
			const worktreeGitPath = path.isAbsolute(worktreeGitDir)
				? worktreeGitDir
				: path.resolve(worktree, worktreeGitDir);
			const protectedPolicy = {
				...policy,
				protectedResources: {
					...DEFAULT_PROTECTED_RESOURCES,
					denyWrite: [GIT_HOOKS_PROTECTED_RESOURCE_MATCH, GIT_CONFIG_PROTECTED_RESOURCE_MATCH],
					readAction: "block" as const,
					writeAction: "block" as const,
				},
			};
			const compiled = compileSandboxConfig(protectedPolicy, worktree, { enabled: true });
			const denyWrite = compiled.config.filesystem?.denyWrite ?? [];

			expect(denyWrite).toContain(path.join(repoRealPath, ".git", "hooks"));
			expect(denyWrite).toContain(path.join(repoRealPath, ".git", "config"));
			expect(denyWrite).toContain(path.join(worktreeGitPath, "hooks"));
			expect(denyWrite).toContain(path.join(worktreeGitPath, "config"));
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("does not blanket-allow package manager home directories", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		const allowWrite = compiled.config.filesystem?.allowWrite ?? [];
		const home = os.homedir();
		expect(allowWrite).not.toContain(path.join(home, ".bun"));
		expect(allowWrite).not.toContain(path.join(home, ".npm"));
		expect(allowWrite).not.toContain(path.join(home, ".yarn"));
		expect(allowWrite).not.toContain(path.join(home, ".cargo"));
	});

	it("allows regenerable user cache and state roots but not config or PATH entries", () => {
		const compiled = compileSandboxConfig(policy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		const allowWrite = compiled.config.filesystem?.allowWrite ?? [];
		const home = os.homedir();
		const expected = [
			process.env.XDG_CACHE_HOME?.trim() || path.join(home, ".cache"),
			process.env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"),
			process.env.XDG_STATE_HOME?.trim() || path.join(home, ".local", "state"),
		];
		for (const target of expected) expect(allowWrite).toContain(target);

		expect(allowWrite).not.toContain(path.join(home, ".config"));
		expect(allowWrite).not.toContain(path.join(home, ".local", "bin"));
	});

	it("keeps user cache and state roots read-only in plan mode", () => {
		const planPolicy = { ...policy, mode: "plan" as const };
		const compiled = compileSandboxConfig(planPolicy, "/repo", { enabled: true, tmpDir: "/tmp/custom-pi" });
		const allowWrite = compiled.config.filesystem?.allowWrite ?? [];
		const home = os.homedir();
		expect(allowWrite).not.toContain(process.env.XDG_CACHE_HOME?.trim() || path.join(home, ".cache"));
		expect(allowWrite).not.toContain(process.env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"));
	});

	it("defaults sandboxed Git SSH to disabling SSH control sockets", async () => {
		const originalGitSshCommand = process.env.GIT_SSH_COMMAND;
		delete process.env.GIT_SSH_COMMAND;
		const chunks: string[] = [];
		try {
			await runSandboxedCommand(
				{
					initialize: async () => {},
					reset: async () => {},
					wrapWithSandbox: async (command) => command,
				},
				{
					command: "printf '%s' \"$GIT_SSH_COMMAND\"",
					cwd: process.cwd(),
					onData: (chunk) => chunks.push(chunk.toString("utf8")),
				},
			);
			expect(chunks.join("")).toBe("ssh -o ControlMaster=no");
		} finally {
			if (originalGitSshCommand === undefined) delete process.env.GIT_SSH_COMMAND;
			else process.env.GIT_SSH_COMMAND = originalGitSshCommand;
		}
	});

	it("lets sandbox env override the default Git SSH command", async () => {
		const chunks: string[] = [];
		await runSandboxedCommand(
			{
				initialize: async () => {},
				reset: async () => {},
				wrapWithSandbox: async (command) => command,
			},
			{
				command: "printf '%s' \"$GIT_SSH_COMMAND\"",
				cwd: process.cwd(),
				env: { GIT_SSH_COMMAND: "ssh -o ControlMaster=auto" },
				onData: (chunk) => chunks.push(chunk.toString("utf8")),
			},
		);
		expect(chunks.join("")).toBe("ssh -o ControlMaster=auto");
	});
});

// ─── Tree-sitter shell parsing ────────────────────────────────────────────────

describe("tree-sitter shell parsing", () => {
	it("is available", async () => {
		expect(await isTreeSitterAvailable()).toBe(true);
	});

	it("parses simple commands", async () => {
		const parsed = await parseBashCommand("git status");
		expect(parsed.isComplex).toBe(false);
		expect(parsed.commands).toHaveLength(1);
		expect(commandAt(parsed, 0).name).toBe("git");
		expect(commandAt(parsed, 0).tokens).toEqual(["git", "status"]);
		expect(commandAt(parsed, 0).alwaysPattern).toBe("git status *");
	});

	it("separates redirections from commands", async () => {
		const parsed = await parseBashCommand("bun test 2>&1");
		expect(parsed.commands).toHaveLength(1);
		expect(commandAt(parsed, 0).name).toBe("bun");
		expect(commandAt(parsed, 0).tokens).toEqual(["bun", "test"]);
		expect(commandAt(parsed, 0).command).toBe("bun test");
		// source includes the redirect context
		expect(commandAt(parsed, 0).source).toBe("bun test 2>&1");
	});

	it("splits compound commands with redirects", async () => {
		const parsed = await parseBashCommand("cd /some/path && bun test 2>&1");
		expect(parsed.isComplex).toBe(false);
		expect(parsed.commands).toHaveLength(2);
		expect(commandAt(parsed, 0).name).toBe("cd");
		expect(commandAt(parsed, 0).tokens).toEqual(["cd", "/some/path"]);
		expect(commandAt(parsed, 1).name).toBe("bun");
		expect(commandAt(parsed, 1).tokens).toEqual(["bun", "test"]);
		expect(commandAt(parsed, 1).alwaysPattern).toBe("bun test *");
	});

	it("detects complex constructs", async () => {
		const forLoop = await parseBashCommand("for f in *.txt; do echo $f; done");
		expect(forLoop.isComplex).toBe(true);

		const subshell = await parseBashCommand("(whoami)");
		expect(subshell.isComplex).toBe(true);

		const simple = await parseBashCommand("ls -la");
		expect(simple.isComplex).toBe(false);
	});

	it("handles pipelines", async () => {
		const parsed = await parseBashCommand("echo hello | grep hello");
		expect(parsed.commands).toHaveLength(2);
		expect(commandAt(parsed, 0).name).toBe("echo");
		expect(commandAt(parsed, 1).name).toBe("grep");
	});

	it("handles command substitutions as nested commands", async () => {
		const parsed = await parseBashCommand('echo "$(cat file.txt)"');
		expect(parsed.isComplex).toBe(false);
		expect(parsed.commands.map((cmd) => cmd.name)).toEqual(["echo", "cat"]);
		expect(commandAt(parsed, 1).source).toBe("cat file.txt");
	});

	it("handles multi-command chains", async () => {
		const parsed = await parseBashCommand('cd /path && git add . && git commit -m "msg"');
		expect(parsed.commands).toHaveLength(3);
		expect(commandAt(parsed, 0).alwaysPattern).toBe("cd *");
		expect(commandAt(parsed, 1).alwaysPattern).toBe("git add *");
		expect(commandAt(parsed, 2).alwaysPattern).toBe("git commit *");
	});

	it("skips variable assignments in token extraction", async () => {
		const parsed = await parseBashCommand("FOO=bar bun test");
		expect(parsed.commands).toHaveLength(1);
		expect(commandAt(parsed, 0).name).toBe("bun");
		expect(commandAt(parsed, 0).tokens).toEqual(["bun", "test"]);
	});

	it("handles output redirection", async () => {
		const parsed = await parseBashCommand("cat file.txt > output.txt");
		expect(parsed.commands).toHaveLength(1);
		expect(commandAt(parsed, 0).name).toBe("cat");
		expect(commandAt(parsed, 0).tokens).toEqual(["cat", "file.txt"]);
		// source includes redirect for display
		expect(commandAt(parsed, 0).source).toBe("cat file.txt > output.txt");
	});

	it("records redirections attached to each command", async () => {
		const parsed = await parseBashCommand("bun test 2>&1");
		expect(commandAt(parsed, 0).redirectionTexts).toEqual(["2>&1"]);

		const redirected = await parseBashCommand("cat file.txt > output.txt");
		expect(commandAt(redirected, 0).redirectionTexts).toEqual(["> output.txt"]);

		const devNull = await parseBashCommand("sleep 1 >/dev/null 2>&1");
		expect(commandAt(devNull, 0).redirectionTexts).toEqual([">/dev/null", "2>&1"]);

		const plain = await parseBashCommand("echo hi");
		expect(commandAt(plain, 0).redirectionTexts).toEqual([]);

		// leading-redirect form is a direct child of the command node
		const leading = await parseBashCommand("> /dev/null sleep 1");
		expect(commandAt(leading, 0).redirectionTexts).toEqual(["> /dev/null"]);
	});
});

describe("arity prefix", () => {
	it("uses arity table for known commands", () => {
		expect(arityPrefix(["git", "status"])).toEqual(["git", "status"]);
		expect(arityPrefix(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"]);
		expect(arityPrefix(["bun", "test"])).toEqual(["bun", "test"]);
		expect(arityPrefix(["docker", "compose", "up", "-d"])).toEqual(["docker", "compose", "up"]);
	});

	it("falls back to first token for unknown commands", () => {
		expect(arityPrefix(["mycommand", "arg1"])).toEqual(["mycommand"]);
		expect(arityPrefix(["unknown"])).toEqual(["unknown"]);
	});

	it("returns empty for empty input", () => {
		expect(arityPrefix([])).toEqual([]);
	});
});

describe("tree-sitter policy integration", () => {
	const allowRules: Rule[] = [
		{ tool: "bash", match: "^cd\\b", action: "allow" },
		{ tool: "bash", match: "^bun\\b", action: "allow" },
		{ tool: "bash", match: "^git\\b", action: "allow" },
		{ tool: "bash", match: "^echo\\b", action: "allow" },
	];

	it("allows all parsed commands when rules match", async () => {
		const parsed = await parseBashCommand("cd /path && bun test 2>&1");
		expect(isAllParsedCommandsAllowed(parsed, allowRules)).toBe(true);
		expect(canAutoApproveParsedBash(parsed, allowRules)).toBe(true);
	});

	it("finds first unapproved parsed command", async () => {
		const parsed = await parseBashCommand("cd /path && rm -rf foo");
		const unapproved = getFirstUnapprovedParsedCommand(parsed, allowRules);
		expect(unapproved).toBeDefined();
		expect(unapproved!.name).toBe("rm");
	});

	it("never lets an approval cover a blocked segment", async () => {
		const parsed = await parseBashCommand("cd /path && rm -rf foo");
		const blockRules: Rule[] = [{ tool: "bash", match: "^rm\\b", action: "block", reason: "no deletes" }];
		const approveEverything = () => true;

		expect(getFirstBlockedParsedCommand(parsed, blockRules)?.command.name).toBe("rm");
		expect(getFirstBlockedParsedCommand(parsed, blockRules)?.rule.reason).toBe("no deletes");
		expect(getFirstUnapprovedParsedCommand(parsed, blockRules, approveEverything)?.name).toBe("rm");
		expect(canAutoApproveParsedBash(parsed, blockRules, approveEverything)).toBe(false);
	});

	it("respects approval callback for parsed commands", async () => {
		const parsed = await parseBashCommand("cd /path && rm -rf foo");
		const isApproved = (candidate: string) => candidate.includes("rm");
		const unapproved = getFirstUnapprovedParsedCommand(parsed, allowRules, isApproved);
		expect(unapproved).toBeUndefined();
	});

	it("does not auto-approve complex commands even when parsed segments are allowed", async () => {
		const parsed = await parseBashCommand("for f in *.txt; do echo $f; done");
		expect(parsed.isComplex).toBe(true);
		expect(isAllParsedCommandsAllowed(parsed, allowRules)).toBe(true);
		expect(canAutoApproveParsedBash(parsed, allowRules)).toBe(false);
	});

	it("does not let command substitutions hide unapproved commands", async () => {
		const parsed = await parseBashCommand('echo "$(rm -rf foo)"');
		expect(parsed.isComplex).toBe(false);
		expect(parsed.commands.map((cmd) => cmd.name)).toEqual(["echo", "rm"]);
		const unapproved = getFirstUnapprovedParsedCommand(parsed, allowRules);
		expect(unapproved).toBeDefined();
		expect(unapproved!.name).toBe("rm");
	});

	it("flags dangerous git subcommands via the parsed name map", async () => {
		const allowGit: Rule[] = [{ tool: "bash", match: "^git\\b", action: "allow" }];
		for (const command of [
			"git push origin main",
			"git reset --hard HEAD~1",
			"git clean -fd",
			"git rebase -i HEAD~3",
			"command git push origin main",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), allowGit)).toBe(false);
		}
		expect(isParsedCommandAllowed(commandAt(await parseBashCommand("git status"), 0), allowGit)).toBe(true);
		expect(isParsedCommandAllowed(commandAt(await parseBashCommand("git add ."), 0), allowGit)).toBe(true);
		expect(isParsedCommandAllowed(commandAt(await parseBashCommand("git checkout -- ."), 0), allowGit)).toBe(true);

		const push = await parseBashCommand("git push origin main");
		expect(dangerReasonForParsedCommand(commandAt(push, 0))).toBe("Pushes to a remote");
		const status = await parseBashCommand("git status");
		expect(dangerReasonForParsedCommand(commandAt(status, 0))).toBeUndefined();
	});
});

describe("safe bash segment skipping", () => {
	const catchAllAsk: Rule[] = [{ tool: "bash", action: "ask" }];

	it("auto-approves sleep with a bounded duration even without rules", async () => {
		const parsed = await parseBashCommand("sleep 30");
		expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		expect(isParsedCommandAllowed(commandAt(parsed, 0), catchAllAsk)).toBe(true);
		expect(canAutoApproveParsedBash(parsed, catchAllAsk)).toBe(true);
	});

	it("auto-approves suffixed sleep durations within the cap", async () => {
		for (const command of ["sleep 5s", "sleep 599", "sleep 600", "sleep 1.5m", "sleep 10m"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("does not auto-approve unbounded, malformed, or unknown sleep durations", async () => {
		for (const command of [
			"sleep",
			"sleep 999999999",
			"sleep 1d",
			"sleep 1.5h",
			"sleep 1 2",
			"sleep -5",
			"sleep $N",
			"sleep --help",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
		}
	});

	it("auto-approves set option flags", async () => {
		for (const command of [
			"set -euo pipefail",
			"set -euxo pipefail",
			"set -e",
			"set +x",
			"set -o pipefail",
			"set -e -o pipefail",
			"set --",
			"set -- a b",
			"set -o",
			"set -e x",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("does not auto-approve bare set (dumps the environment)", async () => {
		const parsed = await parseBashCommand("set");
		expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
	});

	it("auto-approves command lookups only", async () => {
		for (const command of ["command -v node", "command -p -v node", "command -V foo", "command -pv node"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("does not auto-approve command invocations", async () => {
		for (const command of ["command", "command --help", "command node --version", "command -p"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
		}
	});

	it("flags wrapped dangerous commands so they still prompt", async () => {
		for (const command of [
			"command rm -rf /",
			"builtin rm -rf /",
			"exec rm -rf /",
			"env rm -rf /",
			"env FOO=bar rm -rf /",
			"env -u FOO rm -rf /",
			"env -i rm -rf /",
			"nohup rm -rf /",
			"xargs rm -rf /",
			"time rm -rf /",
			"command git push origin main",
			"env curl -X POST https://example.com",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
			const unapproved = getFirstUnapprovedParsedCommand(parsed, catchAllAsk);
			expect(unapproved).toBeDefined();
			expect(unapproved!.source).toBe(command);
		}
	});

	it("does not flag command -v as dangerous even when it names a dangerous command", async () => {
		const parsed = await parseBashCommand("command -v rm");
		expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
	});

	it("catches dangerous commands embedded in env -S strings", async () => {
		const parsed = await parseBashCommand('env -S "rm -rf /"');
		expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
	});

	it("evaluates the inner command behind wrappers, not the wrapper", async () => {
		// `command ls` is judged as `ls` (allowed by an `ls *` rule, not by the wrapper)
		const allowLs: Rule[] = [{ tool: "bash", match: "ls *", action: "allow" }];
		const wrappedLs = await parseBashCommand("command ls -la");
		expect(isParsedCommandAllowed(commandAt(wrappedLs, 0), allowLs)).toBe(true);
		const envLs = await parseBashCommand("env FOO=bar ls -la");
		expect(isParsedCommandAllowed(commandAt(envLs, 0), allowLs)).toBe(true);
		const bareLs = await parseBashCommand("ls -la");
		expect(isParsedCommandAllowed(commandAt(bareLs, 0), allowLs)).toBe(true);

		// ...and plain `ls` without a rule is still not auto-approved
		const noRuleLs = await parseBashCommand("command ls -la");
		expect(isParsedCommandAllowed(commandAt(noRuleLs, 0), [])).toBe(false);
	});

	it("wrappers inherit the safe-segment list for their inner command", async () => {
		for (const command of [
			"command sleep 1",
			"time sleep 1",
			"nohup sleep 1",
			"builtin set -e",
			"command -v node",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("rejects redirections that could write files", async () => {
		for (const command of ["sleep 1 > output.txt", "sleep 1 2> /tmp/err.log", "command -v node > ~/.bashrc"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(false);
		}
	});

	it("allows only /dev/null and fd redirects on safe segments", async () => {
		for (const command of [
			"sleep 1 > /dev/null",
			"sleep 1 >/dev/null 2>&1",
			"sleep 1 2>&1",
			"command -v node >/dev/null 2>&1",
		]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("treats explicit no-op builtins as safe", async () => {
		for (const command of ["true", "false", ":", "true whatever"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), [])).toBe(true);
		}
	});

	it("treats a directory change as a safe segment", async () => {
		for (const command of ["cd /tmp", "cd", "cd ..", "cd ~/project"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), catchAllAsk)).toBe(true);
		}
	});

	it("does not let a directory change hide the commands after it", async () => {
		const parsed = await parseBashCommand("cd /tmp && rm -rf build");
		expect(getFirstUnapprovedParsedCommand(parsed, catchAllAsk)?.name).toBe("rm");

		const substituted = await parseBashCommand("cd $(rm -rf /)");
		expect(getFirstUnapprovedParsedCommand(substituted, catchAllAsk)?.name).toBe("rm");
	});

	it("respects explicit rules over the safe segment list", async () => {
		const askSleep: Rule[] = [{ tool: "bash", match: "sleep *", action: "ask" }];
		const parsed = await parseBashCommand("sleep 30");
		expect(isParsedCommandAllowed(commandAt(parsed, 0), askSleep)).toBe(false);

		const allowSleep: Rule[] = [{ tool: "bash", match: "sleep *", action: "allow" }];
		expect(isParsedCommandAllowed(commandAt(parsed, 0), allowSleep)).toBe(true);

		const blockSleep: Rule[] = [{ tool: "bash", match: "\\bsleep\\b", action: "block" }];
		expect(isParsedCommandAllowed(commandAt(parsed, 0), blockSleep)).toBe(false);
	});

	it("safely skips safe segments in compounds and prompts about the rest", async () => {
		const parsed = await parseBashCommand("sleep 1 && npm test");
		expect(canAutoApproveParsedBash(parsed, catchAllAsk)).toBe(false);
		const unapproved = getFirstUnapprovedParsedCommand(parsed, catchAllAsk);
		expect(unapproved).toBeDefined();
		expect(unapproved!.source).toBe("npm test");

		const dangerous = await parseBashCommand("set -euo pipefail && rm -rf /");
		const rmSegment = getFirstUnapprovedParsedCommand(dangerous, catchAllAsk);
		expect(rmSegment).toBeDefined();
		expect(rmSegment!.name).toBe("rm");
	});

	it("does not let safe segments bypass block-all-bash rules", async () => {
		const blockAll: Rule[] = [{ tool: "bash", action: "block" }];
		for (const command of ["sleep 1", "set -euo pipefail", "command -v node", "true", "cd /tmp"]) {
			const parsed = await parseBashCommand(command);
			expect(isParsedCommandAllowed(commandAt(parsed, 0), blockAll)).toBe(false);
			expect(canAutoApproveParsedBash(parsed, blockAll)).toBe(false);
		}
	});

	it("does not let command substitutions hide inside safe segments", async () => {
		const parsed = await parseBashCommand("command -v $(rm -rf /)");
		expect(parsed.commands.map((cmd) => cmd.name)).toEqual(["command", "rm"]);
		const unapproved = getFirstUnapprovedParsedCommand(parsed, catchAllAsk);
		expect(unapproved).toBeDefined();
		expect(unapproved!.name).toBe("rm");
	});
});

import { PERMISSIONS_COMPLETIONS } from "./permissions";
import type { PermissionsExtensionDependencies } from "./permissions";

test("permissions completions list all accepted subcommands", () => {
	expect(PERMISSIONS_COMPLETIONS.map((s) => s.value)).toEqual(["help", "approvals", "reset", "mode", "sandbox"]);
});

test("permissions completions filter by prefix", () => {
	const results = PERMISSIONS_COMPLETIONS.filter((s) => s.value.startsWith("ap"));
	expect(results.map((s) => s.value)).toEqual(["approvals"]);
});

describe("permission footer status", () => {
	it("renders only the mode for a healthy session", () => {
		expect(formatPermissionStatus({ mode: "workspace-write", parserReady: true })).toBe("workspace-write");
	});

	it("appends the sandbox problem when the sandbox is not running", () => {
		expect(formatPermissionStatus({ mode: "plan", sandboxProblem: "sandbox unavailable", parserReady: true })).toBe(
			"plan · sandbox unavailable",
		);
	});

	it("appends no-parser only when tree-sitter is unavailable", () => {
		expect(formatPermissionStatus({ mode: "auto", parserReady: false })).toBe("auto · no-parser");
	});
});

test("permissions completions return nothing for unrecognised prefix", () => {
	expect(PERMISSIONS_COMPLETIONS.filter((s) => s.value.startsWith("xyz"))).toEqual([]);
});

test("code_intel is a filesystem tool with root-aware path input", () => {
	expect(isFilesystemToolName("code_intel")).toBe(true);
	expect(getPathInput({ path: "src/a.ts" })).toBe("src/a.ts");
	expect(getPathInput({ path: "src/a.ts", root: "/repo" })).toBe("src/a.ts");
	expect(getPathInput({ root: "/repo" })).toBe("/repo");
	expect(getPathInput({})).toBeUndefined();
	expect(getPathInput({ command: "echo hi" })).toBeUndefined();
	expect(getMatchTarget("code_intel", { root: "." })).toBe(".");
	expect(getMatchTarget("code_intel", { path: "src/a.ts" })).toBe("src/a.ts");
});
