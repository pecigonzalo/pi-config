/**
 * Permissions Extension
 *
 * A configurable, rule-based permission system for controlling tool access.
 * Supports default rules, per-agent profile overrides, and an external-path
 * policy that restricts file operations to the current project directory.
 *
 * Config files:
 *   ~/.pi/agent/permissions.jsonc    : global
 *   .pi/permissions.jsonc            : project-local, opt-in
 *
 * Project-local config applies only when the global config sets "projectConfig":
 *   "never"   (default): the project file is ignored, so a repository cannot relax the
 *                        policy that governs it by shipping a file
 *   "trusted"          : the project file applies when Pi reports the project as trusted
 *   "always"           : the project file always applies
 * Pi treats a project with no other trust-requiring resources as trusted, so a repository
 * whose only Pi resource is .pi/permissions.jsonc still counts as trusted under "trusted".
 * Project values override global scalar fields; project rules are evaluated first.
 *
 * Agent and profile name resolution (environment first, then CLI flag):
 *   1. PI_AGENT_NAME / PI_PROFILE_NAME environment variables
 *   2. --agent-name (registered here) and --profile-name (registered by the tasks extension)
 *   3. "default" agent and no profile
 * Only --agent-name is registered here: Pi rejects two extensions registering the same flag, so
 * --profile-name is read from whichever extension owns it. Without that extension, set
 * PI_PROFILE_NAME instead.
 *
 * --permission-mode <plan|workspace-write|auto|full-access> applies the same session-scoped
 * override as `/permissions mode`, without editing permissions.jsonc. It wins over a mode restored
 * from the session branch, so a scripted run can force "auto" (or force it off) regardless of how
 * the session was last used.
 *
 * To wire up with the task extension, set PI_AGENT_NAME and PI_PROFILE_NAME in the spawn env:
 *   proc = spawn(cmd, args, { env: { ...process.env, PI_AGENT_NAME: agent.name } })
 *
 * Config format:
 * {
 *   "default": {
 *     "rules": [
 *       // action: what to do when this rule matches
 *       // externalPathAction: override the global externalPath policy for a
 *       //   structured filesystem rule. "inherit" (default) defers to the
 *       //   global policy; "allow" skips the external-path check entirely.
 *       { "tool": "read",  "match": "\\.env$", "action": "block", "reason": "Protected" },
 *       { "tool": "write", "match": "\\.env$", "action": "block", "reason": "Protected" }
 *     ],
 *     // What to do when a structured filesystem tool (read/write/edit/grep/find/ls)
 *     // targets a path outside the current working directory.
 *     // Bash is intentionally excluded here: shell path extraction is too fragile
 *     // for reliable enforcement and should be handled by an OS sandbox backend.
 *     // Explicit "allow" rules with externalPathAction: "allow" bypass this.
 *     //   "allow" : no restriction (default)
 *     //   "ask"   : prompt when path is outside cwd
 *     //   "block" : block when path is outside cwd
 *     "externalPath": "ask"
 *   },
 *   "agents": {
 *     "reviewer": {
 *       "inherit": false,
 *       "rules": [...],
 *       "externalPath": "block"
 *     }
 *   }
 * }
 *
 * Rule fields:
 *   tool              : tool name or "*" for any tool
 *   match             : optional matcher for command/path target:
 *                        - advanced: regex (if regex metacharacters are present)
 *                        - bash shorthand: "rg" (word boundary), "rg *" (prefix)
 *                        - non-bash shorthand: case-insensitive substring
 *   action            : "allow" | "block" | "ask"
 *   reason            : optional human-readable string for prompts/notifications
 *   externalPathAction: "inherit" (default) | "allow" | "ask" | "block"
 *                        Overrides the global externalPath policy for this rule.
 *                        Only meaningful for structured filesystem tools when
 *                        action is "allow". Bash ignores this for now.
 *
 * Rules are evaluated in order; the first matching rule wins.
 * If no rule matches, the externalPath policy is checked for structured
 * filesystem tools, then the call is allowed.
 *
 * Bash commands are decomposed into individual segments via tree-sitter.
 * Segments that are statically provable to be side-effect-free or trivially
 * bounded and reversible — a duration-capped `sleep`, `set` with arguments
 * (shell options never outlive the invocation), `command -v/-V` lookups, and
 * the no-op builtins `true`/`false`/`:` with only /dev/null or fd
 * redirections — are skipped in permission consideration, so
 * `sleep 1 && npm test` only ever prompts about `npm test`. Explicit rules that
 * match a command still win over this list (including a catch-all "block").
 * Execution wrappers (`command`, `env`, `nohup`, `xargs`, ...) are stripped
 * before evaluation and the inner command is judged normally, so `command ls`
 * follows the `ls` rules and `command rm -rf /` still trips the delete check.
 *
 * Built-in runtime rules wrap user rules: invariants (e.g. .git internals)
 * are evaluated before them, safe defaults (e.g. the user skill catalog)
 * after them, so user rules can override the latter but not the former.
 *
 * Per-agent profiles and `agents` entries:
 *   inherit     : true (default): layer rules are prepended to the configurable rules
 *                  false: layer rules replace the configurable rules and mode defaults
 *   externalPath: overrides the default externalPath policy for this agent
 *                  (structured filesystem tools only)
 *
 * Protected-resource rules and built-in invariants are evaluated before every configurable
 * rule and are not affected by `inherit`. Disable them through `protectedResources` instead.
 *
 * `protectedResources.workspaceRead` lists workspace-relative globs that are exempt from read
 * protection when the resolved path stays inside cwd, for env files that a project's own tests
 * or tooling read. Writes stay protected, and reads of matching names outside cwd stay
 * protected. Env templates (.env.example, .env.sample, .env.template, .env.dist,
 * .env.defaults) are read-exempt by default and need no configuration.
 *
 * Protected reads and writes resolve to `"ask"` by default, so a human can approve the file for
 * the request, session, or permanently. That keeps routine work possible: worktree setup and
 * `cp .env.example .env`, `git checkout -b`/`push -u` (git writes its own config), and
 * `pre-commit install`/`lefthook install` (they write hooks). While a direction is `ask`, the OS
 * sandbox does not deny those paths, and bash prompts when a command names a literal env path
 * (dynamic paths are not detected). Set `protectedResources.readAction` or `writeAction` to
 * `"block"` to harden every protected path in both layers, and `unprotectRead`/`unprotectWrite`
 * to drop individual patterns.
 *
 * Auto mode ("mode": "auto"):
 *   NOT enabled by default — the default mode is "workspace-write". Switch
 *   into it for the current session with `/permissions mode auto` (any of
 *   plan|workspace-write|auto|full-access work the same way; `/permissions
 *   mode default` clears the override). This is a session-scoped runtime
 *   override, not written to permissions.jsonc; it's cleared on a new
 *   session. It can also be set durably per profile/agent via "mode": "auto"
 *   in config — a profile/agent that pins its own mode always wins over the
 *   runtime override, by design (a locked-down subagent shouldn't be
 *   defeatable by a casual command).
 *
 *   In auto mode, a rule that resolves to "ask" goes to a System One
 *   model before the human sees it. The classifier can only skip a prompt.
 *   A verdict of escalate keeps the normal prompt. A call with no answer
 *   follows `onUnavailable`: `ask` prompts, `deny` blocks with a reason. A
 *   small hardcoded escalate list (see classifier.ts) is checked first and
 *   the classifier can never override it (e.g. `git push`, `rm`, `sudo`,
 *   MCP tool calls always ask). Each decision is a custom session entry with
 *   `customType` `permissions-classifier`, so it stays with the branch that
 *   produced it. Read the entries with:
 *     jq -c 'select(.customType == "permissions-classifier")' <session>.jsonl
 *
 *   {
 *     "agents": { "auto-reviewer": { "mode": "auto" } },
 *     "classifier": {
 *       "enabled": true,
 *       "provider": "opencode-go",
 *       "model": "jev-1.14",
 *       "riskThreshold": 0.3,
 *       "onUnavailable": "ask",
 *       "timeoutMs": 8000
 *     }
 *   }
 *
 *   Auto mode needs a System One model (for example opencode-go/jev-1.14). A chat model cannot act
 *   as the classifier, so `provider` and `model` are empty by default: no model means no answer, and
 *   `onUnavailable` decides what happens. The model answers four questions: requested_egress,
 *   destructive, sends_data, and remote_change. A call goes to the human when one of three rows
 *   reaches `riskThreshold`: data loss, an unrequested send (`sends_data * (1 - requested_egress)`),
 *   or a remote change. A harmless call stays quiet. `onUnavailable` decides what happens when the
 *   classifier gives no answer: `ask` prompts the human, `deny` blocks the call. The decision record
 *   holds every probability and the decision table.
 *
 * Annotation default ("annotations" config section):
 *   A tool that no rule classifies gets one last check against its declared tool annotations
 *   (MCP readOnlyHint/destructiveHint/idempotentHint/openWorldHint; other extensions may set the
 *   same fields). The tool is confirmed unless it declares readOnlyHint: true, or declares both
 *   destructiveHint: false and openWorldHint: false. Filesystem tools and Pi's own bash,
 *   powershell, codemode, and tool_search are excluded (codemode scripts reach the other tools
 *   through the same gate). MCP tools are included, so a server that declares no annotations
 *   prompts; an explicit `{ "tool": "mcp", "action": "allow" }` rule skips the check.
 *     "annotations": { "enabled": true, "askWhenUnannotated": true }
 *   Set "enabled": false to allow unclassified tools silently, or "askWhenUnannotated": false
 *   to confirm only tools that actively declare risk.
 *
 *   Declared hints                                    Outcome
 *   no annotations at all                             prompt (while askWhenUnannotated)
 *   destructiveHint: true                             prompt (checked first, even if readOnly)
 *   readOnlyHint !== true, openWorldHint true/absent  prompt
 *   readOnlyHint: true, destructiveHint !== true      silent
 *   destructiveHint: false, openWorldHint: false      silent
 *
 *   Allowing a namespaced MCP tool (`mcp__<server>__<tool>`) for the session or permanently
 *   scopes the approval to the MCP server (`mcp__<server>`), so one prompt covers its tools.
 *
 * Other extensions can observe policy changes on the shared event bus:
 *   pi.events.on("permissions:policy-changed", (data) => ...)
 *
 *   Rule field `autoReview: false` forces a human prompt for that rule even
 *   in auto mode, regardless of classifier confidence.
 */

import type {
	BashOperations,
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
	ToolAnnotations,
	ToolInfo,
	UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createLocalBashOperations,
	getAgentDir,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, Key, Text } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { activePolicy, getAnnotationPolicy, getClassifierSettings, loadConfig, readJsonFile } from "./config";
import { writeApprovalFileAtomic } from "./approval-store";
import { findBashEnvPathHit } from "./bash-env-paths";
import {
	classifyPermissionRequest as classifyPermissionRequestDefault,
	CLASSIFIER_DECISION_ENTRY,
	type ClassifierDecision,
} from "./classifier";
import { renderDecision } from "./decision-renderer";
import {
	approvalsCoverBash,
	approvalsCoverBashCommand,
	approvalsCoverPaths,
	approvalsCoverTool,
	dedupeApprovals,
	extractApprovalRecords,
	formatApprovalScope,
	getApprovalsSettings,
	pruneExpiredApprovals,
} from "./approvals";
import {
	asPermissionToolInput,
	bashPrefixMatchesCommand,
	canonicalizePath,
	canonicalizePathToken,
	getCommandInput,
	getExternalPaths,
	getFilesystemApprovalTargets,
	getMatchTarget,
	getPathInput,
	isWorkspaceReadExempt,
	matchRule,
	pathMatchesPrefix,
} from "./matching";
import {
	canAutoApproveParsedBash,
	getFirstBlockedParsedCommand,
	getFirstUnapprovedParsedCommand,
	isAllParsedCommandsAllowed,
	sandboxFallbackModeForPolicy,
} from "./shell-policy";
import { isTreeSitterAvailable, parseBashCommand, type ParsedBash, type ParsedCommand } from "./shell-parse";
import {
	compileSandboxConfig,
	formatSandboxPromptHint,
	getEffectiveSandboxTmpDir,
	getSandboxTmpDirMode,
	isSandboxWriteAllowedForPath,
	matchSandboxBypassCommand,
	SandboxRuntimeAdapter,
} from "./sandbox";
import { runSandboxedCommandAfterHealthCheck, SandboxHealthMonitor } from "./sandbox-lifecycle";
import { formatPermissionPreview } from "./preview";
import {
	FILESYSTEM_TOOL_NAMES,
	dedupeStrings,
	formatPermissionStatus,
	getMcpServerScope,
	isFilesystemToolName,
	isMcpToolName,
	type ApprovalRecord,
	type PermissionMode,
	type PermissionToolInput,
	type PermissionToolName,
	type PermissionsConfig,
	type Rule,
	type SandboxRuntimeConfigLike,
} from "./shared";
export type { AgentProfile, ExternalPathPolicy, PermissionMode, PermissionsConfig, Rule } from "./shared";

const PERMISSION_MODES = [
	"plan",
	"workspace-write",
	"auto",
	"full-access",
] as const satisfies readonly PermissionMode[];

/** Channel other extensions can subscribe to for policy changes. */
export const PERMISSIONS_POLICY_CHANGED_EVENT = "permissions:policy-changed";

/** Directory this extension was loaded from, used to register its skill. */
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Pi built-in tools that the rule set already covers, or that only reach the system through other
 * gated tools. Everything else, including MCP tools, falls back to its declared annotations.
 */
const BUILTIN_NON_PATH_TOOL_NAMES = ["bash", "powershell", "codemode", "tool_search"] as const;
const KNOWN_POLICY_TOOL_NAMES = new Set<string>([...FILESYSTEM_TOOL_NAMES, ...BUILTIN_NON_PATH_TOOL_NAMES]);

type PermissionDecision = { action: "allow" } | { action: "block"; reason: string };

const ALLOW_PERMISSION: PermissionDecision = { action: "allow" };

function blockPermission(reason: string): PermissionDecision {
	return { action: "block", reason };
}

function toToolCallResult(decision: PermissionDecision): { block: true; reason: string } | undefined {
	return decision.action === "block" ? { block: true, reason: decision.reason } : undefined;
}

function formatPrefixOptionValue(candidate: string): string {
	const normalized = `${candidate} *`.replace(/\s+/g, " ").replaceAll("`", "'").trim();
	const characters = Array.from(normalized);
	return characters.length <= 40 ? normalized : `${characters.slice(0, 39).join("")}…`;
}

type BashApprovalScope = { scopeType: "bash-exact" | "bash-prefix"; scopeValue: string };

/**
 * Parses a user-edited Bash approval pattern. A trailing ` *` scopes a reusable prefix, anything
 * else is an exact command match. A wildcard anywhere else is rejected so a pattern cannot match
 * more than the editor shows.
 */
