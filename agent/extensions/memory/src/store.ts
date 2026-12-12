import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const INDEX_LIMIT_LINES = 200;
export const INDEX_LIMIT_BYTES = 25 * 1024;
export const DUPLICATE_SCORE = 0.75;
export const SIMILAR_SCORE = 0.5;
export const MAX_TITLE_CHARS = 120;
export const MAX_DESCRIPTION_CHARS = 200;
export const MAX_BODY_CHARS = 8 * 1024;

export interface MemoryEntry {
	id: string;
	title: string;
	description: string;
	type: MemoryType;
	modified: string;
	bytes: number;
}

export interface MemoryBody {
	entry: MemoryEntry;
	body: string;
}

export interface MutationResult {
	action: "add" | "update" | "delete";
	entries: MemoryEntry[];
	entry?: MemoryEntry;
	removed?: MemoryEntry;
	warnings: string[];
}

export interface AddInput {
	title: string;
	description: string;
	body: string;
	type: MemoryType;
	allowDuplicate?: boolean;
}

export interface UpdateInput {
	id: string;
	title?: string;
	description?: string;
	body?: string;
	type?: MemoryType;
	allowDuplicate?: boolean;
}

export function isMemoryType(value: string): value is MemoryType {
	return (MEMORY_TYPES as readonly string[]).includes(value);
}

export function findProjectRoot(cwd: string): string {
	let dir = resolve(cwd);

	for (;;) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}

		const parent = dirname(dir);
		if (parent === dir) {
			return resolve(cwd);
		}

		dir = parent;
	}
}

export function projectSlug(root: string): string {
	return root.replace(/[^A-Za-z0-9]/g, "-");
}

export function memoryBaseDir(): string {
	const override = process.env.PI_MEMORY_DIR;
	return override ? resolve(override) : join(homedir(), ".pi", "agent", "memory");
}

export function storeRoot(cwd: string): string {
	return join(memoryBaseDir(), projectSlug(findProjectRoot(cwd)));
}

export function indexPath(root: string): string {
	return join(root, "MEMORY.md");
}

export function bodyPath(root: string, id: string): string {
	return join(root, `${id}.md`);
}

export function slugify(title: string): string {
	const slug = title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		.replace(/-+$/g, "");

	if (!slug) {
		throw new Error(`title "${title}" does not produce an id. Use letters or digits.`);
	}

	return slug;
}

export function formatBytes(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

const ENTRY_PATTERN = new RegExp(
	`^-\\s+\\[(?<type>${MEMORY_TYPES.join("|")})\\]\\s+\\[(?<title>.+?)\\]\\((?<id>[^)]+)\\.md\\)\\s*(?:[·—–-]\\s*)?(?<description>.*)$`,
);
const LEGACY_PATTERN = /^-\s+\[(?<title>.+?)\]\((?<id>[^)]+?)\.md\)\s*(?:[·—–-]\s*)?(?<description>.*)$/;

function parseIndexLine(line: string): Omit<MemoryEntry, "modified" | "bytes"> | undefined {
	if (!line || line === "# Memory" || /^\s*$/.test(line)) {
		return undefined;
	}

	const match = ENTRY_PATTERN.exec(line) ?? LEGACY_PATTERN.exec(line);
	if (!match?.groups) {
		return undefined;
	}

	const id = match.groups.id;
	const title = match.groups.title;

	if (!id || !title) {
		return undefined;
	}

	const type = match.groups.type && isMemoryType(match.groups.type) ? match.groups.type : "project";

	return {
		id,
		title: title.trim(),
		description: (match.groups.description ?? "").trim(),
		type,
	};
}

export function renderEntryLine(entry: Omit<MemoryEntry, "modified" | "bytes">): string {
	return `- [${entry.type}] [${entry.title}](${entry.id}.md) · ${entry.description}`;
}

export function renderIndex(entries: ReadonlyArray<MemoryEntry>): string {
	if (entries.length === 0) {
		return "";
	}

	return `${entries.map(renderEntryLine).join("\n")}\n`;
}

export function indexMetrics(entries: ReadonlyArray<MemoryEntry>): { lines: number; bytes: number } {
	return {
		lines: entries.length,
		bytes: Buffer.byteLength(renderIndex(entries)),
	};
}

export async function readIndex(root: string): Promise<MemoryEntry[]> {
	const raw = await readFile(indexPath(root), "utf8").catch(() => "");
	const entries: MemoryEntry[] = [];

	for (const line of raw.split("\n")) {
		const parsed = parseIndexLine(line.trim());
		if (!parsed) {
			continue;
		}

		let modified = new Date(0).toISOString();
		let bytes = 0;

		try {
			const details = await stat(bodyPath(root, parsed.id));
			modified = details.mtime.toISOString();
			bytes = details.size;
		} catch {
			// The index can name a body that is missing; report it rather than fail the read.
		}

		entries.push({ ...parsed, modified, bytes });
	}

	return entries;
}

