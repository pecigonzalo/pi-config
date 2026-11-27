export type ProtectedResourceAccess = "read" | "write";

export interface ProtectedResourceSandboxDenySpec {
	globs: readonly string[];
	/** Repository metadata paths to deny in addition to `globs` when resolved from cwd. */
	gitMetadata?: "hooks" | "config";
}

interface ProtectedResourceDefinition {
	id: string;
	match: string;
	/** Reads of this resource are protected. */
	read?: boolean;
	/** Writes to this resource are protected. */
	write?: boolean;
	sandboxRead?: readonly string[];
	sandboxWrite?: readonly string[];
	gitMetadataWrite?: "hooks" | "config";
}

export const GIT_HOOKS_PROTECTED_RESOURCE_MATCH = "(^|[/])\\.git/hooks/";
export const GIT_CONFIG_PROTECTED_RESOURCE_MATCH = "(^|[/])\\.git/config$";

const ENV_FILE_GLOBS = ["**/.env", "**/.env.*"] as const;
const KEY_MATERIAL_GLOBS = ["**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/*.crt", "**/*.ca-bundle"] as const;

const ENV_FILES_PROTECTED_RESOURCE_MATCH = "\\.env(\\..+)?$";

/**
 * Env templates document required variables and hold no secrets, so reads of them are exempt
 * inside the workspace.
 */
const ENV_FILE_TEMPLATE_GLOBS = [
	"**/.env.example",
	"**/.env.sample",
	"**/.env.template",
	"**/.env.dist",
	"**/.env.defaults",
] as const;

/**
 * Every entry is protected in the direction its flags name, and resolves to `ask` unless the
 * `readAction`/`writeAction` settings harden that direction. Sandbox denies are derived from the
 * resolved action, so the globs below only take effect when the direction is `"block"`.
 */
const BUILTIN_PROTECTED_RESOURCES: readonly ProtectedResourceDefinition[] = [
	{
		id: "env-files",
		match: ENV_FILES_PROTECTED_RESOURCE_MATCH,
		read: true,
		write: true,
		sandboxRead: ENV_FILE_GLOBS,
		sandboxWrite: ENV_FILE_GLOBS,
	},
	{
		id: "key-material",
		match: "\\.(pem|key|p12|pfx|crt|ca-bundle)$",
		read: true,
		write: true,
		sandboxRead: KEY_MATERIAL_GLOBS,
		sandboxWrite: KEY_MATERIAL_GLOBS,
	},
	{
		id: "credential-directories",
		match: "(^|[/])(\\.aws[/]|\\.ssh[/]|\\.gnupg[/])",
		read: true,
		sandboxRead: ["**/.aws", "**/.aws/**", "**/.ssh", "**/.ssh/**", "**/.gnupg", "**/.gnupg/**"],
	},
	{
		id: "git-hooks",
		match: GIT_HOOKS_PROTECTED_RESOURCE_MATCH,
		write: true,
		sandboxWrite: ["**/.git/hooks", "**/.git/hooks/**"],
		gitMetadataWrite: "hooks",
	},
	{
		id: "git-config",
		match: GIT_CONFIG_PROTECTED_RESOURCE_MATCH,
		write: true,
		sandboxWrite: ["**/.git/config"],
		gitMetadataWrite: "config",
	},
	{
		id: "shell-startup-files",
		match: "(^|[/])(\\.bashrc|\\.bash_profile|\\.zshrc|\\.zprofile|\\.profile)$",
		write: true,
		sandboxWrite: ["**/.bashrc", "**/.bash_profile", "**/.zshrc", "**/.zprofile", "**/.profile"],
	},
	{
		id: "developer-config-files",
		match: "(^|[/])\\.(gitconfig|gitmodules|ripgreprc)$",
		write: true,
		sandboxWrite: ["**/.gitconfig", "**/.gitmodules", "**/.ripgreprc"],
	},
	{
		id: "mcp-config-file",
		match: "(^|[/])\\.mcp\\.json$",
		write: true,
		sandboxWrite: ["**/.mcp.json"],
	},
	{
		id: "editor-directories",
		match: "(^|[/])(\\.vscode/|\\.idea/)",
		write: true,
		sandboxWrite: ["**/.vscode", "**/.vscode/**", "**/.idea", "**/.idea/**"],
	},
	{
		id: "claude-extension-directories",
		match: "(^|[/])\\.claude/(commands/|agents/)",
		write: true,
		sandboxWrite: ["**/.claude/commands", "**/.claude/commands/**", "**/.claude/agents", "**/.claude/agents/**"],
	},
] as const;

export function getBuiltinProtectedResourceMatches(access: ProtectedResourceAccess): string[] {
	return BUILTIN_PROTECTED_RESOURCES.filter((resource) =>
		access === "read" ? resource.read === true : resource.write === true,
	).map((resource) => resource.match);
}

/** Globs exempt from protected-resource reads everywhere inside the workspace. */
export function getBuiltinProtectedWorkspaceReadGlobs(): string[] {
	return [...ENV_FILE_TEMPLATE_GLOBS];
}

export function getProtectedResourceSandboxDenySpec(
	match: string,
	access: ProtectedResourceAccess,
): ProtectedResourceSandboxDenySpec | undefined {
	const resource = BUILTIN_PROTECTED_RESOURCES.find((candidate) => candidate.match === match);
	if (!resource) return undefined;

	const globs = access === "read" ? resource.sandboxRead : resource.sandboxWrite;
	const gitMetadata = access === "write" ? resource.gitMetadataWrite : undefined;
	if ((!globs || globs.length === 0) && gitMetadata === undefined) return undefined;

	return { globs: globs ?? [], gitMetadata };
}