function parseEditedBashApproval(
	raw: string,
): { ok: true; approval: BashApprovalScope } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: 'Enter a command, or a prefix ending with " *".' };

	if (trimmed.endsWith("*")) {
		const scopeValue = trimmed.slice(0, -1).trim();
		if (!scopeValue) {
			return { ok: false, error: `"*" alone matches every command. Use a prefix such as "git *".` };
		}
		if (scopeValue.includes("*")) return { ok: false, error: `Only a trailing " *" is supported.` };
		return { ok: true, approval: { scopeType: "bash-prefix", scopeValue } };
	}

	if (trimmed.includes("*")) return { ok: false, error: `Only a trailing " *" is supported.` };
	return { ok: true, approval: { scopeType: "bash-exact", scopeValue: trimmed } };
}

function indentPermissionPreview(preview: string): string {
	return preview
		.split("\n")
		.map((line) => `  ${line}`)
		.join("\n");
}

// ─── Agent name detection ─────────────────────────────────────────────────────

function detectAgentName(pi: ExtensionAPI): string {
	if (process.env.PI_AGENT_NAME) return process.env.PI_AGENT_NAME;
	const flagValue = pi.getFlag("agent-name");
	if (typeof flagValue === "string" && flagValue.length > 0) return flagValue;
	return "default";
}

function detectProfileName(pi: ExtensionAPI): string | undefined {
	if (process.env.PI_PROFILE_NAME) return process.env.PI_PROFILE_NAME;
	const flagValue = pi.getFlag("profile-name");
	if (typeof flagValue === "string" && flagValue.length > 0) return flagValue;
	return undefined;
}

/** Project trust gates project-local config. Fail closed when the context cannot report it. */
function isProjectTrusted(ctx: ExtensionContext): boolean {
	try {
		return ctx.isProjectTrusted() === true;
	} catch {
		return false;
	}
}

function sanitizeMcpPathSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80) || "session";
}

function getMcpDaemonDir(cwd: string, sessionId: string | undefined): string {
	return path.join(path.resolve(cwd), ".pi", "mcporter-daemon", sanitizeMcpPathSegment(sessionId ?? "session"));
}

function applyMcpEnvironment(cwd: string, sessionId?: string): void {
	const daemonDir = getMcpDaemonDir(cwd, sessionId);
	fs.mkdirSync(daemonDir, { recursive: true });
	process.env.MCPORTER_DAEMON_DIR = daemonDir;
}

// ─── Extension ────────────────────────────────────────────────────────────────

export const PERMISSIONS_COMPLETIONS = [
	{ value: "help", label: "help: show usage" },
	{ value: "approvals", label: "approvals: show session approvals" },
	{ value: "reset", label: "reset: reset approvals/rules" },
	{ value: "mode", label: "mode: show or set permission mode (plan|workspace-write|auto|full-access|default)" },
	{ value: "sandbox", label: "sandbox: show or manage sandbox (status|probe|repair|enable|disable)" },
] as const;

export interface PermissionsExtensionDependencies {
	writeApprovalFile?: typeof writeApprovalFileAtomic;
	classifyPermissionRequest?: typeof classifyPermissionRequestDefault;
}