async function writeAtomic(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
	await writeFile(temporary, content);
	await rename(temporary, path);
}

export function renderBody(title: string, body: string): string {
	const trimmed = body.trim();

	if (trimmed.startsWith("# ")) {
		return `${trimmed}\n`;
	}

	return `# ${title}\n\n${trimmed}\n`;
}

const STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"any",
	"are",
	"as",
	"at",
	"be",
	"but",
	"by",
	"do",
	"does",
	"for",
	"from",
	"how",
	"in",
	"into",
	"is",
	"it",
	"its",
	"no",
	"not",
	"of",
	"on",
	"or",
	"that",
	"the",
	"their",
	"them",
	"then",
	"there",
	"this",
	"to",
	"use",
	"used",
	"was",
	"when",
	"where",
	"which",
	"with",
	"you",
	"your",
]);

export function tokens(text: string): Set<string> {
	const words = text
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word.length >= 3 && !STOPWORDS.has(word));

	return new Set(words);
}

export function similarity(left: string, right: string): number {
	const a = tokens(left);
	const b = tokens(right);

	if (a.size === 0 || b.size === 0) {
		return 0;
	}

	let shared = 0;
	for (const token of a) {
		if (b.has(token)) {
			shared += 1;
		}
	}

	return shared / (a.size + b.size - shared);
}

export function entryText(entry: Pick<MemoryEntry, "title" | "description">): string {
	return `${entry.title} ${entry.description}`;
}

export interface SimilarEntry {
	entry: MemoryEntry;
	score: number;
}

export function similarEntries(
	entries: ReadonlyArray<MemoryEntry>,
	candidate: Pick<MemoryEntry, "title" | "description">,
	excludeId?: string,
): SimilarEntry[] {
	return entries
		.filter((entry) => entry.id !== excludeId)
		.map((entry) => ({ entry, score: similarity(entryText(entry), entryText(candidate)) }))
		.filter((match) => match.score >= SIMILAR_SCORE)
		.sort((left, right) => right.score - left.score);
}

export function duplicatePairs(
	entries: ReadonlyArray<MemoryEntry>,
): Array<{ a: MemoryEntry; b: MemoryEntry; score: number }> {
	const pairs: Array<{ a: MemoryEntry; b: MemoryEntry; score: number }> = [];

	for (let i = 0; i < entries.length; i += 1) {
		const left = entries[i];
		if (!left) {
			continue;
		}

		for (let j = i + 1; j < entries.length; j += 1) {
			const right = entries[j];
			if (!right) {
				continue;
			}

			const score = similarity(entryText(left), entryText(right));
			if (score >= DUPLICATE_SCORE) {
				pairs.push({ a: left, b: right, score });
			}
		}
	}

	return pairs.sort((left, right) => right.score - left.score);
}

function budgetError(next: ReadonlyArray<MemoryEntry>): string | undefined {
	const { lines, bytes } = indexMetrics(next);
	const problems: string[] = [];

	if (lines > INDEX_LIMIT_LINES) {
		problems.push(`${lines} lines (limit ${INDEX_LIMIT_LINES})`);
	}

	if (bytes > INDEX_LIMIT_BYTES) {
		problems.push(`${formatBytes(bytes)} (limit ${formatBytes(INDEX_LIMIT_BYTES)})`);
	}

	if (problems.length === 0) {
		return undefined;
	}

	const largest = [...next]
		.sort((left, right) => right.bytes - left.bytes)
		.slice(0, 3)
		.map((entry) => `${entry.id} (${formatBytes(entry.bytes)})`)
		.join(", ");

	return `Index would reach ${problems.join(" and ")}. Merge or delete: ${largest}.`;
}

function validateTitle(title: string): string {
	const trimmed = title.trim();
	if (!trimmed) {
		throw new Error("title must not be empty.");
	}
	if (trimmed.length > MAX_TITLE_CHARS) {
		throw new Error(`title is ${trimmed.length} characters (limit ${MAX_TITLE_CHARS}).`);
	}
	return trimmed;
}

function validateDescription(description: string): string {
	const trimmed = description.trim().replace(/\s+/g, " ");
	if (!trimmed) {
		throw new Error("description must not be empty.");
	}
	if (trimmed.length > MAX_DESCRIPTION_CHARS) {
		throw new Error(`description is ${trimmed.length} characters (limit ${MAX_DESCRIPTION_CHARS}).`);
	}
	return trimmed;
}

function validateBody(body: string): string {
	const trimmed = body.trim();
	if (!trimmed) {
		throw new Error("body must not be empty.");
	}
	if (trimmed.length > MAX_BODY_CHARS) {
		throw new Error(`body is ${trimmed.length} characters (limit ${MAX_BODY_CHARS}).`);
	}
	return trimmed;
}

