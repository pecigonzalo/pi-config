import { bashPrefixMatchesCommand, pathMatchesPrefix } from "./matching";
import { getMcpServerScope } from "./shared";
import type {
	ApprovalFile,
	ApprovalRecord,
	PermissionToolName,
	RuleToolName,
	PermissionsConfig,
	ResolvedApprovalsSettings,
} from "./shared";

export function getApprovalsSettings(config: PermissionsConfig): ResolvedApprovalsSettings {
	return {
		scopeByProject: config.approvals?.scopeByProject ?? true,
		scopeByAgent: config.approvals?.scopeByAgent ?? true,
		maxAgeDays: config.approvals?.maxAgeDays,
	};
}

function approvalScopeMatch(
	approval: ApprovalRecord,
	toolName: PermissionToolName,
	targetPath: string,
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	if (approval.tool !== "*" && approval.tool !== toolName) return false;
	if (settings.scopeByProject && approval.projectRoot !== projectRoot) return false;
	if (settings.scopeByAgent && approval.agentName !== agentName) return false;
	if (approval.scopeType !== "path-prefix") return false;
	return pathMatchesPrefix(targetPath, approval.scopeValue);
}

export function approvalsCoverPaths(
	approvals: ApprovalRecord[],
	toolName: PermissionToolName,
	paths: string[],
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	if (paths.length === 0) return true;
	return paths.every((p) =>
		approvals.some((a) => approvalScopeMatch(a, toolName, p, projectRoot, agentName, settings)),
	);
}

export function dedupeApprovals(approvals: ApprovalRecord[]): ApprovalRecord[] {
	const seen = new Set<string>();
	const result: ApprovalRecord[] = [];
	for (const a of approvals) {
		const key = `${a.tool}::${a.scopeType}::${a.scopeValue}::${a.projectRoot ?? "*"}::${a.agentName ?? "*"}`;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(a);
	}
	return result;
}

export function formatApprovalScope(approval: ApprovalRecord): string {
	if (approval.scopeType === "path-prefix") return approval.scopeValue;
	if (approval.scopeType === "bash-prefix") return `bash-prefix:${approval.scopeValue} *`;
	return `${approval.scopeType}:${approval.scopeValue}`;
}

export function pruneExpiredApprovals(
	approvals: ApprovalRecord[],
	settings: ResolvedApprovalsSettings,
	now = Date.now(),
): ApprovalRecord[] {
	if (!settings.maxAgeDays || settings.maxAgeDays <= 0) return approvals;
	const maxAgeMs = settings.maxAgeDays * 24 * 60 * 60 * 1000;
	return approvals.filter((a) => now - a.createdAt <= maxAgeMs);
}

function bashApprovalMatches(
	approval: ApprovalRecord,
	command: string,
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	if (approval.tool !== "*" && approval.tool !== "bash") return false;
	if (settings.scopeByProject && approval.projectRoot !== projectRoot) return false;
	if (settings.scopeByAgent && approval.agentName !== agentName) return false;
	if (approval.scopeType === "bash-exact") return approval.scopeValue === command;
	if (approval.scopeType === "bash-prefix") return bashPrefixMatchesCommand(approval.scopeValue, command);
	return false;
}

export function approvalsCoverTool(
	approvals: ApprovalRecord[],
	toolName: PermissionToolName,
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	const mcpScope = getMcpServerScope(toolName);
	return approvals.some((a) => {
		if (a.scopeType !== "tool") return false;
		if (a.tool !== "*" && a.tool !== toolName && a.tool !== mcpScope) return false;
		if (settings.scopeByProject && a.projectRoot !== projectRoot) return false;
		if (settings.scopeByAgent && a.agentName !== agentName) return false;
		return true;
	});
}

export const APPROVAL_CLOCK_SKEW_MS = 5 * 60 * 1000;
const FILESYSTEM_APPROVAL_TOOLS = new Set<RuleToolName>(["read", "write", "edit", "grep", "find", "ls"]);

function isApprovalScopeType(value: unknown): value is ApprovalRecord["scopeType"] {
	return value === "path-prefix" || value === "tool" || value === "bash-exact" || value === "bash-prefix";
}

function isConcretePersistedToolName(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && !/[\p{White_Space}\u0000-\u001f\u007f-\u009f*]/u.test(value)
	);
}

function toApprovalRecord(candidate: unknown, now: number): ApprovalRecord | undefined {
	if (!candidate || typeof candidate !== "object") return undefined;
	const value = candidate as Partial<ApprovalRecord>;
	if (!isConcretePersistedToolName(value.tool)) return undefined;
	if (!isApprovalScopeType(value.scopeType)) return undefined;
	if (typeof value.scopeValue !== "string" || value.scopeValue.trim().length === 0) return undefined;
	if (value.scopeType === "tool" && value.scopeValue !== value.tool) return undefined;
	if ((value.scopeType === "bash-exact" || value.scopeType === "bash-prefix") && value.tool !== "bash")
		return undefined;
	if (value.scopeType === "path-prefix" && !FILESYSTEM_APPROVAL_TOOLS.has(value.tool as RuleToolName))
		return undefined;
	if (
		typeof value.createdAt !== "number" ||
		!Number.isFinite(value.createdAt) ||
		value.createdAt < 0 ||
		value.createdAt > now + APPROVAL_CLOCK_SKEW_MS
	)
		return undefined;
	if (value.projectRoot !== undefined && typeof value.projectRoot !== "string") return undefined;
	if (value.agentName !== undefined && typeof value.agentName !== "string") return undefined;
	return {
		tool: value.tool as RuleToolName,
		scopeType: value.scopeType,
		scopeValue: value.scopeValue,
		projectRoot: value.projectRoot,
		agentName: value.agentName,
		createdAt: value.createdAt,
	};
}

export function extractApprovalRecords(
	raw: unknown,
	onWarning?: (message: string) => void,
	filePath = "approvals file",
	now = Date.now(),
): ApprovalRecord[] {
	if (raw === undefined) return [];
	if (!raw || typeof raw !== "object") {
		onWarning?.(`Ignoring malformed approvals at ${filePath}: expected object root`);
		return [];
	}

	const file = raw as Partial<ApprovalFile>;
	if (!Array.isArray(file.approvals)) {
		onWarning?.(`Ignoring malformed approvals at ${filePath}: expected "approvals" array`);
		return [];
	}

	const result: ApprovalRecord[] = [];
	for (let i = 0; i < file.approvals.length; i++) {
		const parsed = toApprovalRecord(file.approvals[i], now);
		if (!parsed) {
			onWarning?.(`Ignoring malformed approval entry #${i + 1} in ${filePath}`);
			continue;
		}
		result.push(parsed);
	}
	return result;
}

export function approvalsCoverBash(
	approvals: ApprovalRecord[],
	command: string,
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	if (!command.trim()) return false;
	return approvals.some((a) => bashApprovalMatches(a, command, projectRoot, agentName, settings));
}

/**
 * Whole-command approval: exact matches only. A `bash-prefix` approval scopes one parsed
 * segment, never a chain, so `cd *` cannot approve `cd /x && rm -rf y` as a whole.
 */
export function approvalsCoverBashCommand(
	approvals: ApprovalRecord[],
	command: string,
	projectRoot: string,
	agentName: string,
	settings: ResolvedApprovalsSettings,
): boolean {
	if (!command.trim()) return false;
	return approvals.some(
		(a) => a.scopeType === "bash-exact" && bashApprovalMatches(a, command, projectRoot, agentName, settings),
	);
}