export default function (pi: ExtensionAPI, dependencies: PermissionsExtensionDependencies = {}) {
	const writeApprovalFile = dependencies.writeApprovalFile ?? writeApprovalFileAtomic;
	const classifyPermissionRequest = dependencies.classifyPermissionRequest ?? classifyPermissionRequestDefault;
	pi.registerFlag("agent-name", {
		description: "Agent profile name to use for permissions (overrides PI_AGENT_NAME env var)",
		type: "string",
		default: "",
	});
	pi.registerFlag("no-sandbox", {
		description: "Disable bash sandboxing even if the sandbox backend is installed",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("permission-mode", {
		description: `Permission mode for this session (${PERMISSION_MODES.join("|")}); overrides config and any restored session mode`,
		type: "string",
		default: "",
	});

	// Draw each decision where it happened. The entry holds no LLM context; this is the operator view.
	pi.registerEntryRenderer(CLASSIFIER_DECISION_ENTRY, renderDecision);

	const bashToolTemplate = createBashToolDefinition(process.cwd());
	let sandboxRuntime: SandboxRuntimeAdapter | undefined;
	let treeSitterReady = false;
	type SandboxBashFallbackMode = "normal" | "ask-all-bash" | "block-all-bash";
	type SandboxExecution = {
		cwd: string;
		policyMode: PermissionMode;
		enabled: boolean;
		config: SandboxRuntimeConfigLike;
		configKey: string;
		reason: string;
		tmpDir: string;
		env?: Record<string, string>;
		warnings: string[];
		fallbackMode: SandboxBashFallbackMode;
		bypassCommands: string[];
	};
	type SandboxState =
		| { kind: "inactive"; reason: string; fallbackMode: SandboxBashFallbackMode; execution?: SandboxExecution }
		| { kind: "active"; reason: string; execution: SandboxExecution }
		| { kind: "disabled"; reason: string; fallbackMode: SandboxBashFallbackMode; execution?: SandboxExecution }
		| { kind: "unavailable"; reason: string; fallbackMode: SandboxBashFallbackMode; execution: SandboxExecution }
		| { kind: "failed"; reason: string; fallbackMode: SandboxBashFallbackMode; execution: SandboxExecution };
	const SANDBOX_RESUME_IDLE_PROBE_MS = 5 * 60 * 1000;
	let sandboxState: SandboxState = { kind: "inactive", reason: "inactive", fallbackMode: "normal" };
	let sandboxLifecycleGeneration = 0;
	let sandboxDisabledForSession = false;
	let sandboxTmpDir: string | undefined;
	let sandboxTmpDirEphemeral = false;
	const sandboxHealthMonitor = new SandboxHealthMonitor(SANDBOX_RESUME_IDLE_PROBE_MS);

	const clearSandboxEnv = () => {
		delete process.env.PI_SANDBOX_ACTIVE;
		delete process.env.PI_SANDBOX_REASON;
		delete process.env.PI_SANDBOX_TMPDIR;
	};

	const setSandboxEnv = (reason: string, tmpDir: string | undefined) => {
		process.env.PI_SANDBOX_ACTIVE = "1";
		process.env.PI_SANDBOX_REASON = reason;
		if (tmpDir) process.env.PI_SANDBOX_TMPDIR = tmpDir;
		else delete process.env.PI_SANDBOX_TMPDIR;
	};

	function activeSandboxState(): Extract<SandboxState, { kind: "active" }> | undefined {
		return sandboxState.kind === "active" ? sandboxState : undefined;
	}

	/**
	 * The active sandbox temp dir is scratch space that the bash sandbox already allows. Treat it
	 * as internal for filesystem tools so every tool applies the same write and read rules to it.
	 */
	function getExternalToolPaths(
		toolName: PermissionToolName,
		input: PermissionToolInput,
		ctx: ExtensionContext,
	): string[] {
		const externalPaths = getExternalPaths(toolName, input, ctx.cwd);
		const active = activeSandboxState();
		if (externalPaths.length === 0 || !active) return externalPaths;
		const tmpDirRoot = canonicalizePathToken(active.execution.tmpDir, active.execution.cwd);
		return externalPaths.filter((externalPath) => !pathMatchesPrefix(externalPath, tmpDirRoot));
	}

	function sandboxStatusText(): string {
		return sandboxState.kind === "active" ? "active" : sandboxState.reason;
	}

	function sandboxFallbackMode(): SandboxBashFallbackMode {
		return sandboxState.kind === "active" ? "normal" : sandboxState.fallbackMode;
	}

	function sandboxBashExecutionMode(): string {
		if (sandboxState.kind === "active") return "sandboxed";
		return sandboxState.fallbackMode === "normal" ? "local" : `local (${sandboxState.fallbackMode})`;
	}

	function sandboxPromptConfig(): SandboxRuntimeConfigLike | undefined {
		return sandboxState.execution?.config;
	}

	function formatRuleMatch(rule: Rule): string {
		if (rule.match === undefined) return "-";
		const patterns = Array.isArray(rule.match) ? rule.match : [rule.match];
		return patterns.map((pattern) => `/${pattern}/`).join(" | ");
	}

	function sandboxBypassReasonForRule(rule: Rule, detail?: string): string {
		const ruleText = rule.match ? `sandbox=false rule ${formatRuleMatch(rule)}` : "sandbox=false catch-all rule";
		return detail ? `${ruleText} (${detail})` : ruleText;
	}

	async function sandboxBypassMatch(command: string, execution: SandboxExecution): Promise<string | undefined> {
		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const rule = matchRule(policy.rules, "bash", { command });
		if (rule?.sandbox === false && rule.action !== "block") {
			return sandboxBypassReasonForRule(rule);
		}

		if (treeSitterReady) {
			try {
				const parsed = await parseBashCommand(command);
				for (const parsedCommand of parsed.commands) {
					const parsedRule = matchRule(policy.rules, "bash", { command: parsedCommand.source });
					if (parsedRule?.sandbox === false && parsedRule.action !== "block") {
						return sandboxBypassReasonForRule(parsedRule, "matched shell segment");
					}
				}
			} catch {
				// Keep the existing whole-command matching behavior if parsing fails.
			}
		}

		return matchSandboxBypassCommand(command, execution.bypassCommands);
	}

	function notifySandboxBypass(ctx: ExtensionContext, match: string) {
		if (!ctx.hasUI) return;
		ctx.ui.notify(`Bash sandbox bypassed for command matching: ${match}`, "warning");
	}

	let ensureSandboxHealthyAfterIdle: (
		ctx: ExtensionContext,
		execution: SandboxExecution,
		runtime: SandboxRuntimeAdapter,
		signal?: AbortSignal,
	) => Promise<void> = async () => {};

	pi.registerTool({
		...bashToolTemplate,
		label: "bash",
		// Sandbox execution shares one global sandbox-runtime state, so keep bash calls serial
		// instead of relying only on the adapter's lease to hide interleaving.
		executionMode: "sequential",
		async execute(id, params, signal, onUpdate, ctx) {
			const localBash = createBashToolDefinition(ctx.cwd);
			let active = activeSandboxState();
			if (!active || active.execution.cwd !== ctx.cwd) {
				await initializeSandbox(ctx);
				active = activeSandboxState();
			}
			if (!active || !sandboxRuntime) {
				return localBash.execute(id, params, signal, onUpdate, ctx);
			}
			const lifecycleGeneration = sandboxLifecycleGeneration;
			const bypassMatch = await sandboxBypassMatch(params.command, active.execution);
			if (bypassMatch) {
				notifySandboxBypass(ctx, bypassMatch);
				return localBash.execute(id, params, signal, onUpdate, ctx);
			}
			const healthRuntime = sandboxRuntime;
			const healthExecution = active.execution;
			return runSandboxedCommandAfterHealthCheck({
				healthMonitor: sandboxHealthMonitor,
				ensureHealthy: (signal) => ensureSandboxHealthyAfterIdle(ctx, healthExecution, healthRuntime, signal),
				signal,
				execute: () => {
					const currentActive = activeSandboxState();
					const currentRuntime = sandboxRuntime;
					if (!currentActive || !currentRuntime || sandboxLifecycleGeneration !== lifecycleGeneration) {
						throw new Error(
							"Bash sandbox changed or became unavailable before command execution; blocked local fallback",
						);
					}
					const sandboxedBash = createBashToolDefinition(ctx.cwd, {
						operations: currentRuntime.createBashOperations(currentActive.execution),
					});
					return sandboxedBash.execute(id, params, signal, onUpdate, ctx);
				},
			});
		},
	});

	let config: PermissionsConfig = {};
	let agentName = "default";
	let profileName: string | undefined;
	let approvalsSettings = getApprovalsSettings(config);
	let persistentApprovals: ApprovalRecord[] = [];
	// Session-scoped runtime override set via `/permissions mode <mode>`. Not persisted to
	// permissions.jsonc — wins over every config-declared mode until cleared or the session ends.
	let modeOverride: PermissionMode | undefined;

	const sessionAllows = new Set<string>();
	const sessionPathApprovals: ApprovalRecord[] = [];
	// Decisions from nested tool calls wait here until their parent call ends, so the transcript
	// shows one entry per batch instead of one entry per call.
	const pendingClassifierDecisions = new Map<string, ClassifierDecision[]>();

	function isSessionAllowed(toolName: PermissionToolName): boolean {
		if (sessionAllows.has(toolName)) return true;
		const mcpScope = getMcpServerScope(toolName);
		return mcpScope !== undefined && sessionAllows.has(mcpScope);
	}
	const sessionBashApprovals: ApprovalRecord[] = [];
	const approvalsFile = path.join(getAgentDir(), "permissions-approvals.json");

	const warnPermissionIssue = (ctx: ExtensionContext | undefined, message: string) => {
		if (ctx?.hasUI) {
			ctx.ui.notify(`Permissions warning: ${message}`, "warning");
			return;
		}
		console.warn(`[permissions] ${message}`);
	};

	const loadApprovals = (ctx?: ExtensionContext) => {
		const parsed = readJsonFile(approvalsFile, {
			onWarning: (message) => warnPermissionIssue(ctx, message),
		});
		const loaded = extractApprovalRecords(parsed, (message) => warnPermissionIssue(ctx, message), approvalsFile);
		persistentApprovals = dedupeApprovals(pruneExpiredApprovals(loaded, approvalsSettings));
	};

	const saveApprovals = (ctx?: ExtensionContext): boolean => {
		const data = { approvals: dedupeApprovals(pruneExpiredApprovals(persistentApprovals, approvalsSettings)) };
		try {
			writeApprovalFile(approvalsFile, data);
			return true;
		} catch (error) {
			warnPermissionIssue(
				ctx,
				`Failed to save approvals at ${approvalsFile}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	};

	/**
	 * Session-scoped permission state. Persisted as a custom entry so `/reload`, resume, fork, and
	 * `/tree` navigation reconstruct the policy the branch actually had instead of resetting it.
	 */
	interface PermissionsSessionState {
		modeOverride?: PermissionMode;
		sandboxDisabledForSession?: boolean;
		sessionAllows?: string[];
		pathApprovals?: ApprovalRecord[];
		bashApprovals?: ApprovalRecord[];
	}

	const SESSION_STATE_ENTRY = "permissions-state";
	const STATUS_KEY = "permissions";

	function parseSessionApprovals(value: unknown): ApprovalRecord[] {
		if (!Array.isArray(value)) return [];
		return extractApprovalRecords({ approvals: value }, undefined, SESSION_STATE_ENTRY);
	}

	function readSessionState(value: unknown): PermissionsSessionState {
		if (!value || typeof value !== "object") return {};
		const record = value as PermissionsSessionState;
		const mode = record.modeOverride;
		return {
			modeOverride: PERMISSION_MODES.includes(mode as PermissionMode) ? (mode as PermissionMode) : undefined,
			sandboxDisabledForSession: record.sandboxDisabledForSession === true,
			sessionAllows: Array.isArray(record.sessionAllows)
				? record.sessionAllows.filter((name): name is string => typeof name === "string")
				: [],
			pathApprovals: parseSessionApprovals(record.pathApprovals),
			bashApprovals: parseSessionApprovals(record.bashApprovals),
		};
	}

	function persistSessionState() {
		pi.appendEntry<PermissionsSessionState>(SESSION_STATE_ENTRY, {
			modeOverride,
			sandboxDisabledForSession,
			sessionAllows: [...sessionAllows],
			pathApprovals: sessionPathApprovals,
			bashApprovals: sessionBashApprovals,
		});
	}

	function reconstructSessionState(ctx: ExtensionContext) {
		sessionAllows.clear();
		sessionPathApprovals.length = 0;
		sessionBashApprovals.length = 0;
		modeOverride = undefined;
		sandboxDisabledForSession = false;

		let entries: SessionEntry[];
		try {
			entries = ctx.sessionManager.getBranch();
		} catch {
			return;
		}

		let state: PermissionsSessionState | undefined;
		for (const entry of entries) {
			if (entry.type === "custom" && entry.customType === SESSION_STATE_ENTRY) {
				state = readSessionState(entry.data);
			}
		}
		if (!state) return;

		modeOverride = state.modeOverride;
		sandboxDisabledForSession = state.sandboxDisabledForSession === true;
		for (const tool of state.sessionAllows ?? []) sessionAllows.add(tool);
		sessionPathApprovals.push(...(state.pathApprovals ?? []));
		sessionBashApprovals.push(...(state.bashApprovals ?? []));
	}

	/** Footer indicator for the active mode; sandbox and parser state only appear when degraded. */
	function updatePermissionStatus(ctx: ExtensionContext) {
		const ui = ctx.ui;
		if (!ctx.hasUI || typeof ui.setStatus !== "function") return;

		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const sandboxProblem =
			sandboxState.kind === "disabled" || sandboxState.kind === "unavailable" || sandboxState.kind === "failed"
				? sandboxState.reason
				: undefined;
		let text = formatPermissionStatus({ mode: policy.mode, sandboxProblem, parserReady: treeSitterReady });
		try {
			text = ui.theme.fg("accent", text);
		} catch {
			// Theme is unavailable outside interactive mode; keep the plain text.
		}
		ui.setStatus(STATUS_KEY, text);
	}

	/**
	 * Notifies other extensions that the effective policy changed. Best effort: the event bus is
	 * optional and a subscriber must never be able to affect a permission decision.
	 */
	function publishPolicyChange(ctx: ExtensionContext, reason: string) {
		if (!pi.events || typeof pi.events.emit !== "function") return;
		try {
			const policy = activePolicy(configWithModeOverride(), agentName, profileName);
			pi.events.emit(PERMISSIONS_POLICY_CHANGED_EVENT, {
				reason,
				cwd: ctx.cwd,
				agentName,
				profileName,
				mode: policy.mode,
				externalPath: policy.externalPath,
				ruleCount: policy.rules.length,
				sandbox: sandboxState.kind,
				projectConfig: config.projectConfig ?? "never",
			});
		} catch {
			// Publishing is advisory only.
		}
	}

	const reload = (ctx: ExtensionContext) => {
		config = loadConfig(ctx.cwd, {
			onWarning: (message) => warnPermissionIssue(ctx, message),
			projectTrusted: isProjectTrusted(ctx),
		});
		agentName = detectAgentName(pi);
		profileName = detectProfileName(pi);
		approvalsSettings = getApprovalsSettings(config);
		loadApprovals(ctx);
		publishPolicyChange(ctx, "reload");
	};

	const createPathApproval = (
		toolName: PermissionToolName,
		scopeValue: string,
		projectRoot: string,
	): ApprovalRecord => ({
		tool: toolName,
		scopeType: "path-prefix",
		scopeValue,
		projectRoot: approvalsSettings.scopeByProject ? projectRoot : undefined,
		agentName: approvalsSettings.scopeByAgent ? agentName : undefined,
		createdAt: Date.now(),
	});

	const addSessionPathApprovals = (toolName: PermissionToolName, scopeValues: string[], projectRoot: string) => {
		sessionPathApprovals.push(
			...dedupeStrings(scopeValues).map((scopeValue) => createPathApproval(toolName, scopeValue, projectRoot)),
		);
		persistSessionState();
	};

	const savePathApprovals = (
		toolName: PermissionToolName,
		scopeValues: string[],
		projectRoot: string,
		ctx: ExtensionContext,
	): boolean => {
		const previousApprovals = persistentApprovals;
		persistentApprovals = dedupeApprovals([
			...persistentApprovals,
			...dedupeStrings(scopeValues).map((scopeValue) => createPathApproval(toolName, scopeValue, projectRoot)),
		]);
		if (saveApprovals(ctx)) return true;
		persistentApprovals = previousApprovals;
		return false;
	};

	async function resetSandboxRuntime(ctx?: ExtensionContext, reason?: string) {
		if (!sandboxRuntime) return;
		try {
			await sandboxRuntime.reset();
		} catch (err) {
			if (ctx) {
				const suffix = reason ? ` ${reason}` : "";
				warnPermissionIssue(
					ctx,
					`Sandbox reset failed${suffix}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	function buildSandboxExecution(ctx: ExtensionContext): SandboxExecution {
		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const tmpDirBase = getEffectiveSandboxTmpDir(ctx.cwd, config.sandbox);
		const tmpDirMode = getSandboxTmpDirMode(config.sandbox);
		let effectiveTmpDir = tmpDirBase;
		try {
			fs.mkdirSync(tmpDirBase, { recursive: true });
			if (tmpDirMode === "session") {
				if (!sandboxTmpDir || !sandboxTmpDirEphemeral) {
					sandboxTmpDir = fs.mkdtempSync(path.join(tmpDirBase, "session-"));
					sandboxTmpDirEphemeral = true;
				}
				effectiveTmpDir = sandboxTmpDir;
			} else {
				sandboxTmpDir = tmpDirBase;
				sandboxTmpDirEphemeral = false;
				effectiveTmpDir = tmpDirBase;
			}
		} catch {
			// best-effort; sandbox init will fail later if unusable
			effectiveTmpDir = tmpDirBase;
			sandboxTmpDir = effectiveTmpDir;
			sandboxTmpDirEphemeral = false;
		}
		const compiled = compileSandboxConfig(policy, ctx.cwd, config.sandbox, effectiveTmpDir);
		return {
			cwd: ctx.cwd,
			policyMode: policy.mode,
			enabled: compiled.enabled,
			config: compiled.config,
			configKey: JSON.stringify(compiled.config),
			reason: compiled.reason,
			tmpDir: effectiveTmpDir,
			env: config.sandbox?.env,
			warnings: compiled.warnings,
			fallbackMode: sandboxFallbackModeForPolicy(policy.mode),
			bypassCommands: config.sandbox?.bypassCommands ?? [],
		};
	}

	async function initializeSandbox(ctx: ExtensionContext) {
		sandboxState = { kind: "inactive", reason: "inactive", fallbackMode: "normal" };
		clearSandboxEnv();

		const execution = buildSandboxExecution(ctx);
		if (ctx.hasUI && execution.warnings.length > 0) {
			ctx.ui.notify(execution.warnings.join("\n"), "warning");
		}

		if ((pi.getFlag("no-sandbox") as boolean) === true) {
			await resetSandboxRuntime(ctx, "after --no-sandbox");
			sandboxState = {
				kind: "disabled",
				reason: "disabled by --no-sandbox",
				fallbackMode: execution.fallbackMode,
				execution,
			};
			return;
		}

		if (sandboxDisabledForSession) {
			await resetSandboxRuntime(ctx, "after /permissions sandbox disable");
			sandboxState = {
				kind: "disabled",
				reason: "disabled by /permissions sandbox disable",
				fallbackMode: execution.fallbackMode,
				execution,
			};
			return;
		}

		if (!execution.enabled) {
			await resetSandboxRuntime(ctx, "after sandbox disabled by config");
			sandboxState = {
				kind: "disabled",
				reason: execution.reason,
				fallbackMode: execution.fallbackMode,
				execution,
			};
			return;
		}

		if (process.platform !== "darwin" && process.platform !== "linux") {
			await resetSandboxRuntime(ctx, "after unsupported platform detection");
			sandboxState = {
				kind: "unavailable",
				reason: `unsupported platform: ${process.platform}`,
				fallbackMode: execution.fallbackMode,
				execution,
			};
			return;
		}

		try {
			const mod = await import("@anthropic-ai/sandbox-runtime");
			if (!sandboxRuntime || sandboxRuntime.manager !== mod.SandboxManager) {
				sandboxRuntime = new SandboxRuntimeAdapter(mod.SandboxManager);
			}
		} catch {
			await resetSandboxRuntime(ctx, "after backend import failure");
			sandboxState = {
				kind: "unavailable",
				reason: "backend not installed",
				fallbackMode: execution.fallbackMode,
				execution,
			};
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Bash sandbox unavailable: install dependencies in ~/.pi/agent/extensions/permissions/",
					"warning",
				);
			}
			return;
		}

		try {
			if (!sandboxRuntime) throw new Error("Sandbox runtime unavailable after backend import");
			await sandboxRuntime.initialize(execution.config, execution.configKey, {
				onResetError: (err) =>
					warnPermissionIssue(
						ctx,
						`Sandbox reset failed before reinitializing: ${err instanceof Error ? err.message : String(err)}`,
					),
			});
			sandboxState = { kind: "active", reason: execution.reason, execution };
			setSandboxEnv(execution.reason, execution.tmpDir);
			if (ctx.hasUI) {
				ctx.ui.notify(`Bash sandbox active (${execution.reason})`, "info");
			}
		} catch (err) {
			await resetSandboxRuntime(ctx, "after failed initialization");
			sandboxState = {
				kind: "failed",
				reason: `init failed: ${err instanceof Error ? err.message : String(err)}`,
				fallbackMode: execution.fallbackMode,
				execution,
			};
			if (ctx.hasUI) {
				ctx.ui.notify(`Bash sandbox failed: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		}
	}

	async function disableSandboxForSession(ctx: ExtensionContext) {
		sandboxDisabledForSession = true;
		persistSessionState();
		if (sandboxState.kind === "active" && sandboxRuntime) {
			await resetSandboxRuntime(ctx, "while disabling");
		}

		const execution = buildSandboxExecution(ctx);
		sandboxState = {
			kind: "disabled",
			reason: "disabled by /permissions sandbox disable",
			fallbackMode: execution.fallbackMode,
			execution,
		};
		clearSandboxEnv();
		updatePermissionStatus(ctx);
		publishPolicyChange(ctx, "sandbox-disabled");
	}

	async function enableSandboxForSession(ctx: ExtensionContext) {
		sandboxDisabledForSession = false;
		persistSessionState();
		if (sandboxState.kind === "active" && sandboxRuntime) {
			await resetSandboxRuntime(ctx, "while re-enabling");
		}

		await initializeSandbox(ctx);
		updatePermissionStatus(ctx);
		publishPolicyChange(ctx, "sandbox-enabled");
	}

	function shellQuote(value: string): string {
		return `'${value.replace(/'/g, "'\\''")}'`;
	}

	type SandboxProbeResult = {
		ok: boolean;
		message: string;
		level: "info" | "warning" | "error";
		tmpDirOk?: boolean;
		cwdWriteExpected?: boolean;
		cwdWriteOk?: boolean;
	};

	type SandboxWriteProbeResult = {
		ok: boolean;
		message: string;
	};

	function throwIfAborted(signal: AbortSignal | undefined): void {
		if (signal?.aborted) throw new Error("aborted");
	}

	async function runSandboxWriteProbe(
		runtime: SandboxRuntimeAdapter,
		execution: SandboxExecution,
		targetPath: string,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<SandboxWriteProbeResult> {
		throwIfAborted(signal);
		const probePath = path.join(targetPath, `.pi-sandbox-write-probe-${process.pid}-${Date.now()}`);
		const quotedProbePath = shellQuote(probePath);
		const output: string[] = [];
		try {
			const result = await runtime.runCommand(execution, {
				command: `printf '%s\\n' probe > ${quotedProbePath} && test -f ${quotedProbePath} && rm -f ${quotedProbePath}`,
				cwd: ctx.cwd,
				timeout: 10,
				signal,
				onData: (chunk) => output.push(chunk.toString("utf8")),
			});
			if (result.exitCode === 0) return { ok: true, message: "passed" };

			const details = output.join("").trim();
			return {
				ok: false,
				message: `failed with exit code ${result.exitCode ?? "unknown"}${details ? `: ${details}` : ""}`,
			};
		} catch (err) {
			throwIfAborted(signal);
			return {
				ok: false,
				message: `failed: ${err instanceof Error ? err.message : String(err)}`,
			};
		} finally {
			try {
				fs.rmSync(probePath, { force: true });
			} catch {
				// ignore cleanup errors; the sandbox may have blocked creation
			}
		}
	}

	async function runSandboxProbe(
		ctx: ExtensionContext,
		execution: SandboxExecution | undefined = activeSandboxState()?.execution,
		runtime: SandboxRuntimeAdapter | undefined = sandboxRuntime,
		options: { includeCwdWrite?: boolean; signal?: AbortSignal } = {},
	): Promise<SandboxProbeResult> {
		throwIfAborted(options.signal);
		if (sandboxState.kind !== "active" || !runtime || !execution) {
			return {
				ok: false,
				message: `Bash sandbox probe skipped: sandbox is not active (${sandboxStatusText()})`,
				level: "warning",
			};
		}

		try {
			fs.mkdirSync(execution.tmpDir, { recursive: true });
		} catch (err) {
			return {
				ok: false,
				message: `Bash sandbox probe failed: cannot prepare TMPDIR ${execution.tmpDir}: ${err instanceof Error ? err.message : String(err)}`,
				level: "error",
				tmpDirOk: false,
			};
		}

		const tmpDirProbe = await runSandboxWriteProbe(runtime, execution, execution.tmpDir, ctx, options.signal);
		if (!tmpDirProbe.ok) {
			return {
				ok: false,
				message: `Bash sandbox probe failed: TMPDIR write check ${tmpDirProbe.message}`,
				level: "error",
				tmpDirOk: false,
			};
		}

		if (!options.includeCwdWrite) {
			return {
				ok: true,
				message: `Bash sandbox probe passed: TMPDIR writes are allowed in ${execution.tmpDir}`,
				level: "info",
				tmpDirOk: true,
			};
		}

		const policyAllowsCwdWrites = execution.policyMode !== "plan";
		const cwdWriteExpected = policyAllowsCwdWrites && isSandboxWriteAllowedForPath(execution.config, ctx.cwd);
		if (!cwdWriteExpected) {
			const reason = policyAllowsCwdWrites
				? "sandbox config does not allow writes"
				: "active policy does not allow writes";
			return {
				ok: true,
				message: `Bash sandbox probe passed: TMPDIR writes are allowed in ${execution.tmpDir}; workspace write check skipped because ${reason} in ${ctx.cwd}`,
				level: "info",
				tmpDirOk: true,
				cwdWriteExpected,
			};
		}

		const cwdProbe = await runSandboxWriteProbe(runtime, execution, ctx.cwd, ctx, options.signal);
		return {
			ok: cwdProbe.ok,
			message: cwdProbe.ok
				? `Bash sandbox probe passed: TMPDIR writes are allowed in ${execution.tmpDir}; workspace writes are allowed in ${ctx.cwd}`
				: `Bash sandbox probe failed: TMPDIR write check passed, but workspace write check ${cwdProbe.message}`,
			level: cwdProbe.ok ? "info" : "error",
			tmpDirOk: true,
			cwdWriteExpected,
			cwdWriteOk: cwdProbe.ok,
		};
	}

	async function probeSandbox(ctx: ExtensionContext, options: { includeCwdWrite?: boolean } = {}) {
		const result = await runSandboxProbe(ctx, undefined, undefined, options);
		ctx.ui.notify(result.message, result.level);
	}

	async function repairSandboxRuntime(
		ctx: ExtensionContext,
		options: { reloadConfig?: boolean; signal?: AbortSignal } = {},
	): Promise<SandboxProbeResult> {
		throwIfAborted(options.signal);
		if (options.reloadConfig) reload(ctx);
		await resetSandboxRuntime(ctx, "while repairing");
		throwIfAborted(options.signal);
		await initializeSandbox(ctx);
		return runSandboxProbe(ctx, undefined, undefined, { signal: options.signal });
	}

	async function repairSandbox(ctx: ExtensionContext) {
		const result = await repairSandboxRuntime(ctx, { reloadConfig: true });
		if (result.ok) {
			ctx.ui.notify(`Bash sandbox repair completed. ${result.message}`, "info");
			return;
		}
		ctx.ui.notify(`Bash sandbox repair did not restore a healthy sandbox. ${result.message}`, result.level);
	}

	ensureSandboxHealthyAfterIdle = async (
		ctx: ExtensionContext,
		execution: SandboxExecution,
		runtime: SandboxRuntimeAdapter,
		signal?: AbortSignal,
	) => {
		throwIfAborted(signal);
		if (sandboxState.kind !== "active") return;
		const now = Date.now();
		const idleMs = sandboxHealthMonitor.idleMs(now);
		if (!sandboxHealthMonitor.shouldProbe(now)) return;

		const probe = await runSandboxProbe(ctx, execution, runtime, { signal });
		if (probe.ok) return;

		ctx.ui.notify(
			`Bash sandbox health probe failed after ${Math.round(idleMs / 1000)}s idle; repairing sandbox runtime. ${probe.message}`,
			"warning",
		);
		const repair = await repairSandboxRuntime(ctx, { signal });
		if (repair.ok) {
			ctx.ui.notify(`Bash sandbox automatic repair completed. ${repair.message}`, "info");
			return;
		}

		throw new Error(`Bash sandbox automatic repair failed. ${repair.message}`);
	};

	pi.on("session_start", async (event, ctx) => {
		sandboxLifecycleGeneration++;
		sandboxHealthMonitor.reset();
		sandboxTmpDir = undefined;
		sandboxTmpDirEphemeral = false;
		reload(ctx);
		reconstructSessionState(ctx);
		applyPermissionModeFlag(ctx);
		treeSitterReady = await isTreeSitterAvailable();
		if (ctx.hasUI) {
			if (treeSitterReady) ctx.ui.notify("Shell parser active: tree-sitter", "info");
			else ctx.ui.notify("Shell parser unavailable: bash commands will require confirmation", "warning");
		}
		await initializeSandbox(ctx);
		updatePermissionStatus(ctx);
		if (event.reason === "resume" && modeOverride !== undefined) {
			ctx.ui.notify(`Restored session permission mode override: ${modeOverride}`, "info");
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		sandboxLifecycleGeneration++;
		pendingClassifierDecisions.clear();
		sandboxHealthMonitor.reset();
		reload(ctx);
		reconstructSessionState(ctx);
		applyPermissionModeFlag(ctx);
		await initializeSandbox(ctx);
		updatePermissionStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sandboxLifecycleGeneration++;
		for (const parentToolCallId of [...pendingClassifierDecisions.keys()]) {
			flushClassifierBatch(parentToolCallId);
		}
		const shouldResetSandbox = sandboxState.kind === "active" && sandboxRuntime !== undefined;
		sandboxState = { kind: "inactive", reason: "inactive", fallbackMode: "normal" };
		clearSandboxEnv();
		if (typeof ctx.ui.setStatus === "function") ctx.ui.setStatus(STATUS_KEY, undefined);
		if (shouldResetSandbox) {
			await resetSandboxRuntime();
		}
		if (sandboxTmpDirEphemeral && sandboxTmpDir) {
			try {
				fs.rmSync(sandboxTmpDir, { recursive: true, force: true });
			} catch {
				// ignore cleanup errors
			}
		}
		sandboxTmpDir = undefined;
		sandboxTmpDirEphemeral = false;
		sandboxDisabledForSession = false;
		sandboxHealthMonitor.reset();
	});

	pi.on("before_agent_start", (event, ctx) => {
		const active = activeSandboxState();
		if (!active) return;

		const hint = formatSandboxPromptHint(active.execution.config, {
			reason: active.reason,
			tmpDir: active.execution.tmpDir,
			cwd: ctx.cwd,
		});

		// Mutate the structured section instead of replacing the whole prompt, so Pi keeps
		// recording section-level transcript deltas and can cache unchanged sections.
		event.systemPromptOptions.sections.sandbox = hint;
		return undefined;
	});

	// ── Ask helper ────────────────────────────────────────────────────────────

	const allowOnceOption = "Allow once";
	const blockOption = "Block";
	const blockAndSteerOption = "Block and steer agent";

	async function promptForBlockReason(ctx: ExtensionContext): Promise<string | undefined> {
		const message = await ctx.ui.input("Reject permission request", "Optional: tell the agent what to do instead");
		return message?.trim() || undefined;
	}

	/** Adds a Bash approval for this session, or saves it, keeping the notifications per scope kind. */
	function saveBashApproval(
		scopeType: BashApprovalScope["scopeType"],
		scopeValue: string,
		permanent: boolean,
		projectRoot: string,
		ctx: ExtensionContext,
	): boolean {
		const detail =
			scopeType === "bash-prefix"
				? `bash-prefix:${scopeValue} (matches: ${scopeValue} *)`
				: `bash-exact:${scopeValue}`;
		if (!permanent) {
			sessionBashApprovals.push({
				tool: "bash",
				scopeType,
				scopeValue,
				projectRoot: approvalsSettings.scopeByProject ? projectRoot : undefined,
				agentName: approvalsSettings.scopeByAgent ? agentName : undefined,
				createdAt: Date.now(),
			});
			persistSessionState();
			ctx.ui.notify(`✓ Bash session rule added: ${detail}`, "info");
			return true;
		}

		const previousApprovals = persistentApprovals;
		persistentApprovals = dedupeApprovals([
			...persistentApprovals,
			{
				tool: "bash",
				scopeType,
				scopeValue,
				projectRoot: approvalsSettings.scopeByProject ? projectRoot : undefined,
				agentName: approvalsSettings.scopeByAgent ? agentName : undefined,
				createdAt: Date.now(),
			},
		]);
		if (!saveApprovals(ctx)) {
			persistentApprovals = previousApprovals;
			return false;
		}
		ctx.ui.notify(
			`✓ ${scopeType === "bash-prefix" ? "Bash prefix" : "Bash command"} saved permanently: ${detail}`,
			"info",
		);
		return true;
	}

	/** Opens the command in an editor so the user can widen or narrow the pattern being allowed. */
	async function promptForEditedBashApproval(
		ctx: ExtensionContext,
		approvalTarget: string,
		permanent: boolean,
	): Promise<BashApprovalScope | undefined> {
		const title = [
			permanent ? "Save a Bash approval permanently" : "Allow a Bash approval for this session",
			"",
			`Match one exact command, or end with " *" to allow a reusable prefix.`,
		].join("\n");

		let prefill = approvalTarget;
		while (true) {
			const edited = await ctx.ui.editor(title, prefill);
			if (edited === undefined || edited.trim() === "") return undefined;
			const parsed = parseEditedBashApproval(edited);
			if (parsed.ok) return parsed.approval;
			ctx.ui.notify(`⚠️  ${parsed.error}`, "warning");
			prefill = edited;
		}
	}

	async function resolveApprovalChoice(
		choice: string | undefined,
		allowChoices: readonly string[],
		ctx: ExtensionContext,
		reason = "Blocked by user",
	): Promise<PermissionDecision> {
		if (choice === blockAndSteerOption) {
			const steeringReason = await promptForBlockReason(ctx);
			return blockPermission(steeringReason ?? reason);
		}
		if (choice !== undefined && allowChoices.includes(choice)) return ALLOW_PERMISSION;
		return blockPermission(reason);
	}

	async function askPermission(
		toolName: PermissionToolName,
		input: PermissionToolInput,
		note: string | undefined,
		projectRoot: string,
		ctx: ExtensionContext,
		bashFocusCommand?: string,
		parsedFocusCommand?: ParsedCommand,
	): Promise<PermissionDecision> {
		if (!ctx.hasUI) {
			return blockPermission(
				`Requires confirmation for ${toolName} but no UI is available (profile: ${agentName})`,
			);
		}

		const target = getMatchTarget(toolName, input);

		const lines = [`Tool:    ${toolName}`];
		const detailLines: string[] = [];
		if (target) detailLines.push(`Details: ${target}`);
		if (note) detailLines.push(`Note:    ${note}`);
		if (detailLines.length > 0) lines.push(formatPermissionPreview(detailLines.join("\n")));
		lines.push(`Profile: ${agentName}`);

		if (toolName === "bash") {
			const command = getCommandInput(input) ?? "";
			const focusSegment = bashFocusCommand?.trim();
			const approvalTarget = focusSegment ?? command;
			// A reusable prefix only makes sense for a concrete unapproved segment. Complex commands
			// (loops, subshells) ask without one, and deriving a prefix from the whole command text
			// would offer e.g. `cd *`, which reads as "approve cd" and covers far more than intended.
			// Use tree-sitter arity-based prefix when available, fall back to simple first-word.
			const uniquePrefixCandidates = focusSegment
				? parsedFocusCommand
					? dedupeStrings([parsedFocusCommand.prefixTokens.join(" ")].filter(Boolean))
					: dedupeStrings([focusSegment.split(/\s+/)[0]].filter((value): value is string => Boolean(value)))
				: [];
			const segmentNote = `Unapproved shell segment: ${approvalTarget}`;
			const displayNote = note && note !== segmentNote ? note : undefined;

			const bashLines = [
				"Command:",
				indentPermissionPreview(formatPermissionPreview(command, { preserveEnd: true })),
			];
			if (approvalTarget !== command) {
				bashLines.push(
					"",
					"Unapproved segment:",
					indentPermissionPreview(formatPermissionPreview(approvalTarget, { preserveEnd: true })),
				);
			}
			if (displayNote) {
				bashLines.push("", "Note:", indentPermissionPreview(formatPermissionPreview(displayNote)));
			}

			const prefixSessionToValue = new Map<string, string>();
			const prefixPermanentToValue = new Map<string, string>();
			for (const candidate of uniquePrefixCandidates) {
				const prefix = `${candidate} *`;
				bashLines.push(
					"",
					"Reusable prefix:",
					indentPermissionPreview(
						formatPermissionPreview(prefix, { maxLines: 4, maxChars: 240, preserveEnd: true }),
					),
				);
				const optionValue = formatPrefixOptionValue(candidate);
				prefixSessionToValue.set(`Allow \`${optionValue}\` for this session`, candidate);
				prefixPermanentToValue.set(`Save \`${optionValue}\` permanently`, candidate);
			}
			bashLines.push("", `Profile: ${agentName}`);
			bashLines.push(
				"",
				`Editing tip: an edit option opens the command so you can allow your own pattern; end it with " *" to allow a prefix.`,
			);
			const prefixOptionToValue = new Map([...prefixSessionToValue, ...prefixPermanentToValue]);
			const allowExactLabel =
				approvalTarget === command
					? "Allow this exact command for this session"
					: "Allow this exact segment for this session";
			const saveExactLabel =
				approvalTarget === command
					? "Save this exact command permanently"
					: "Save this exact segment permanently";
			const editSessionLabel = "Edit command to allow for this session";
			const editPermanentLabel = "Edit command and save it permanently";
			const allowChoices = [
				allowOnceOption,
				allowExactLabel,
				saveExactLabel,
				...prefixSessionToValue.keys(),
				...prefixPermanentToValue.keys(),
				editSessionLabel,
				editPermanentLabel,
			];
			const options = [...allowChoices, blockAndSteerOption, blockOption];
			const choice = await ctx.ui.select(`⚠️  Permission required\n\n${bashLines.join("\n")}`, options);

			const decision = await resolveApprovalChoice(choice, allowChoices, ctx);
			if (decision.action === "block") return decision;

			if (choice === allowExactLabel) {
				saveBashApproval("bash-exact", approvalTarget, false, projectRoot, ctx);
			}

			if (choice === saveExactLabel) {
				saveBashApproval("bash-exact", approvalTarget, true, projectRoot, ctx);
			}

			const selectedPrefix = typeof choice === "string" ? prefixOptionToValue.get(choice) : undefined;
			if (selectedPrefix) {
				saveBashApproval(
					"bash-prefix",
					selectedPrefix,
					prefixPermanentToValue.has(choice as string),
					projectRoot,
					ctx,
				);
			}

			if (choice === editSessionLabel || choice === editPermanentLabel) {
				const permanent = choice === editPermanentLabel;
				const edited = await promptForEditedBashApproval(ctx, approvalTarget, permanent);
				if (!edited) {
					ctx.ui.notify("No Bash rule added: allowed for this call only", "info");
					return decision;
				}
				saveBashApproval(edited.scopeType, edited.scopeValue, permanent, projectRoot, ctx);
				const coversTarget =
					edited.scopeType === "bash-prefix"
						? bashPrefixMatchesCommand(edited.scopeValue, approvalTarget)
						: edited.scopeValue === approvalTarget;
				if (!coversTarget) {
					ctx.ui.notify(`⚠️  The saved rule does not match this command: ${approvalTarget}`, "warning");
				}
			}

			return decision;
		}

		const approvalTargets = isFilesystemToolName(toolName)
			? (() => {
					const rawPath = getPathInput(input);
					return rawPath ? getFilesystemApprovalTargets(rawPath, ctx.cwd) : undefined;
				})()
			: undefined;
		const allowTargetSessionLabel = approvalTargets
			? `Allow ${approvalTargets.targetKind} for this session (${approvalTargets.targetPath})`
			: undefined;
		const allowTargetPermanentLabel = approvalTargets
			? `Allow ${approvalTargets.targetKind} permanently (${approvalTargets.targetPath})`
			: undefined;
		const allowParentFolderSessionLabel = approvalTargets?.parentFolderPath
			? `Allow parent folder for this session (${approvalTargets.parentFolderPath})`
			: undefined;
		const allowParentFolderPermanentLabel = approvalTargets?.parentFolderPath
			? `Allow parent folder permanently (${approvalTargets.parentFolderPath})`
			: undefined;
		const allowGitRepoSessionLabel = approvalTargets?.gitRepoPath
			? `Allow git repo for this session (${approvalTargets.gitRepoPath})`
			: undefined;
		const allowGitRepoPermanentLabel = approvalTargets?.gitRepoPath
			? `Allow git repo permanently (${approvalTargets.gitRepoPath})`
			: undefined;

		const mcpScope = getMcpServerScope(toolName);
		const allowScope = mcpScope ?? toolName;
		const allowToolSessionLabel = mcpScope
			? `Allow MCP server for this session (${mcpScope})`
			: "Allow tool for this session";
		const allowToolPermanentLabel = mcpScope
			? `Allow MCP server permanently (${mcpScope})`
			: "Allow tool permanently";
		const allowLabel = mcpScope ? `MCP server ${mcpScope}` : toolName;

		const allowChoices = [
			allowOnceOption,
			allowToolSessionLabel,
			allowToolPermanentLabel,
			...(allowTargetSessionLabel ? [allowTargetSessionLabel] : []),
			...(allowTargetPermanentLabel ? [allowTargetPermanentLabel] : []),
			...(allowParentFolderSessionLabel ? [allowParentFolderSessionLabel] : []),
			...(allowParentFolderPermanentLabel ? [allowParentFolderPermanentLabel] : []),
			...(allowGitRepoSessionLabel ? [allowGitRepoSessionLabel] : []),
			...(allowGitRepoPermanentLabel ? [allowGitRepoPermanentLabel] : []),
		];
		const options = [...allowChoices, blockAndSteerOption, blockOption];

		const choice = await ctx.ui.select(`⚠️  Permission required\n\n${lines.join("\n")}`, options);

		const decision = await resolveApprovalChoice(choice, allowChoices, ctx);
		if (decision.action === "block") return decision;

		if (choice === allowToolSessionLabel) {
			sessionAllows.add(allowScope);
			persistSessionState();
			ctx.ui.notify(`✓ ${allowLabel} allowed for the rest of this session`, "info");
		}

		if (choice === allowToolPermanentLabel) {
			const previousApprovals = persistentApprovals;
			persistentApprovals = dedupeApprovals([
				...persistentApprovals,
				{
					tool: allowScope,
					scopeType: "tool",
					scopeValue: allowScope,
					projectRoot: approvalsSettings.scopeByProject ? projectRoot : undefined,
					agentName: approvalsSettings.scopeByAgent ? agentName : undefined,
					createdAt: Date.now(),
				},
			]);
			if (saveApprovals(ctx)) {
				ctx.ui.notify(`✓ ${allowLabel} allowed permanently`, "info");
			} else {
				persistentApprovals = previousApprovals;
			}
		}

		if (approvalTargets && choice === allowTargetSessionLabel) {
			addSessionPathApprovals(toolName, [approvalTargets.targetPath], projectRoot);
			ctx.ui.notify(
				`✓ ${approvalTargets.targetKind === "folder" ? "Folder" : "File"} approved for this session: ${approvalTargets.targetPath}`,
				"info",
			);
		}

		if (approvalTargets && choice === allowTargetPermanentLabel) {
			if (savePathApprovals(toolName, [approvalTargets.targetPath], projectRoot, ctx))
				ctx.ui.notify(
					`✓ ${approvalTargets.targetKind === "folder" ? "Folder" : "File"} approved permanently: ${approvalTargets.targetPath}`,
					"info",
				);
		}

		if (approvalTargets?.parentFolderPath && choice === allowParentFolderSessionLabel) {
			addSessionPathApprovals(toolName, [approvalTargets.parentFolderPath], projectRoot);
			ctx.ui.notify(`✓ Parent folder approved for this session: ${approvalTargets.parentFolderPath}`, "info");
		}

		if (approvalTargets?.parentFolderPath && choice === allowParentFolderPermanentLabel) {
			if (savePathApprovals(toolName, [approvalTargets.parentFolderPath], projectRoot, ctx))
				ctx.ui.notify(`✓ Parent folder approved permanently: ${approvalTargets.parentFolderPath}`, "info");
		}

		if (approvalTargets?.gitRepoPath && choice === allowGitRepoSessionLabel) {
			addSessionPathApprovals(toolName, [approvalTargets.gitRepoPath], projectRoot);
			ctx.ui.notify(`✓ Git repo approved for this session: ${approvalTargets.gitRepoPath}`, "info");
		}

		if (approvalTargets?.gitRepoPath && choice === allowGitRepoPermanentLabel) {
			if (savePathApprovals(toolName, [approvalTargets.gitRepoPath], projectRoot, ctx))
				ctx.ui.notify(`✓ Git repo approved permanently: ${approvalTargets.gitRepoPath}`, "info");
		}

		return decision;
	}

	// ── External path gate ────────────────────────────────────────────────────

	async function applyExternalPathPolicy(
		policy: "ask" | "block",
		toolName: PermissionToolName,
		input: PermissionToolInput,
		externalPaths: string[],
		projectRoot: string,
		ctx: ExtensionContext,
	): Promise<PermissionDecision> {
		if (policy === "block") {
			const preview = externalPaths[0] ?? getMatchTarget(toolName, input);
			const reason = `Path is outside the current project${preview ? `: ${preview}` : ""}`;
			if (ctx.hasUI) ctx.ui.notify(`🚫 ${reason}`, "warning");
			return blockPermission(reason);
		}

		if (!ctx.hasUI) {
			return blockPermission(
				`Path is outside the current project and no UI is available (profile: ${agentName})`,
			);
		}

		const shown = externalPaths.slice(0, 3);
		const more = externalPaths.length > shown.length ? `\n  ... +${externalPaths.length - shown.length} more` : "";
		const lines = [`Tool:    ${toolName}`, `Profile: ${agentName}`, "Paths:", ...shown.map((p) => `  ${p}`)];
		if (more) lines.push(more.trimStart());

		const approvalTargets =
			externalPaths.length === 1 && externalPaths[0] !== undefined
				? getFilesystemApprovalTargets(externalPaths[0], ctx.cwd)
				: undefined;
		const allowPathSessionLabel = approvalTargets
			? `Allow ${approvalTargets.targetKind} for this session (${approvalTargets.targetPath})`
			: "Allow path for this session";
		const allowPathPermanentLabel = approvalTargets
			? `Allow ${approvalTargets.targetKind} permanently (${approvalTargets.targetPath})`
			: "Allow path permanently";
		const allowParentFolderSessionLabel = approvalTargets?.parentFolderPath
			? `Allow parent folder for this session (${approvalTargets.parentFolderPath})`
			: undefined;
		const allowParentFolderPermanentLabel = approvalTargets?.parentFolderPath
			? `Allow parent folder permanently (${approvalTargets.parentFolderPath})`
			: undefined;
		const allowGitRepoSessionLabel = approvalTargets?.gitRepoPath
			? `Allow git repo for this session (${approvalTargets.gitRepoPath})`
			: undefined;
		const allowGitRepoPermanentLabel = approvalTargets?.gitRepoPath
			? `Allow git repo permanently (${approvalTargets.gitRepoPath})`
			: undefined;

		const allowChoices = [
			allowOnceOption,
			allowPathSessionLabel,
			allowPathPermanentLabel,
			...(allowParentFolderSessionLabel ? [allowParentFolderSessionLabel] : []),
			...(allowParentFolderPermanentLabel ? [allowParentFolderPermanentLabel] : []),
			...(allowGitRepoSessionLabel ? [allowGitRepoSessionLabel] : []),
			...(allowGitRepoPermanentLabel ? [allowGitRepoPermanentLabel] : []),
		];
		const choice = await ctx.ui.select(`⚠️  External path permission required\n\n${lines.join("\n")}`, [
			...allowChoices,
			blockAndSteerOption,
			blockOption,
		]);

		const decision = await resolveApprovalChoice(choice, allowChoices, ctx);
		if (decision.action === "block") return decision;

		if (choice === allowPathSessionLabel) {
			addSessionPathApprovals(
				toolName,
				approvalTargets ? [approvalTargets.targetPath] : externalPaths,
				projectRoot,
			);
			ctx.ui.notify(
				approvalTargets
					? `✓ ${approvalTargets.targetKind === "folder" ? "Folder" : "File"} approved for this session: ${approvalTargets.targetPath}`
					: `✓ Approved ${externalPaths.length} external path(s) for this session`,
				"info",
			);
		}

		if (
			choice === allowPathPermanentLabel &&
			savePathApprovals(
				toolName,
				approvalTargets ? [approvalTargets.targetPath] : externalPaths,
				projectRoot,
				ctx,
			)
		) {
			ctx.ui.notify(
				approvalTargets
					? `✓ ${approvalTargets.targetKind === "folder" ? "Folder" : "File"} approved permanently: ${approvalTargets.targetPath}`
					: `✓ Saved ${externalPaths.length} external path approval(s)`,
				"info",
			);
		}

		if (approvalTargets?.parentFolderPath && choice === allowParentFolderSessionLabel) {
			addSessionPathApprovals(toolName, [approvalTargets.parentFolderPath], projectRoot);
			ctx.ui.notify(`✓ Parent folder approved for this session: ${approvalTargets.parentFolderPath}`, "info");
		}

		if (approvalTargets?.parentFolderPath && choice === allowParentFolderPermanentLabel) {
			if (savePathApprovals(toolName, [approvalTargets.parentFolderPath], projectRoot, ctx))
				ctx.ui.notify(`✓ Parent folder approved permanently: ${approvalTargets.parentFolderPath}`, "info");
		}

		if (approvalTargets?.gitRepoPath && choice === allowGitRepoSessionLabel) {
			addSessionPathApprovals(toolName, [approvalTargets.gitRepoPath], projectRoot);
			ctx.ui.notify(`✓ Git repo approved for this session: ${approvalTargets.gitRepoPath}`, "info");
		}

		if (approvalTargets?.gitRepoPath && choice === allowGitRepoPermanentLabel) {
			if (savePathApprovals(toolName, [approvalTargets.gitRepoPath], projectRoot, ctx))
				ctx.ui.notify(`✓ Git repo approved permanently: ${approvalTargets.gitRepoPath}`, "info");
		}

		return decision;
	}

	// ── Auto mode classifier gate ─────────────────────────────────────────────
	// Only reached for rules that already resolved to "ask" — explicit "allow"/"block" rules and
	// existing approvals never go through the classifier.

	interface AutoApproveOutcome {
		approved: boolean;
		/** Why the classifier refused to auto-approve, surfaced in the prompt so the human sees it. */
		escalatedBy?: string;
		/** True when the classifier gave no answer, so the operator's onUnavailable rule applies. */
		failed?: boolean;
	}

	/**
	 * Returns a block result when the classifier gave no answer and the operator chose to deny in that
	 * case. A deny tells the agent to try a different approach. It does not tell the agent the call is
	 * unsafe, because nothing judged the call. A param run has no prompt, so a deny lets the turn
	 * continue on another route.
	 */
	function unavailableClassifierDecision(
		auto: AutoApproveOutcome,
		ctx: ExtensionContext,
	): PermissionDecision | undefined {
		if (!auto.failed) return undefined;
		if (getClassifierSettings(config).onUnavailable !== "deny") return undefined;
		const reason = `Auto mode has no classifier answer (${auto.escalatedBy ?? "no answer"}). The policy blocks calls it cannot judge. Try a different approach.`;
		if (ctx.hasUI) ctx.ui.notify(`🚫 ${reason}`, "warning");
		return blockPermission(reason);
	}

	/**
	 * Adds the classifier's finding to the human-facing note. Without this the prompt shows only the
	 * rule that asked ("Executes Python code") and the human never learns the decision came down to one
	 * dimension, which is the one thing the model knows and the operator does not.
	 */
	function withAutoModeReason(note: string | undefined, reason: string | undefined): string | undefined {
		if (!reason) return note;
		// A hard-escalate reason often repeats the rule's own wording; don't say it twice.
		if (note?.includes(reason)) return note;
		return note ? `${note} (auto mode: ${reason})` : `Auto mode: ${reason}`;
	}

	function recordClassifierDecision(decision: ClassifierDecision, parentToolCallId: string | undefined): void {
		if (!parentToolCallId) {
			pi.appendEntry(CLASSIFIER_DECISION_ENTRY, decision);
			return;
		}
		const batch = pendingClassifierDecisions.get(parentToolCallId);
		if (batch) batch.push(decision);
		else pendingClassifierDecisions.set(parentToolCallId, [decision]);
	}

	function flushClassifierBatch(parentToolCallId: string): void {
		const decisions = pendingClassifierDecisions.get(parentToolCallId);
		if (!decisions || decisions.length === 0) return;
		pendingClassifierDecisions.delete(parentToolCallId);
		pi.appendEntry(CLASSIFIER_DECISION_ENTRY, decisions.length === 1 ? decisions[0] : { decisions });
	}

	async function maybeAutoApprove(
		toolName: PermissionToolName,
		input: PermissionToolInput,
		rule: Rule,
		command: string | undefined,
		mode: PermissionMode,
		ctx: ExtensionContext,
		parsedCommand?: ParsedCommand,
		note?: string,
		parentToolCallId?: string,
	): Promise<AutoApproveOutcome> {
		if (mode !== "auto" || rule.autoReview === false) return { approved: false };
		const verdict = await classifyPermissionRequest({
			toolName,
			input,
			rule,
			command,
			parsedCommand,
			note,
			record: (decision) => recordClassifierDecision(decision, parentToolCallId),
			ctx,
			settings: getClassifierSettings(config),
		});
		if (verdict.decision !== "allow") {
			return { approved: false, escalatedBy: verdict.rationale, failed: verdict.failed === true };
		}
		// The decision entry draws the outcome in the transcript, so a notify would say it twice.
		return { approved: true };
	}

	async function checkBashPermission(
		command: string,
		input: PermissionToolInput,
		projectRoot: string,
		ctx: ExtensionContext,
		parentToolCallId?: string,
	): Promise<PermissionDecision> {
		const blockBashSegment = (rule: Rule): PermissionDecision => {
			const reason = rule.reason ?? `Blocked by permissions policy (profile: ${agentName})`;
			if (ctx.hasUI) ctx.ui.notify(`🚫 bash: ${reason}`, "warning");
			return blockPermission(reason);
		};
		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const bashApprovals = [...persistentApprovals, ...sessionBashApprovals];
		const isApprovedBashSegment = (candidate: string) =>
			approvalsCoverBash(bashApprovals, candidate, projectRoot, agentName, approvalsSettings);

		let parsedBash: ParsedBash | undefined;
		if (treeSitterReady) {
			try {
				parsedBash = await parseBashCommand(command);
			} catch {
				// tree-sitter failed; parsedBash stays undefined → whole-command ask below
			}
		}

		const fallbackMode = sandboxFallbackMode();
		if (fallbackMode === "block-all-bash") {
			return blockPermission(`Bash blocked: sandbox unavailable in ${policy.mode} mode`);
		}
		// Block rules are final: they are checked before any approval can short-circuit the
		// call, so an approval saved earlier never outlives a rule added later.
		if (parsedBash) {
			const blocked = getFirstBlockedParsedCommand(parsedBash, policy.rules);
			if (blocked) return blockBashSegment(blocked.rule);
		}
		// A saved approval only settles asks. It is checked after block rules, so an exact
		// approval cannot bypass a block rule added after it was saved.
		if (approvalsCoverBashCommand(bashApprovals, command, projectRoot, agentName, approvalsSettings)) {
			return ALLOW_PERMISSION;
		}
		if (fallbackMode === "ask-all-bash") {
			return askPermission(
				"bash",
				input,
				"Sandbox unavailable: confirmation required for all bash commands",
				projectRoot,
				ctx,
			);
		}
		// Tree-sitter unavailable or parsing failed: every bash decision in this extension is
		// made on parsed segments (safe-segment skipping, wrapper normalization, per-command
		// name checks). Without a parse there is no way to prove a command is safe, so fail
		// closed to a whole-command confirmation, like the ask-all-bash sandbox fallback.
		if (!parsedBash) {
			const rule = policy.rules.length > 0 ? matchRule(policy.rules, "bash", input) : undefined;
			if (rule?.action === "block") return blockBashSegment(rule);
			return askPermission(
				"bash",
				input,
				"Bash parser unavailable: confirmation required for all bash commands",
				projectRoot,
				ctx,
			);
		}

		// Env files resolve to ask, so the sandbox cannot enforce them. Recover the prompt for
		// literal env paths here; hard blocks still win, and a saved command approval covers it.
		const envPathHit = findBashEnvPathHit(parsedBash, ctx.cwd, policy.protectedResources);
		if (envPathHit?.action === "block") {
			if (ctx.hasUI) ctx.ui.notify(`🚫 bash: ${envPathHit.reason}`, "warning");
			return blockPermission(envPathHit.reason);
		}
		const commandApproved =
			isApprovedBashSegment(command) ||
			(parsedBash.commands.length > 0 &&
				parsedBash.commands.every((parsed) => isApprovedBashSegment(parsed.source)));
		const envPathPrompt = envPathHit?.action === "ask" && !commandApproved ? envPathHit.reason : undefined;
		const allowUnlessEnvPathPrompt = async (): Promise<PermissionDecision> =>
			envPathPrompt ? askPermission("bash", input, envPathPrompt, projectRoot, ctx) : ALLOW_PERMISSION;

		if (canAutoApproveParsedBash(parsedBash, policy.rules, isApprovedBashSegment)) {
			return allowUnlessEnvPathPrompt();
		}

		const getUnapprovedBashSegment = (): { segment?: string; parsed?: ParsedCommand } => {
			const unapproved = getFirstUnapprovedParsedCommand(parsedBash, policy.rules, isApprovedBashSegment);
			if (unapproved) return { segment: unapproved.source, parsed: unapproved };
			return {};
		};

		const rule = policy.rules.length > 0 ? matchRule(policy.rules, "bash", input) : undefined;
		if (!rule) {
			return allowUnlessEnvPathPrompt();
		}

		if (rule.action === "block") {
			return blockBashSegment(rule);
		}

		if (rule.action === "ask") {
			// canAutoApproveParsedBash already returned above; reaching here means at least one
			// segment is unapproved, so go straight to finding it.
			const { segment: unapprovedSegment, parsed: unapprovedParsed } = getUnapprovedBashSegment();
			const note =
				envPathPrompt ??
				rule.reason ??
				(unapprovedSegment ? `Unapproved shell segment: ${unapprovedSegment}` : undefined);
			const auto = envPathPrompt
				? { approved: false }
				: await maybeAutoApprove(
						"bash",
						input,
						rule,
						unapprovedSegment ?? command,
						policy.mode,
						ctx,
						unapprovedParsed,
						note,
						parentToolCallId,
					);
			if (auto.approved) return ALLOW_PERMISSION;
			const unavailable = unavailableClassifierDecision(auto, ctx);
			if (unavailable) return unavailable;
			return askPermission(
				"bash",
				input,
				withAutoModeReason(note, auto.escalatedBy),
				projectRoot,
				ctx,
				unapprovedSegment,
				unapprovedParsed,
			);
		}

		if (rule.action === "allow") {
			if (parsedBash.isComplex || !isAllParsedCommandsAllowed(parsedBash, policy.rules, isApprovedBashSegment)) {
				const { segment: unapprovedSegment, parsed: unapprovedParsed } = getUnapprovedBashSegment();
				const note = unapprovedSegment
					? `Unapproved shell segment: ${unapprovedSegment}`
					: parsedBash.isComplex
						? "Complex shell command: split it into separate calls, or move the loop into a script file"
						: undefined;
				if (note) {
					// `auto` keeps its classifier for the segments that escape the sandbox-wide allow.
					const auto = await maybeAutoApprove(
						"bash",
						input,
						rule,
						unapprovedSegment ?? command,
						policy.mode,
						ctx,
						unapprovedParsed,
						note,
						parentToolCallId,
					);
					if (auto.approved) return ALLOW_PERMISSION;
					const unavailable = unavailableClassifierDecision(auto, ctx);
					if (unavailable) return unavailable;
					return askPermission(
						"bash",
						input,
						withAutoModeReason(note, auto.escalatedBy),
						projectRoot,
						ctx,
						unapprovedSegment,
						unapprovedParsed,
					);
				}
			}
		}

		return allowUnlessEnvPathPrompt();
	}

	function blockedUserBashResult(reason: string): UserBashEventResult {
		return {
			result: {
				output: `Blocked by permissions: ${reason}\n`,
				exitCode: 1,
				cancelled: false,
				truncated: false,
			},
		};
	}

	async function getUserBashOperations(ctx: ExtensionContext): Promise<BashOperations | undefined> {
		let active = activeSandboxState();
		if (!active || active.execution.cwd !== ctx.cwd) {
			await initializeSandbox(ctx);
			active = activeSandboxState();
		}
		if (!active || !sandboxRuntime) return undefined;

		return {
			exec: async (command, cwd, options) => {
				const healthRuntime = sandboxRuntime;
				const healthExecution = active?.execution;
				if (!healthRuntime || !healthExecution) {
					throw new Error(
						"Bash sandbox changed or became unavailable before command execution; blocked local fallback",
					);
				}
				const bypassMatch = await sandboxBypassMatch(command, healthExecution);
				if (bypassMatch) {
					notifySandboxBypass(ctx, bypassMatch);
					return createLocalBashOperations().exec(command, cwd, options);
				}
				const lifecycleGeneration = sandboxLifecycleGeneration;
				return runSandboxedCommandAfterHealthCheck({
					healthMonitor: sandboxHealthMonitor,
					ensureHealthy: (signal) =>
						ensureSandboxHealthyAfterIdle(ctx, healthExecution, healthRuntime, signal),
					signal: options.signal,
					execute: () => {
						const currentActive = activeSandboxState();
						const currentRuntime = sandboxRuntime;
						if (!currentActive || !currentRuntime || sandboxLifecycleGeneration !== lifecycleGeneration) {
							throw new Error(
								"Bash sandbox changed or became unavailable before command execution; blocked local fallback",
							);
						}
						return currentRuntime.createBashOperations(currentActive.execution).exec(command, cwd, options);
					},
				});
			},
		};
	}

	/** Tools whose inputs the policy already understands, so annotations add nothing. */
	function isKnownPolicyTool(toolName: PermissionToolName): boolean {
		return KNOWN_POLICY_TOOL_NAMES.has(toolName);
	}

	function toolAnnotations(toolName: string): ToolAnnotations | undefined {
		if (typeof pi.getAllTools !== "function") return undefined;
		try {
			return pi.getAllTools().find((tool) => tool.name === toolName)?.annotations;
		} catch {
			return undefined;
		}
	}

	/**
	 * Mirrors the MCP annotation defaults: a tool is not read-only unless it declares otherwise,
	 * and may be destructive or reach an open world. A declared read-only tool never prompts here.
	 */
	function annotationRiskReason(
		annotations: ToolAnnotations | undefined,
		askWhenUnannotated: boolean,
	): string | undefined {
		if (!annotations) return askWhenUnannotated ? "declares no tool annotations" : undefined;
		if (annotations.destructiveHint === true) return "declares destructiveHint";
		if (annotations.readOnlyHint !== true && (annotations.openWorldHint ?? true)) {
			return "is not read-only and may reach an open world";
		}
		return undefined;
	}

	/**
	 * Registered tools that take a path but fall outside the built-in filesystem tool names, for
	 * example tools another extension added. The external-path policy cannot see them, so they are
	 * reported by `/permissions verbose` instead of being confirmed silently.
	 */
	function unclassifiedPathTools(): string[] {
		if (typeof pi.getAllTools !== "function") return [];
		let tools: ToolInfo[];
		try {
			tools = pi.getAllTools();
		} catch {
			return [];
		}

		const found: string[] = [];
		for (const tool of tools) {
			if (KNOWN_POLICY_TOOL_NAMES.has(tool.name) || isMcpToolName(tool.name)) continue;
			const properties = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
			if (properties && ("path" in properties || "file_path" in properties)) found.push(tool.name);
		}
		return found;
	}

	async function checkToolPermission(
		toolName: PermissionToolName,
		input: PermissionToolInput,
		projectRoot: string,
		ctx: ExtensionContext,
		parentToolCallId?: string,
	): Promise<PermissionDecision> {
		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const annotationPolicy = getAnnotationPolicy(config);

		if (toolName === "bash") {
			return checkBashPermission(getCommandInput(input) ?? "", input, projectRoot, ctx, parentToolCallId);
		} else if (isSessionAllowed(toolName)) {
			return ALLOW_PERMISSION;
		} else if (approvalsCoverTool(persistentApprovals, toolName, projectRoot, agentName, approvalsSettings)) {
			return ALLOW_PERMISSION;
		}

		const readExemptionPath = toolName === "read" ? getPathInput(input) : undefined;
		// Workspace read exceptions only ever drop protected-resource read blocks; user rules and
		// protected writes still apply.
		const rules =
			readExemptionPath !== undefined &&
			isWorkspaceReadExempt(readExemptionPath, ctx.cwd, policy.protectedResources.workspaceRead)
				? policy.rules.filter((candidate) => candidate.protectedAccess !== "read")
				: policy.rules;
		let rule = rules.length > 0 ? matchRule(rules, toolName, input) : undefined;
		// Protected asks are prepended invariants, but they resolve to a prompt rather than a block.
		// A later block rule (plan mode, profile policy, user catch-all) must still win; a later
		// allow or ask does not remove the prompt.
		if (rule?.action === "ask" && rule.protectedAccess !== undefined) {
			const override = matchRule(rules.slice(rules.indexOf(rule) + 1), toolName, input);
			if (override?.action === "block") rule = override;
		}

		if (rule) {
			if (rule.action === "block") {
				const reason = rule.reason ?? `Blocked by permissions policy (profile: ${agentName})`;
				if (ctx.hasUI) ctx.ui.notify(`🚫 ${toolName}: ${reason}`, "warning");
				return blockPermission(reason);
			}

			if (rule.action === "ask") {
				// A protected read or write outside the workspace never overrides a hard external-path
				// policy. The approval grants the protected file, not access outside the project.
				if (rule.protectedAccess !== undefined && policy.externalPath === "block") {
					const externalPaths = getExternalToolPaths(toolName, input, ctx);
					if (externalPaths.length > 0) {
						return applyExternalPathPolicy("block", toolName, input, externalPaths, projectRoot, ctx);
					}
				}
				// For filesystem tools, check if an existing folder/path approval already covers this path
				if (isFilesystemToolName(toolName)) {
					const rawPath = getPathInput(input);
					if (rawPath) {
						const canonPath = canonicalizePathToken(rawPath, ctx.cwd);
						const effectiveApprovals = [...persistentApprovals, ...sessionPathApprovals];
						if (
							approvalsCoverPaths(
								effectiveApprovals,
								toolName,
								[canonPath],
								projectRoot,
								agentName,
								approvalsSettings,
							)
						) {
							return ALLOW_PERMISSION;
						}
					}
				}
				const auto = await maybeAutoApprove(
					toolName,
					input,
					rule,
					undefined,
					policy.mode,
					ctx,
					undefined,
					undefined,
					parentToolCallId,
				);
				if (auto.approved) return ALLOW_PERMISSION;
				const unavailable = unavailableClassifierDecision(auto, ctx);
				if (unavailable) return unavailable;
				return askPermission(
					toolName,
					input,
					withAutoModeReason(rule.reason, auto.escalatedBy),
					projectRoot,
					ctx,
				);
			}

			// action === "allow": still check external path unless opted out
			if (rule.action === "allow") {
				const epa = rule.externalPathAction ?? "inherit";
				if (epa === "allow") return ALLOW_PERMISSION; // explicit bypass

				const externalPolicy = epa === "inherit" ? policy.externalPath : epa;
				const externalPaths = externalPolicy === "allow" ? [] : getExternalToolPaths(toolName, input, ctx);
				if (externalPolicy !== "allow" && externalPaths.length > 0) {
					const effectiveApprovals = [...persistentApprovals, ...sessionPathApprovals];
					if (
						!approvalsCoverPaths(
							effectiveApprovals,
							toolName,
							externalPaths,
							projectRoot,
							agentName,
							approvalsSettings,
						)
					) {
						return applyExternalPathPolicy(
							externalPolicy,
							toolName,
							input,
							externalPaths,
							projectRoot,
							ctx,
						);
					}
				}
				return ALLOW_PERMISSION;
			}
		}

		// No rule matched: check external path policy
		if (policy.externalPath !== "allow") {
			const externalPaths = getExternalToolPaths(toolName, input, ctx);
			if (externalPaths.length > 0) {
				const effectiveApprovals = [...persistentApprovals, ...sessionPathApprovals];
				if (
					!approvalsCoverPaths(
						effectiveApprovals,
						toolName,
						externalPaths,
						projectRoot,
						agentName,
						approvalsSettings,
					)
				) {
					return applyExternalPathPolicy(
						policy.externalPath,
						toolName,
						input,
						externalPaths,
						projectRoot,
						ctx,
					);
				}
			}
		}

		// No rule classifies this tool. Its own annotations are the last risk signal available, and
		// they cover tools registered by other extensions and by MCP servers.
		if (annotationPolicy.enabled && !isKnownPolicyTool(toolName)) {
			const reason = annotationRiskReason(toolAnnotations(toolName), annotationPolicy.askWhenUnannotated);
			if (reason) {
				const syntheticRule: Rule = { tool: toolName, action: "ask", reason: `Unclassified tool ${reason}` };
				const auto = await maybeAutoApprove(
					toolName,
					input,
					syntheticRule,
					undefined,
					policy.mode,
					ctx,
					undefined,
					undefined,
					parentToolCallId,
				);
				if (auto.approved) return ALLOW_PERMISSION;
				const unavailable = unavailableClassifierDecision(auto, ctx);
				if (unavailable) return unavailable;
				return askPermission(
					toolName,
					input,
					withAutoModeReason(syntheticRule.reason, auto.escalatedBy),
					projectRoot,
					ctx,
				);
			}
		}

		return ALLOW_PERMISSION;
	}

	// ── Main gate ─────────────────────────────────────────────────────────────

	pi.on("user_bash", async (event, ctx) => {
		applyMcpEnvironment(ctx.cwd, ctx.sessionManager?.getSessionId?.());
		agentName = detectAgentName(pi);
		profileName = detectProfileName(pi);
		const input: PermissionToolInput = { command: event.command };
		const projectRoot = canonicalizePath(ctx.cwd);
		const decision = await checkBashPermission(event.command, input, projectRoot, ctx);
		if (decision.action === "block") return blockedUserBashResult(decision.reason);
		const operations = await getUserBashOperations(ctx);
		return operations ? { operations } : undefined;
	});

	pi.on("tool_call", async (event, ctx) => {
		agentName = detectAgentName(pi);
		profileName = detectProfileName(pi);
		// `isToolCallEventType` narrows the input for built-in tools; direct `event.toolName`
		// comparisons do not narrow because CustomToolCallEvent.toolName is `string`.
		const input: PermissionToolInput = isToolCallEventType("bash", event)
			? { command: event.input.command }
			: asPermissionToolInput(event.input);
		const toolName: PermissionToolName = event.toolName;
		const projectRoot = canonicalizePath(ctx.cwd);
		const decision = await checkToolPermission(toolName, input, projectRoot, ctx, event.parentToolCallId);
		return toToolCallResult(decision);
	});

	pi.on("tool_execution_end", (event) => {
		flushClassifierBatch(event.toolCallId);
	});

	pi.on("resources_discover", () => {
		const skillPath = path.join(EXTENSION_DIR, "SKILL.md");
		return fs.existsSync(skillPath) ? { skillPaths: [skillPath] } : undefined;
	});

	pi.on("mcp_servers_change", (event, ctx) => {
		if (!ctx.hasUI) return;
		const servers = event.servers.length;
		const uncovered = unclassifiedPathTools();
		ctx.ui.notify(
			`Permissions: MCP configuration changed (${servers} registered server${servers === 1 ? "" : "s"}). MCP tool calls require confirmation unless a rule, an approval, or a readOnlyHint allows them.${uncovered.length > 0 ? ` ${uncovered.length} registered path tool(s) also fall outside built-in path handling.` : ""}`,
			"info",
		);
	});

	// ── /permissions command ──────────────────────────────────────────────────

	pi.registerCommand("permissions", {
		description: "Show permission summary and subcommands (/permissions help)",
		getArgumentCompletions: (prefix) => PERMISSIONS_COMPLETIONS.filter((s) => s.value.startsWith(prefix.trim())),
		handler: async (args, ctx) => {
			agentName = detectAgentName(pi);
			profileName = detectProfileName(pi);
			const normalizedArgs = (args || "").trim().toLowerCase().replace(/\s+/g, " ");
			const [subcommand = "", ...subcommandRest] = normalizedArgs ? normalizedArgs.split(" ") : [""];
			const subcommandArgs = subcommandRest.join(" ");

			if (subcommand === "help") {
				ctx.ui.notify(
					`Usage: /permissions [verbose|approvals|reset [session|saved|project|agent|all]|mode [${PERMISSION_MODES.join("|")}|default]|sandbox [status|probe [workspace]|repair|enable|disable]]`,
					"info",
				);
				return;
			}

			if (subcommand === "approvals" || subcommand === "approval") {
				await showPermissionApprovals(ctx);
				return;
			}

			if (subcommand === "reset") {
				resetPermissions(subcommandArgs, ctx);
				return;
			}

			if (subcommand === "mode") {
				handlePermissionsModeCommand(subcommandArgs, ctx);
				return;
			}

			if (normalizedArgs === "sandbox disable" || normalizedArgs === "sandbox off") {
				await disableSandboxForSession(ctx);
				ctx.ui.notify(
					`Bash sandbox disabled for this session; bash exec mode: ${sandboxBashExecutionMode()}`,
					"warning",
				);
				return;
			}

			if (normalizedArgs === "sandbox enable" || normalizedArgs === "sandbox on") {
				await enableSandboxForSession(ctx);
				const sandboxActive = sandboxState.kind === "active";
				ctx.ui.notify(
					`Bash sandbox: ${sandboxStatusText()}; bash exec mode: ${sandboxBashExecutionMode()}`,
					sandboxActive ? "info" : "warning",
				);
				return;
			}

			if (subcommand === "sandbox" && subcommandRest[0] === "probe") {
				const probeScope = subcommandRest[1] ?? "";
				if (probeScope === "") {
					await probeSandbox(ctx);
					return;
				}
				if (["workspace", "cwd", "write", "all"].includes(probeScope)) {
					await probeSandbox(ctx, { includeCwdWrite: true });
					return;
				}
				ctx.ui.notify("Usage: /permissions sandbox probe [workspace]", "warning");
				return;
			}

			if (normalizedArgs === "sandbox repair") {
				await repairSandbox(ctx);
				return;
			}

			if (normalizedArgs === "sandbox" || normalizedArgs === "sandbox status") {
				ctx.ui.notify(
					`Bash sandbox: ${sandboxStatusText()}; bash exec mode: ${sandboxBashExecutionMode()}`,
					"info",
				);
				return;
			}

			const policy = activePolicy(configWithModeOverride(), agentName, profileName);
			const rules = policy.rules;
			const externalPath = policy.externalPath;
			const mode = policy.mode;
			const protectedResources = policy.protectedResources;
			const profileLabel = profileName
				? `${agentName} / ${profileName}`
				: agentName === "default"
					? "default"
					: agentName;
			const agentOverride = agentName !== "default" ? config.agents?.[agentName] : undefined;
			const hasAgentOverride = agentOverride !== undefined;
			const isFullOverride = agentOverride?.inherit === false;
			const sandboxActive = sandboxState.kind === "active";
			const sandboxStatus = sandboxStatusText();
			const bashExecutionMode = sandboxBashExecutionMode();
			const sandboxConfig = sandboxPromptConfig();
			const shellParserStatus = treeSitterReady ? "tree-sitter (active)" : "unavailable (ask-all bash)";
			const uncoveredPathTools = unclassifiedPathTools();
			const verbose = /^(verbose|full|debug|all)$/i.test((args || "").trim());
			const sessionApprovalCount = sessionPathApprovals.length + sessionBashApprovals.length;
			const actionCounts = {
				allow: rules.filter((r) => r.action === "allow").length,
				ask: rules.filter((r) => r.action === "ask").length,
				block: rules.filter((r) => r.action === "block").length,
			};
			const toolCounts = new Map<string, number>();
			for (const rule of rules) toolCounts.set(rule.tool, (toolCounts.get(rule.tool) ?? 0) + 1);
			const topTools = [...toolCounts.entries()]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, 6)
				.map(([tool, count]) => `${tool}:${count}`)
				.join(", ");
			const sampleRules = rules
				.slice(0, 5)
				.map((r) => `[${r.action}] ${r.tool}${r.match ? ` ${formatRuleMatch(r)}` : ""}`);

			if (!ctx.hasUI) {
				ctx.ui.notify(
					verbose
						? `Permissions (${profileLabel}): mode=${mode}, rules=${rules.length} (allow=${actionCounts.allow} ask=${actionCounts.ask} block=${actionCounts.block}), externalPath=${externalPath}, sandbox=${sandboxStatus}, bashMode=${bashExecutionMode}, shellParser=${shellParserStatus}, protected=read:${protectedResources.denyRead.length}/write:${protectedResources.denyWrite.length}, approvals=${sessionApprovalCount} session/${persistentApprovals.length} saved, unclassifiedPathTools=${uncoveredPathTools.join(", ") || "none"}, sampleRules=${sampleRules.join("; ") || "none"}`
						: `Permissions (${profileLabel}): mode=${mode}, externalPath=${externalPath}, sandbox=${sandboxStatus}, bashMode=${bashExecutionMode}, shellParser=${shellParserStatus}, rules=${rules.length} (allow=${actionCounts.allow} ask=${actionCounts.ask} block=${actionCounts.block}), approvals=${sessionApprovalCount} session/${persistentApprovals.length} saved`,
					"info",
				);
				return;
			}

			await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
				const lines: string[] = [];
				const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - s.length));

				lines.push("");
				lines.push(
					`  ${theme.fg("accent", "Permissions")}  ${theme.fg("muted", "profile: ")}${theme.fg("toolTitle", profileLabel)}` +
						(hasAgentOverride ? theme.fg("dim", isFullOverride ? " (override)" : " (+ defaults)") : ""),
				);

				if (!verbose) {
					const epColor = externalPath === "block" ? "error" : externalPath === "ask" ? "warning" : "dim";
					lines.push("");
					lines.push(`  ${theme.fg("muted", "Mode:         ")}${theme.fg("accent", mode)}`);
					lines.push(
						`  ${theme.fg("muted", "External path:")}${theme.fg(epColor, ` ${externalPath}`)}${theme.fg("dim", " (structured tools)")}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Bash sandbox: ")}${theme.fg(sandboxActive ? "success" : "dim", sandboxStatus)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Bash exec:    ")}${theme.fg(sandboxActive ? "success" : "warning", bashExecutionMode)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Shell parser: ")}${theme.fg(treeSitterReady ? "success" : "warning", shellParserStatus)}${!treeSitterReady ? theme.fg("dim", ": bash commands require confirmation") : ""}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Approvals:    ")}${theme.fg("warning", `${sessionApprovalCount} session`)}${theme.fg("dim", ", ")}${theme.fg("accent", `${persistentApprovals.length} saved`)}`,
					);
					if (sessionAllows.size > 0) {
						lines.push(
							`  ${theme.fg("muted", "Session tools:")}${theme.fg("dim", ` ${[...sessionAllows].join(", ")}`)}`,
						);
					}
					lines.push("");
					lines.push(
						`  ${theme.fg("muted", "Rules:        ")}${theme.fg("text", `${rules.length} total`)} ${theme.fg("success", `allow=${actionCounts.allow}`)} ${theme.fg("warning", `ask=${actionCounts.ask}`)} ${theme.fg("error", `block=${actionCounts.block}`)}`,
					);
					if (topTools) lines.push(`  ${theme.fg("muted", "Top tools:    ")}${theme.fg("dim", topTools)}`);
					const firstSampleRule = sampleRules[0];
					if (firstSampleRule !== undefined) {
						lines.push(`  ${theme.fg("muted", "Examples:     ")}${theme.fg("dim", firstSampleRule)}`);
						for (const sample of sampleRules.slice(1)) {
							lines.push(`  ${theme.fg("dim", "              ")}${theme.fg("dim", sample)}`);
						}
					}
					lines.push("");
					lines.push(
						`  ${theme.fg("muted", "Protected:    ")}${theme.fg("warning", `read=${protectedResources.denyRead.length} write=${protectedResources.denyWrite.length}`)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "More:         ")}${theme.fg("dim", "/permissions verbose  •  /permissions approvals  •  /permissions reset  •  /permissions sandbox probe|repair|enable|disable")}`,
					);
					lines.push("");
					lines.push(`  ${theme.fg("dim", "Press Escape to close")}`);
					lines.push("");
				} else {
					// Verbose view (previous detailed output)
					if (sessionAllows.size > 0) {
						lines.push("");
						lines.push(
							`  ${theme.fg("warning", "Session tool allows:")} ${theme.fg("dim", [...sessionAllows].join(", "))}`,
						);
					}
					if (sessionBashApprovals.length > 0) {
						lines.push("");
						lines.push(
							`  ${theme.fg("warning", "Session bash approvals:")} ${theme.fg("dim", `${sessionBashApprovals.length}`)}`,
						);
					}

					if (sessionPathApprovals.length > 0 || persistentApprovals.length > 0) {
						lines.push("");
						lines.push(
							`  ${theme.fg("muted", "Path approvals:   ")}` +
								`${theme.fg("warning", `${sessionPathApprovals.length} session`)}` +
								`${theme.fg("dim", ", ")}` +
								`${theme.fg("accent", `${persistentApprovals.length} saved`)}`,
						);
						for (const approval of persistentApprovals.slice(0, 5)) {
							const scope = formatApprovalScope(approval);
							const scopeSuffix = [
								approval.projectRoot ? `project=${approval.projectRoot}` : undefined,
								approval.agentName ? `agent=${approval.agentName}` : undefined,
							]
								.filter(Boolean)
								.join(" ");
							lines.push(
								`  ${theme.fg("dim", "  ↳ ")}${theme.fg("muted", approval.tool)} ${theme.fg("dim", scope)}${scopeSuffix ? " " + theme.fg("muted", `[${scopeSuffix}]`) : ""}`,
							);
						}
						if (persistentApprovals.length > 5) {
							lines.push(
								`  ${theme.fg("dim", `  ... ${persistentApprovals.length - 5} more saved approvals`)}`,
							);
						}
					}

					lines.push("");
					lines.push(`  ${theme.fg("muted", "Mode:           ")}${theme.fg("accent", mode)}`);
					const epColor = externalPath === "block" ? "error" : externalPath === "ask" ? "warning" : "dim";
					lines.push(
						`  ${theme.fg("muted", "External path:  ")}${theme.fg(epColor, externalPath)}${theme.fg("dim", " (structured tools)")}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Bash sandbox:   ")}${theme.fg(sandboxActive ? "success" : "dim", sandboxStatus)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Bash exec mode: ")}${theme.fg(sandboxActive ? "success" : "warning", bashExecutionMode)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Shell parser:   ")}${theme.fg(treeSitterReady ? "success" : "warning", shellParserStatus)}${!treeSitterReady ? theme.fg("dim", ": bash commands require confirmation") : ""}`,
					);
					if (uncoveredPathTools.length > 0) {
						lines.push(
							`  ${theme.fg("muted", "Unclassified:  ")}${theme.fg("warning", `${uncoveredPathTools.length} path tool(s)`)}${theme.fg("dim", `: ${uncoveredPathTools.slice(0, 6).join(", ")}`)}`,
						);
					}
					lines.push(
						`  ${theme.fg("muted", "Sandbox TMPDIR: ")}${theme.fg("dim", sandboxTmpDir ?? getEffectiveSandboxTmpDir(ctx.cwd, config.sandbox))}${theme.fg("dim", sandboxTmpDirEphemeral ? " (session)" : " (shared)")}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Protected read: ")}${theme.fg("warning", `${protectedResources.denyRead.length}`)}${theme.fg("dim", ` (${protectedResources.readAction})`)}`,
					);
					for (const pattern of protectedResources.denyRead.slice(0, 4))
						lines.push(`  ${theme.fg("dim", "  ↳ ")}${theme.fg("dim", pattern)}`);
					if (protectedResources.denyRead.length > 4)
						lines.push(`  ${theme.fg("dim", `  ... ${protectedResources.denyRead.length - 4} more`)}`);
					lines.push(
						`  ${theme.fg("muted", "Protected write:")}${theme.fg("warning", ` ${protectedResources.denyWrite.length}`)}${theme.fg("dim", ` (${protectedResources.writeAction})`)}`,
					);
					for (const pattern of protectedResources.denyWrite.slice(0, 4))
						lines.push(`  ${theme.fg("dim", "  ↳ ")}${theme.fg("dim", pattern)}`);
					if (protectedResources.denyWrite.length > 4)
						lines.push(`  ${theme.fg("dim", `  ... ${protectedResources.denyWrite.length - 4} more`)}`);
					if (protectedResources.workspaceRead.length > 0) {
						lines.push(
							`  ${theme.fg("muted", "Read exceptions:")} ${theme.fg("dim", protectedResources.workspaceRead.join(", "))}`,
						);
					}
					const pr = config.protectedResources ?? {};
					const builtinsState = (pr.enabled ?? true) ? "on" : "disabled";
					lines.push(
						`  ${theme.fg("muted", "Protected built-ins:")}${theme.fg("accent", ` ${builtinsState}`)}`,
					);
					lines.push(
						`  ${theme.fg("muted", "Overrides:      ")}${theme.fg("dim", `+read=${(pr.addDenyRead ?? []).length} +write=${(pr.addDenyWrite ?? []).length} -read=${(pr.unprotectRead ?? []).length} -write=${(pr.unprotectWrite ?? []).length}`)}`,
					);
					if (sandboxConfig?.filesystem) {
						const fsCfg = sandboxConfig.filesystem;
						lines.push(
							`  ${theme.fg("muted", "  denyRead:     ")}${theme.fg("dim", (fsCfg.denyRead ?? []).join(", ") || "(none)")}`,
						);
						if ((fsCfg.allowRead ?? []).length > 0)
							lines.push(
								`  ${theme.fg("muted", "  allowRead:    ")}${theme.fg("dim", fsCfg.allowRead!.join(", "))}`,
							);
						lines.push(
							`  ${theme.fg("muted", "  allowWrite:   ")}${theme.fg("dim", (fsCfg.allowWrite ?? []).join(", ") || "(none)")}`,
						);
						lines.push(
							`  ${theme.fg("muted", "  denyWrite:    ")}${theme.fg("dim", (fsCfg.denyWrite ?? []).join(", ") || "(none)")}`,
						);
					}
					if (sandboxConfig?.network) {
						const netCfg = sandboxConfig.network;
						const unrestricted = netCfg.allowedDomains === undefined && netCfg.deniedDomains === undefined;
						const allowLabel = unrestricted
							? "* (unrestricted)"
							: (netCfg.allowedDomains ?? []).join(", ") || "(none)";
						const denyLabel = unrestricted ? "(none)" : (netCfg.deniedDomains ?? []).join(", ") || "(none)";
						lines.push(
							`  ${theme.fg("muted", "  network:      ")}${theme.fg("dim", `allow=${allowLabel} deny=${denyLabel}`)}`,
						);
						if ((netCfg.allowUnixSockets ?? []).length > 0 || netCfg.allowAllUnixSockets) {
							lines.push(
								`  ${theme.fg("muted", "  unix sockets: ")}${theme.fg("dim", netCfg.allowAllUnixSockets ? "all" : (netCfg.allowUnixSockets ?? []).join(", "))}`,
							);
						}
					}

					lines.push("");
					if (rules.length === 0) {
						lines.push(`  ${theme.fg("dim", "No rules configured.")}`);
					} else {
						const actionColor = (a: Rule["action"]) =>
							a === "allow" ? "success" : a === "block" ? "error" : "warning";
						const actionIcon = (a: Rule["action"]) => (a === "allow" ? "✓" : a === "block" ? "✗" : "?");
						const truncate = (s: string, max: number) =>
							max <= 1 ? s.slice(0, Math.max(0, max)) : s.length > max ? `${s.slice(0, max - 1)}…` : s;
						const wrap = (s: string, max: number) => {
							if (max <= 1 || s.length <= max) return [s];
							const parts: string[] = [];
							for (let i = 0; i < s.length; i += max) parts.push(s.slice(i, i + max));
							return parts;
						};
						const toolW = Math.min(18, Math.max(4, ...rules.map((r) => r.tool.length)));
						const matchW = Math.min(48, Math.max(5, ...rules.map((r) => formatRuleMatch(r).length)));
						const actionW = 10;
						const extW = 10;
						const sandboxW = 10;
						const reasonW = 40;

						lines.push(
							`  ${theme.fg("dim", pad("TOOL", toolW + 2))}` +
								`${theme.fg("dim", pad("MATCH", matchW + 2))}` +
								`${theme.fg("dim", pad("ACTION", actionW))}` +
								`${theme.fg("dim", pad("EXT PATH", extW + 2))}` +
								`${theme.fg("dim", pad("SANDBOX", sandboxW + 2))}` +
								`${theme.fg("dim", "REASON")}`,
						);
						lines.push(
							`  ${theme.fg("borderMuted", "─".repeat(toolW + matchW + actionW + extW + sandboxW + reasonW + 12))}`,
						);

						for (const rule of rules) {
							const toolRaw = truncate(rule.tool, toolW);
							const matchSource = formatRuleMatch(rule);
							const matchParts = wrap(matchSource, matchW);
							const actionRaw = truncate(`${actionIcon(rule.action)} ${rule.action}`, actionW - 1);
							const epa = rule.externalPathAction ?? "inherit";
							const sandboxRaw =
								rule.tool === "bash"
									? rule.sandbox === false
										? "off"
										: rule.sandbox === true
											? "on"
											: "inherit"
									: "-";
							const reasonRaw = truncate(rule.reason ?? "-", reasonW);
							const tool = theme.fg("text", pad(toolRaw, toolW + 2));
							const action = theme.fg(actionColor(rule.action), pad(actionRaw, actionW));
							const epaColor =
								epa === "allow"
									? "success"
									: epa === "block"
										? "error"
										: epa === "ask"
											? "warning"
											: "dim";
							const sandboxColor =
								sandboxRaw === "off" ? "warning" : sandboxRaw === "on" ? "success" : "dim";
							const epaStr = theme.fg(epaColor, pad(truncate(epa, extW), extW + 2));
							const sandboxStr = theme.fg(
								sandboxColor,
								pad(truncate(sandboxRaw, sandboxW), sandboxW + 2),
							);
							const reason = theme.fg("dim", reasonRaw);
							lines.push(
								`  ${tool}${theme.fg("muted", pad(matchParts[0] ?? "", matchW + 2))}${action}${epaStr}${sandboxStr}${reason}`,
							);
							for (const continuation of matchParts.slice(1)) {
								const emptyTool = pad("", toolW + 2);
								const emptyAction = pad("", actionW);
								const emptyExt = pad("", extW + 2);
								const emptySandbox = pad("", sandboxW + 2);
								lines.push(
									`  ${theme.fg("dim", emptyTool)}${theme.fg("dim", pad(`↳ ${continuation}`, matchW + 2))}${theme.fg("dim", emptyAction)}${theme.fg("dim", emptyExt)}${theme.fg("dim", emptySandbox)}`,
								);
							}
						}
						lines.push(`  ${theme.fg("dim", "(Long MATCH values wrap to continuation lines)")}`);
					}

					lines.push("");
					lines.push(`  ${theme.fg("dim", "Use /permissions for the compact summary")}`);
					lines.push(`  ${theme.fg("dim", "Press Escape to close")}`);
					lines.push("");
				}

				const text = new Text(lines.join("\n"), 0, 0);
				return {
					render: (w: number) => text.render(w),
					invalidate: () => text.invalidate(),
					handleInput: (data: string) => {
						if (matchesKey(data, Key.escape)) done();
					},
				};
			});
		},
	});

	async function showPermissionApprovals(ctx: ExtensionContext) {
		agentName = detectAgentName(pi);
		const projectRoot = canonicalizePath(ctx.cwd);
		const scopedSaved = persistentApprovals.filter((a) => {
			if (approvalsSettings.scopeByProject && a.projectRoot !== projectRoot) return false;
			if (approvalsSettings.scopeByAgent && a.agentName !== agentName) return false;
			return true;
		});
		const scopedSession = [...sessionPathApprovals, ...sessionBashApprovals].filter((a) => {
			if (approvalsSettings.scopeByProject && a.projectRoot !== projectRoot) return false;
			if (approvalsSettings.scopeByAgent && a.agentName !== agentName) return false;
			return true;
		});
		const format = (a: ApprovalRecord) => `${a.tool}:${formatApprovalScope(a)}`;

		if (!ctx.hasUI) {
			ctx.ui.notify(
				`Approvals (project=${projectRoot}, agent=${agentName}): session=${scopedSession.length}, saved=${scopedSaved.length}`,
				"info",
			);
			return;
		}

		await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
			const lines: string[] = [];
			lines.push("");
			lines.push(`  ${theme.fg("accent", "Permission Approvals")}`);
			lines.push(`  ${theme.fg("muted", "Project:")} ${theme.fg("dim", projectRoot)}`);
			lines.push(`  ${theme.fg("muted", "Agent:  ")} ${theme.fg("dim", agentName)}`);
			lines.push("");
			lines.push(`  ${theme.fg("warning", `Session approvals (${scopedSession.length})`)}`);
			for (const approval of scopedSession.slice(0, 10))
				lines.push(`  ${theme.fg("dim", "  ↳ ")}${theme.fg("dim", format(approval))}`);
			if (scopedSession.length > 10)
				lines.push(`  ${theme.fg("dim", `  ... ${scopedSession.length - 10} more`)}`);
			lines.push("");
			lines.push(`  ${theme.fg("accent", `Saved approvals (${scopedSaved.length})`)}`);
			for (const approval of scopedSaved.slice(0, 10))
				lines.push(`  ${theme.fg("dim", "  ↳ ")}${theme.fg("dim", format(approval))}`);
			if (scopedSaved.length > 10) lines.push(`  ${theme.fg("dim", `  ... ${scopedSaved.length - 10} more`)}`);
			lines.push("");
			lines.push(`  ${theme.fg("dim", "Press Escape to close")}`);
			lines.push("");

			const text = new Text(lines.join("\n"), 0, 0);
			return {
				render: (w: number) => text.render(w),
				invalidate: () => text.invalidate(),
				handleInput: (data: string) => {
					if (matchesKey(data, Key.escape)) done();
				},
			};
		});
	}

	function resetPermissions(args: string | undefined, ctx: ExtensionContext) {
		agentName = detectAgentName(pi);
		const trimmed = (args || "").trim().toLowerCase();
		const projectRoot = canonicalizePath(ctx.cwd);
		const resetSession = trimmed === "" || trimmed === "session" || trimmed === "all";
		const resetSaved = trimmed === "saved" || trimmed === "all";
		const resetProject = trimmed === "project";
		const resetAgent = trimmed === "agent";

		if (!resetSession && !resetSaved && !resetProject && !resetAgent) {
			ctx.ui.notify("Usage: /permissions reset [session|saved|project|agent|all]", "warning");
			return;
		}

		if (resetSession) {
			sessionAllows.clear();
			sessionPathApprovals.length = 0;
			sessionBashApprovals.length = 0;
		}

		const previousApprovals = persistentApprovals;
		if (resetSaved) persistentApprovals = [];

		if (resetProject) {
			sessionPathApprovals.splice(
				0,
				sessionPathApprovals.length,
				...sessionPathApprovals.filter((a) => a.projectRoot !== projectRoot),
			);
			sessionBashApprovals.splice(
				0,
				sessionBashApprovals.length,
				...sessionBashApprovals.filter((a) => a.projectRoot !== projectRoot),
			);
			persistentApprovals = persistentApprovals.filter((a) => a.projectRoot !== projectRoot);
		}

		if (resetAgent) {
			sessionPathApprovals.splice(
				0,
				sessionPathApprovals.length,
				...sessionPathApprovals.filter((a) => a.agentName !== agentName),
			);
			sessionBashApprovals.splice(
				0,
				sessionBashApprovals.length,
				...sessionBashApprovals.filter((a) => a.agentName !== agentName),
			);
			persistentApprovals = persistentApprovals.filter((a) => a.agentName !== agentName);
		}

		const resetPersistent = resetSaved || resetProject || resetAgent;
		const saved = !resetPersistent || saveApprovals(ctx);
		if (!saved) persistentApprovals = previousApprovals;
		persistSessionState();
		updatePermissionStatus(ctx);
		publishPolicyChange(ctx, "reset");

		const parts: string[] = [];
		if (resetSession) parts.push("session approvals cleared");
		if (saved && resetSaved) parts.push("saved approvals cleared");
		if (resetProject) parts.push(`project session approvals cleared (${projectRoot})`);
		if (saved && resetProject) parts.push(`project saved approvals cleared (${projectRoot})`);
		if (resetAgent) parts.push(`agent session approvals cleared (${agentName})`);
		if (saved && resetAgent) parts.push(`agent saved approvals cleared (${agentName})`);
		if (parts.length > 0) ctx.ui.notify(`Permissions reset: ${parts.join(", ")}`, "info");
	}

	function configWithModeOverride(): PermissionsConfig {
		if (modeOverride === undefined) return config;
		return { ...config, default: { ...config.default, mode: modeOverride } };
	}

	/**
	 * Applies `--permission-mode` as a session-scoped override, the same thing `/permissions mode`
	 * does. Runs after session state reconstruction so the flag wins over a mode restored from the
	 * branch, and does not persist: a later run without the flag uses the configured mode again.
	 */
	function applyPermissionModeFlag(ctx: ExtensionContext) {
		const value = pi.getFlag("permission-mode");
		if (typeof value !== "string") return;
		const requested = value.trim();
		if (!requested) return;
		if (requested === "default" || requested === "clear") {
			modeOverride = undefined;
			return;
		}
		if (!PERMISSION_MODES.includes(requested as PermissionMode)) {
			const message = `Unknown --permission-mode "${requested}". Valid modes: ${PERMISSION_MODES.join(", ")}.`;
			if (!ctx.hasUI) throw new Error(message);
			ctx.ui.notify(message, "error");
			return;
		}
		modeOverride = requested as PermissionMode;
		if (ctx.hasUI) {
			const policy = activePolicy(configWithModeOverride(), agentName, profileName);
			ctx.ui.notify(`Permission mode from --permission-mode: ${policy.mode}`, "info");
		}
	}

	function handlePermissionsModeCommand(requestedMode: string, ctx: ExtensionContext) {
		agentName = detectAgentName(pi);
		profileName = detectProfileName(pi);

		if (requestedMode === "default" || requestedMode === "clear") {
			modeOverride = undefined;
			persistSessionState();
			updatePermissionStatus(ctx);
			publishPolicyChange(ctx, "mode-cleared");
			const policy = activePolicy(config, agentName, profileName);
			ctx.ui.notify(`✓ Session mode override cleared. Active permission mode: ${policy.mode}`, "info");
			return;
		}

		if (requestedMode) {
			if (!PERMISSION_MODES.includes(requestedMode as PermissionMode)) {
				ctx.ui.notify(
					`Unknown mode "${requestedMode}". Valid modes: ${PERMISSION_MODES.join(", ")} (or "default"/"clear" to remove a session override).`,
					"error",
				);
				return;
			}
			modeOverride = requestedMode as PermissionMode;
			persistSessionState();
			const policy = activePolicy(configWithModeOverride(), agentName, profileName);
			updatePermissionStatus(ctx);
			publishPolicyChange(ctx, "mode-changed");
			if (policy.mode === modeOverride) {
				ctx.ui.notify(`✓ Permission mode set to "${modeOverride}" for this session`, "info");
			} else {
				ctx.ui.notify(
					`Session override set to "${modeOverride}", but profile/agent "${profileName ?? agentName}" pins mode "${policy.mode}" — it takes precedence. Active mode remains "${policy.mode}".`,
					"warning",
				);
			}
			return;
		}

		const policy = activePolicy(configWithModeOverride(), agentName, profileName);
		const overrideNote = modeOverride !== undefined ? " (session override)" : "";
		ctx.ui.notify(`Active permission mode: ${policy.mode}${overrideNote}`, "info");
	}
}