function duplicateCheck(
	entries: ReadonlyArray<MemoryEntry>,
	candidate: Pick<MemoryEntry, "title" | "description">,
	allowDuplicate: boolean,
	excludeId?: string,
): string[] {
	const [closest] = similarEntries(entries, candidate, excludeId);

	if (!closest) {
		return [];
	}

	if (closest.score >= DUPLICATE_SCORE && !allowDuplicate) {
		const verb = excludeId ? "is already close to" : "already covers this";
		throw new Error(
			`A memory with id "${closest.entry.id}" (score ${closest.score.toFixed(2)}) ${verb}. Use { action: "update", id: "${closest.entry.id}" }, or set allowDuplicate: true if this is a different rule.`,
		);
	}

	return [`Similar to "${closest.entry.id}" (score ${closest.score.toFixed(2)}). Merge the entries or delete one.`];
}

export async function addMemory(root: string, input: AddInput): Promise<MutationResult> {
	const entries = await readIndex(root);
	const title = validateTitle(input.title);
	const description = validateDescription(input.description);
	const body = validateBody(input.body);
	const id = slugify(title);

	if (entries.some((entry) => entry.id === id)) {
		throw new Error(`A memory with id "${id}" exists. Use { action: "update", id: "${id}" }.`);
	}

	const warnings = duplicateCheck(entries, { title, description }, input.allowDuplicate === true);
	const entry: MemoryEntry = {
		id,
		title,
		description,
		type: input.type,
		modified: new Date().toISOString(),
		bytes: Buffer.byteLength(body),
	};
	const next = [...entries, entry];
	const problem = budgetError(next);

	if (problem) {
		throw new Error(problem);
	}

	await writeAtomic(bodyPath(root, id), renderBody(title, body));
	await writeAtomic(indexPath(root), renderIndex(next));

	return { action: "add", entries: next, entry, warnings };
}

export async function updateMemory(root: string, input: UpdateInput): Promise<MutationResult> {
	const entries = await readIndex(root);
	const current = entries.find((entry) => entry.id === input.id);

	if (!current) {
		throw new Error(`No memory "${input.id}". Run memory_query { action: "list" }.`);
	}

	const title = input.title === undefined ? current.title : validateTitle(input.title);
	const description = input.description === undefined ? current.description : validateDescription(input.description);
	const type = input.type ?? current.type;
	const body = input.body === undefined ? undefined : validateBody(input.body);
	const changedTitle = title !== current.title || description !== current.description;
	const warnings = changedTitle
		? duplicateCheck(entries, { title, description }, input.allowDuplicate === true, current.id)
		: [];
	const entry: MemoryEntry = {
		...current,
		title,
		description,
		type,
		modified: new Date().toISOString(),
		bytes: body === undefined ? current.bytes : Buffer.byteLength(body),
	};
	const next = entries.map((item) => (item.id === current.id ? entry : item));
	const problem = budgetError(next);

	if (problem) {
		throw new Error(problem);
	}

	if (body !== undefined) {
		await writeAtomic(bodyPath(root, current.id), renderBody(title, body));
	}

	await writeAtomic(indexPath(root), renderIndex(next));

	return { action: "update", entries: next, entry, warnings };
}

export async function deleteMemory(root: string, id: string): Promise<MutationResult> {
	const entries = await readIndex(root);
	const removed = entries.find((entry) => entry.id === id);

	if (!removed) {
		const known = entries
			.map((entry) => entry.id)
			.slice(0, 5)
			.join(", ");
		throw new Error(`No memory "${id}".${known ? ` Known ids: ${known}.` : ""}`);
	}

	const next = entries.filter((entry) => entry.id !== id);

	await rm(bodyPath(root, id), { force: true });
	await writeAtomic(indexPath(root), renderIndex(next));

	return { action: "delete", entries: next, removed, warnings: [] };
}

export async function readMemory(root: string, id: string): Promise<MemoryBody> {
	const entries = await readIndex(root);
	const entry = entries.find((item) => item.id === id);

	if (!entry) {
		throw new Error(`No memory "${id}". Run memory_query { action: "list" }.`);
	}

	const body = await readFile(bodyPath(root, id), "utf8").catch(() => "");

	if (!body) {
		throw new Error(
			`Memory "${id}" has no body file. Run memory { action: "delete", id: "${id}" } and record it again.`,
		);
	}

	return { entry, body: body.trim() };
}

export function isInside(root: string, target: string): boolean {
	const base = resolve(root);
	const candidate = resolve(target);
	const rel = relative(base, candidate);

	if (rel === "") {
		return true;
	}

	return !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`);
}

export function deriveDescription(body: string): string {
	const paragraphs = body
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0 && !part.startsWith("#"));

	const source = paragraphs.find((part) => !/^(why|how to apply):/i.test(part)) ?? paragraphs[0] ?? "";
	const sentence = source.split(/(?<=[.!?])\s/)[0] ?? source;

	return sentence.replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION_CHARS);
}
