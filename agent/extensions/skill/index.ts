import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ExtensionAPI, type Skill, formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_SKILL_BYTES = 50 * 1024;
/** Prompt tag from the Agent Skills specification, not from Pi's prose, so it outlives a rewording. */
const SKILL_CATALOG_OPEN = "<available_skills>";
const SKILLS_SECTION_HEADER = [
	"The following skills provide specialized instructions for specific tasks.",
	"Load a skill with the `skill` tool when the task matches its description. Use `read` only for the files a skill refers to, relative to that skill's base directory.",
	"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
].join("\n");

const SkillParams = Type.Object(
	{
		name: Type.String({
			description: "Discovered skill name to load, for example 'role-architect'",
		}),
	},
	{ additionalProperties: false },
);

interface LoadedSkillRecord {
	name: string;
	description?: string;
	filePath: string;
	baseDir: string;
	disableModelInvocation?: boolean;
}

interface SkillToolDetails {
	name?: string;
	path?: string;
	baseDir?: string;
	description?: string;
	disableModelInvocation?: boolean;
	truncated?: boolean;
}

interface SkillLookup {
	byCanonicalName: Map<string, LoadedSkillRecord>;
	byLookupKey: Map<string, LoadedSkillRecord>;
}

function normalizeSkillName(name: string): string {
	return name
		.trim()
		.replace(/^skill:/i, "")
		.trim()
		.toLowerCase();
}

function normalizePathKey(filePath: string): string {
	return path.resolve(filePath).replace(/\\/g, "/").toLowerCase();
}

function isPathLike(value: string): boolean {
	return value.includes("/") || value.includes("\\") || value.endsWith(".md") || value.endsWith(".MD");
}

function inferSkillName(filePath: string): string {
	if (/[/\\]SKILL\.md$/i.test(filePath)) {
		return path.basename(path.dirname(filePath));
	}
	return path.basename(filePath, path.extname(filePath));
}

function makeNameLookupKey(name: string): string {
	return `name:${normalizeSkillName(name)}`;
}

function makePathLookupKey(filePath: string): string {
	return `path:${normalizePathKey(filePath)}`;
}

function addLookupEntry(
	lookup: SkillLookup,
	key: string,
	skill: LoadedSkillRecord,
	mode: "force" | "if-missing" = "if-missing",
): void {
	if (mode === "if-missing" && lookup.byLookupKey.has(key)) return;
	lookup.byLookupKey.set(key, skill);
}

function createSkillLookup(records: LoadedSkillRecord[]): SkillLookup {
	const lookup: SkillLookup = {
		byCanonicalName: new Map<string, LoadedSkillRecord>(),
		byLookupKey: new Map<string, LoadedSkillRecord>(),
	};

	for (const record of records) {
		const canonicalName = makeNameLookupKey(record.name);
		lookup.byCanonicalName.set(canonicalName, record);
		addLookupEntry(lookup, canonicalName, record, "force");
	}

	for (const record of records) {
		addLookupEntry(lookup, makeNameLookupKey(inferSkillName(record.filePath)), record);
		addLookupEntry(lookup, makePathLookupKey(record.filePath), record);
		addLookupEntry(lookup, makePathLookupKey(record.baseDir), record);
	}

	return lookup;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
		return { text, truncated: false };
	}

	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.floor((low + high + 1) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf-8") <= maxBytes) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}

	return { text: text.slice(0, low), truncated: true };
}

function formatSkillContent(skill: LoadedSkillRecord, content: string, truncated: boolean): string {
	const parts = [`Loaded skill: ${skill.name}`, `Path: ${skill.filePath}`, `Base directory: ${skill.baseDir}`];

	if (skill.description) {
		parts.push(`Description: ${skill.description}`);
	}

	parts.push(`References are relative to ${skill.baseDir}.`);
	parts.push("");
	parts.push(content);

	if (truncated) {
		parts.push("");
		parts.push(
			`[Output truncated at ${MAX_SKILL_BYTES / 1024}KB. Use read(path: "${skill.filePath}", offset: ...) if you need more.]`,
		);
	}

	return parts.join("\n");
}

/**
 * Replace the prose Pi puts above the skill catalog with a hint that names this tool.
 *
 * Pi picks `read` or `bash` for that hint and offers no hook for another tool, so the extension
 * rewrites the section instead. The header is ours and the catalog stays Pi's, which keeps one
 * source of truth for the entries.
 *
 * The anchor is the `<available_skills>` tag, so a rewording of Pi's prose cannot disable the
 * steering. If Pi moves the tag as well, this returns nothing, Pi renders its own section, and the
 * `skill` guideline in the prompt rules still asks for this tool.
 */
function steerSkillsSection(rendered: string): string | undefined {
	const catalogStart = rendered.indexOf(SKILL_CATALOG_OPEN);
	if (catalogStart === -1) return undefined;
	return `${SKILLS_SECTION_HEADER}\n\n${rendered.slice(catalogStart)}`;
}

function buildSkillsSection(skills: LoadedSkillRecord[]): string | undefined {
	if (skills.length === 0) return undefined;
	// The reader argument only selects the prose above the catalog, which this function replaces.
	const rendered = formatSkillsForPrompt(skills as Skill[], "indirect").trim();
	if (!rendered) return undefined;
	return steerSkillsSection(rendered);
}

function availableSkillNames(lookup: SkillLookup): string[] {
	return Array.from(lookup.byCanonicalName.values())
		.filter((entry) => entry.disableModelInvocation !== true)
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b));
}

function shortenPath(filePath: string | undefined): string {
	if (!filePath) return "(unknown path)";
	const home = process.env.HOME;
	if (home && filePath.startsWith(home)) {
		return `~${filePath.slice(home.length)}`;
	}
	return filePath;
}

function getSummaryText(result: { details?: SkillToolDetails }, fallbackName?: string): string {
	const details = result.details;
	const name = details?.name ?? fallbackName ?? "(unknown skill)";
	const pathText = shortenPath(details?.path);
	return `Loaded skill ${name}\n${pathText}`;
}

function resolveSkillRecord(lookup: SkillLookup, requestedName: string, cwd: string): LoadedSkillRecord | null {
	const byName = lookup.byLookupKey.get(makeNameLookupKey(requestedName));
	if (byName) return byName;

	if (!isPathLike(requestedName)) return null;
	const requestedPath = path.isAbsolute(requestedName) ? requestedName : path.resolve(cwd, requestedName);

	return (
		lookup.byLookupKey.get(makePathLookupKey(requestedPath)) ??
		lookup.byLookupKey.get(makePathLookupKey(requestedName)) ??
		null
	);
}

function extractLoadedSkills(skills: unknown[] | undefined): LoadedSkillRecord[] {
	const result: LoadedSkillRecord[] = [];

	for (const skill of skills ?? []) {
		if (!skill || typeof skill !== "object") continue;
		const candidate = skill as Partial<LoadedSkillRecord>;
		if (typeof candidate.name !== "string") continue;
		if (typeof candidate.filePath !== "string") continue;
		if (typeof candidate.baseDir !== "string") continue;

		result.push({
			name: candidate.name,
			description: typeof candidate.description === "string" ? candidate.description : undefined,
			filePath: candidate.filePath,
			baseDir: candidate.baseDir,
			disableModelInvocation:
				typeof candidate.disableModelInvocation === "boolean" ? candidate.disableModelInvocation : undefined,
		});
	}

	return result;
}

export const __test__ = {
	buildSkillsSection,
	steerSkillsSection,
	availableSkillNames,
	createSkillLookup,
	resolveSkillRecord,
	extractLoadedSkills,
	inferSkillName,
	normalizeSkillName,
};

export default function skillExtension(pi: ExtensionAPI) {
	let skillLookup: SkillLookup = createSkillLookup([]);

	pi.on("before_agent_start", async (event) => {
		const skills = extractLoadedSkills(event.systemPromptOptions.skills);
		skillLookup = createSkillLookup(skills);

		// A worker restricted with `--tools`/`--exclude-tools` may not have this tool, and then the
		// reader hint Pi renders is the correct one.
		if (!pi.getActiveTools().includes("skill")) return;
		const section = buildSkillsSection(skills);
		if (!section) return;

		const sections = event.systemPromptOptions.sections ?? {};
		sections.skills = section;
		event.systemPromptOptions.sections = sections;
	});

	pi.registerTool({
		name: "skill",
		label: "Skill",
		description:
			"Load a discovered skill by name. Returns the skill instructions, its base directory for relative references, and path metadata.",
		promptSnippet: "Load a skill by name to get its full instructions and base directory.",
		promptGuidelines: [
			"Load a matching skill with `skill` before following its instructions; use `read` only for the files it refers to, relative to its base directory.",
			'Use `skill` when a prompt or skill document explicitly references `skill(name: "...")`.',
		],
		parameters: SkillParams,
		annotations: { readOnlyHint: true, openWorldHint: false },

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const requestedName = params.name.trim();
			if (!requestedName) {
				throw new Error("Skill name is required.");
			}

			const skill = resolveSkillRecord(skillLookup, requestedName, ctx.cwd);
			if (!skill) {
				const available = availableSkillNames(skillLookup);
				const suffix = available.length > 0 ? ` Available loaded skills: ${available.join(", ")}.` : "";
				throw new Error(`Skill not found: ${requestedName}.${suffix}`);
			}

			if (skill.disableModelInvocation) {
				throw new Error(
					`Skill ${skill.name} is explicit-only (disable-model-invocation). Ask the user to run /skill:${skill.name}.`,
				);
			}

			try {
				const rawContent = await fs.readFile(skill.filePath, "utf-8");
				const truncated = truncateUtf8(rawContent, MAX_SKILL_BYTES);
				return {
					content: [{ type: "text", text: formatSkillContent(skill, truncated.text, truncated.truncated) }],
					details: {
						name: skill.name,
						path: skill.filePath,
						baseDir: skill.baseDir,
						description: skill.description,
						disableModelInvocation: skill.disableModelInvocation,
						truncated: truncated.truncated,
					},
				};
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Failed to load skill ${requestedName}: ${message}`);
			}
		},

		renderCall(args, theme) {
			const requestedName = typeof args.name === "string" ? args.name.trim() : "";
			const name = requestedName || "...";
			return new Text(theme.fg("toolTitle", theme.bold("skill")) + " " + theme.fg("accent", name), 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as SkillToolDetails | undefined;
			const text = result.content[0];
			const fallbackName =
				text?.type === "text" ? text.text.match(/^Loaded skill: (.+)$/m)?.[1]?.trim() : undefined;
			return new Text(theme.fg("success", getSummaryText({ details }, fallbackName)), 0, 0);
		},
	});
}
