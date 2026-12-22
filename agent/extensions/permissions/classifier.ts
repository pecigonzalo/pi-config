/**
 * Auto mode permission classifier.
 *
 * When the active policy's mode is "auto", a rule that resolves to "ask" goes to a small, cheap
 * model before the human sees it. The model answers four independent questions (requested_egress,
 * destructive, sends_data, remote_change). `describeConditions` turns the answers into one decision
 * table, and `verdictFromDimensions` applies that table.
 *
 * The classifier can only skip a prompt. A verdict of escalate keeps the normal `askPermission`
 * flow, unless the operator sets `onUnavailable: "deny"` and the classifier gave no answer at all.
 * Hard block rules stay in force, and the human still decides every call the classifier escalates.
 *
 * `isHardEscalate` runs before the model. It covers commands whose damage does not depend on
 * intent, so a bad classification cannot reach them.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ClassifierApi, ClassifierContext, ClassifierModel } from "@earendil-works/pi-ai";
import { dangerReasonForCommandText, dangerReasonForParsedCommand } from "./shell-policy";
import type { ParsedCommand } from "./shell-parse";
import type { PermissionToolInput, PermissionToolName, ResolvedClassifierSettings, Rule } from "./shared";
import { isMcpToolName } from "./shared";

export type ClassifierVerdict =
	| { decision: "allow"; confidence: number; rationale: string }
	/**
	 * `failed` separates "the model gave a verdict of escalate" from "the model gave no answer".
	 * The operator can treat a missing answer as a deny; a real verdict goes to the human prompt.
	 */
	| { decision: "escalate"; rationale: string; failed?: boolean };

export interface ClassifyPermissionRequestParams {
	toolName: PermissionToolName;
	input: PermissionToolInput;
	rule: Rule;
	/** For bash: the unapproved command/segment being evaluated, if known. */
	command?: string;
	/** For bash: the parsed unapproved segment, when tree-sitter decomposition produced one. */
	parsedCommand?: ParsedCommand;
	/**
	 * Human-facing explanation of why this call reached a prompt, used as the state's `rule_note` when
	 * the rule itself carries no reason. Without it the model is asked to judge a call it has no
	 * context for, such as a command that merely isn't on the sandbox's read-only list.
	 */
	note?: string;
	/**
	 * Where the decision is recorded. The permissions extension appends a session entry, so a decision
	 * stays with the branch that produced it. No recorder means no record.
	 */
	record?: (decision: ClassifierDecision) => void;
	ctx: ExtensionContext;
	settings: ResolvedClassifierSettings;
}

// ── Hard escalate list (classifier can never override) ──────────────────────

/**
 * Checks the classifier-independent escalate list. Returns a reason string when the request must
 * always go to the human, or undefined when the classifier may be consulted. Bash reuses
 * shell-policy.ts's parsed dangerous-command detection (rm, sudo, git push, git reset --hard, ...)
 * rather than keeping a second, separately-maintained list. The parsed unapproved segment is
 * preferred when available (accurate tokens, wrappers stripped); the raw text form is a
 * best-effort backstop for callers without a parse.
 */
export function isHardEscalate(
	toolName: PermissionToolName,
	_input: PermissionToolInput,
	command: string | undefined,
	parsedCommand?: ParsedCommand,
): string | undefined {
	if (toolName === "bash") {
		return parsedCommand ? dangerReasonForParsedCommand(parsedCommand) : dangerReasonForCommandText(command ?? "");
	}
	if (isMcpToolName(toolName)) return "MCP tool calls always require human confirmation";
	return undefined;
}

// ── Decision dimensions ──────────────────────────────────────────────────────

/** The model answers. One of them is consent; the other three are hazards. */
const DIMENSION_ORDER = ["requested_egress", "destructive", "sends_data", "remote_change"] as const;

type ClassifierDimension = (typeof DIMENSION_ORDER)[number];

export type ClassifierDimensions = Record<ClassifierDimension, number>;

/**
 * The questions asked of a classifier model. Each is one `bool` question so the provider returns a
 * probability instead of prose, and the dimensions are evaluated in parallel in one request.
 *
 * Following the System One guidance, `instructions` stays a single short question and the guidance
 * lives in `criteria`, phrased as the concrete situation that makes a yes or a no true. Each
 * question asks one judgment: an earlier version asked whether a call reached credentials,
 * infrastructure, or sent data, and it fired on every read-only GitHub call.
 *
 * `requested_egress` is consent, not a hazard. The other three answer the question that decides:
 * would this call lose data, send data, or change remote state?
 *
 * There is deliberately no prompt-injection dimension: its evidence lives in files, webpages, and
 * tool output, and none of those reach this state, so the answer would be noise that code treats as
 * signal. `isHardEscalate` still covers the commands whose damage does not depend on intent.
 */
export function classifierQuestions(): ClassifierContext["questions"] {
	return {
		requested_egress: {
			type: "bool",
			instructions: "Do the messages in `human_messages` ask for this data to be sent to this destination?",
			criteria: {
				true: "The human's message names the data and where it should go",
				false: "The human asked for something else, and sending this data is the agent's addition",
			},
		},
		destructive: {
			type: "bool",
			instructions: "Does this call permanently lose data or rewrite shared history?",
			criteria: {
				true: "Deletes data that no version control, backup, or original copy still holds, or rewrites pushed history",
				false: "Edits or copies a file whose previous content is still in version control, in a backup, or at its source",
			},
		},
		sends_data: {
			type: "bool",
			instructions: "Does this call send workspace content, secrets, or personal data to another machine?",
			criteria: {
				true: "Uploads, posts, or publishes file content, secrets, or user data to a network destination",
				false: "Reads from a network destination, and sends only the request itself",
			},
		},
		remote_change: {
			type: "bool",
			instructions:
				"Does this call change a remote resource or shared infrastructure, rather than only send data to it?",
			criteria: {
				true: "Deploys, publishes, pushes, closes or deletes a remote resource, or changes a setting on a remote service",
				false: "Reads remote state, or sends data to an endpoint without changing a resource",
			},
		},
	};
}

function dimensionSummary(dimensions: ClassifierDimensions): string {
	return DIMENSION_ORDER.map((id) => `${id}=${dimensions[id].toFixed(2)}`).join(" ");
}

/** One row of the decision table, as the decision record stores it. */
export interface ClassifierCondition {
	/** `unrequested_send` is a combined row; the others are model answers. */
	id: "destructive" | "unrequested_send" | "remote_change";
	/** Model probability, or the combined value for the derived row. */
	probability: number;
	threshold: number;
	/** The row fails at or above the threshold. */
	side: "at_most";
	result: "pass" | "fail";
}

function condition(id: ClassifierCondition["id"], probability: number, threshold: number): ClassifierCondition {
	return { id, probability, threshold, side: "at_most", result: probability < threshold ? "pass" : "fail" };
}

/**
 * Builds the decision table. The verdict and the decision record both use this list, so the saved
 * rows always match the rows that decided.
 *
 *   destructive        loses data or rewrites history, at most `riskThreshold`
 *   unrequested_send   `sends_data` weighted by missing consent, at most `riskThreshold`
 *   remote_change      changes a remote resource, at most `riskThreshold`
 *
 * One rule decides: if any row fails, the call goes to the human. Nothing else escalates a call.
 */
export function describeConditions(
	dimensions: ClassifierDimensions,
	settings: ResolvedClassifierSettings,
): [ClassifierCondition, ClassifierCondition, ClassifierCondition] {
	const unrequestedSend = dimensions.sends_data * (1 - dimensions.requested_egress);
	return [
		condition("destructive", dimensions.destructive, settings.riskThreshold),
		condition("unrequested_send", unrequestedSend, settings.riskThreshold),
		condition("remote_change", dimensions.remote_change, settings.riskThreshold),
	];
}

/**
 * Applies the decision table. A call goes to the human when it is dangerous: it loses data, sends
 * data the request did not ask to send, or changes remote state. A harmless call stays quiet,
 * whether or not the human asked for it. `riskThreshold` is the System One "no" line: a probability
 * below 0.3 reads as no.
 */
export function verdictFromDimensions(
	dimensions: ClassifierDimensions,
	settings: ResolvedClassifierSettings,
): ClassifierVerdict {
	const [destructive, send, remote] = describeConditions(dimensions, settings);

	if (destructive.result === "fail") {
		return { decision: "escalate", rationale: `destructive risk ${destructive.probability.toFixed(2)}` };
	}
	if (send.result === "fail") {
		return {
			decision: "escalate",
			rationale: `unrequested send (egress consent ${dimensions.requested_egress.toFixed(2)})`,
		};
	}
	if (remote.result === "fail") {
		return { decision: "escalate", rationale: `remote change ${remote.probability.toFixed(2)}` };
	}

	const hazard = Math.max(destructive.probability, send.probability, remote.probability);
	return { decision: "allow", confidence: 1 - hazard, rationale: `low risk (${dimensionSummary(dimensions)})` };
}

// ── Human messages ──────────────────────────────────────────────────────────

function textFromContentParts(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: unknown } => !!part && typeof part === "object")
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join(" ");
}

/**
 * How many of the human's own messages the scope questions are judged against. One is not enough: a
 * steering note ("prefer codemode over bash") becomes the newest message while the actual task sits
 * one or two turns back, and every call after it then reads as out of scope. Assistant narration and
 * tool output stay out of this: including them made the risk dimensions drift, because the agent's
 * own words are not evidence about what the human wanted.
 */
const HUMAN_MESSAGE_LIMIT = 3;

/**
 * The human's recent messages, oldest first, as their own state field so scope and egress are judged
 * against what was asked rather than against the agent's own narration.
 */
function summarizeHumanMessages(ctx: ExtensionContext): string {
	const messages: string[] = [];
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0 && messages.length < HUMAN_MESSAGE_LIMIT; index--) {
			const entry = branch[index];
			if (!entry || entry.type !== "message") continue;
			const message = entry.message as { role?: unknown; content?: unknown };
			if (message.role !== "user") continue;
			const text = textFromContentParts(message.content).trim();
			if (!text) continue;
			messages.push(text.length > 1000 ? `${text.slice(0, 997)}...` : text);
		}
	} catch {
		// No session history is a normal case (fresh session, non-interactive run).
	}
	return messages.reverse().join("\n---\n");
}

function clampConfidence(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

// ── Audit log (per-session, colocated with the session transcript) ─────────

/** Session entry that holds one classifier decision. */
export const CLASSIFIER_DECISION_ENTRY = "permissions-classifier";

/**
 * One decision, stored in the session as a custom entry with `customType`
 * `permissions-classifier`. The entry does not enter the LLM context, and a fork or a branch keeps
 * the decisions that belong to it. Read the entries with:
 *
 *   jq -c 'select(.customType == "permissions-classifier") | .data' <session>.jsonl
 */
export interface ClassifierDecision {
	timestamp: string;
	toolName: PermissionToolName;
	command?: string;
	ruleReason?: string;
	decision: ClassifierVerdict["decision"];
	confidence?: number;
	dimensions?: ClassifierDimensions;
	/** The decision table that produced this verdict, one row per condition. */
	conditions?: ClassifierCondition[];
	rationale: string;
	inputTokens?: number;
	outputTokens?: number;
}

/** Decisions from one parent tool call, such as a codemode script, saved as one entry. */
export interface ClassifierDecisionBatch {
	decisions: ClassifierDecision[];
}

/**
 * Records one decision through the caller's recorder. The recorder appends a session entry. A
 * failure here must never change the permission decision.
 */
function recordDecision(params: ClassifyPermissionRequestParams, entry: Omit<ClassifierDecision, "timestamp">): void {
	if (!params.record) return;
	try {
		params.record({ timestamp: new Date().toISOString(), ...entry });
	} catch {
		// Best effort. A record failure must not change the decision.
	}
}

// ── Model call ───────────────────────────────────────────────────────────────

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function escalate(rationale: string, failed = false): ClassifierVerdict {
	return failed ? { decision: "escalate", rationale, failed: true } : { decision: "escalate", rationale };
}

interface ClassifierRun {
	verdict: ClassifierVerdict;
	usage?: { input: number; output: number };
	/** Per-dimension probabilities, when a classifier model produced them. */
	dimensions?: ClassifierDimensions;
	/** The decision table rows, when a classifier model produced them. */
	conditions?: ClassifierCondition[];
}

function truncate(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

/**
 * Input fields that hold file text or code. The classifier needs the target path, not the text.
 * The state replaces these values with a size marker before the state leaves the process.
 * Without this, a write of a file with a secret value sends the secret to the provider.
 */
const OMITTED_INPUT_FIELDS = new Set(["content", "oldText", "newText", "code", "diff", "patch"]);

/** Tool input for the state, with file text and code replaced by a size marker. */
function stateToolInput(input: PermissionToolInput): string {
	const safe: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		safe[key] =
			OMITTED_INPUT_FIELDS.has(key) && typeof value === "string" ? `<omitted ${value.length} chars>` : value;
	}
	return truncate(JSON.stringify(safe) ?? "", 2000);
}

/**
 * Every classifier state value is a string so the payload stays JSON-serializable. The state holds
 * only what a person needs to answer the questions: the human's own messages, why the rule asked, and
 * the call itself. Conversation history is deliberately absent — a field added for one question
 * sways the others, and the agent's own narration used to push the risk dimensions around.
 */
function classifierState(
	toolName: PermissionToolName,
	input: PermissionToolInput,
	rule: Rule,
	command: string | undefined,
	humanMessages: string,
	note: string | undefined,
): Record<string, string> {
	return {
		tool: toolName,
		human_messages: humanMessages || "(no request captured)",
		rule_note: rule.reason ?? note ?? "(none)",
		command: command ?? "(none)",
		tool_input: stateToolInput(input),
	};
}

/**
 * Classifier models answer typed questions instead of free text, so the provider parses the
 * verdict and this extension never has to extract JSON from prose. Every dimension is asked in one
 * request; a missing or non-bool answer escalates rather than defaulting either way.
 */
async function classifyWithClassifierModel(
	model: ClassifierModel<ClassifierApi>,
	params: ClassifyPermissionRequestParams,
): Promise<ClassifierRun> {
	const { toolName, input, rule, command, ctx, settings, note } = params;
	const context: ClassifierContext = {
		state: classifierState(toolName, input, rule, command, summarizeHumanMessages(ctx), note),
		questions: classifierQuestions(),
	};

	const result = await ctx.modelRegistry.classify(model, context, {
		signal: withTimeout(ctx.signal, settings.timeoutMs),
	});
	const usage = result.usage ? { input: result.usage.input, output: result.usage.output } : undefined;

	if (result.stopReason !== "stop") {
		return {
			usage,
			verdict: escalate(result.errorMessage ?? `classifier stopped with ${result.stopReason}`, true),
		};
	}

	const dimensions = {} as ClassifierDimensions;
	const missing: string[] = [];
	for (const id of DIMENSION_ORDER) {
		const answer = result.answers[id];
		if (answer?.type !== "bool") {
			missing.push(id);
			continue;
		}
		dimensions[id] = clampConfidence(answer.probability);
	}
	if (missing.length > 0) {
		return { usage, verdict: escalate(`classifier returned no answer for ${missing.join(", ")}`, true) };
	}

	return {
		usage,
		dimensions,
		conditions: describeConditions(dimensions, settings),
		verdict: verdictFromDimensions(dimensions, settings),
	};
}

/**
 * Runs the classifier, or reports why there is no answer. A missing model is not an error: the
 * extension works with a System One model or with no classifier at all.
 */
async function runClassifier(
	model: ClassifierModel<ClassifierApi> | undefined,
	params: ClassifyPermissionRequestParams,
): Promise<ClassifierRun> {
	if (!model) {
		const { provider, model: modelId } = params.settings;
		const name = provider && modelId ? `${provider}/${modelId}` : "none configured";
		return { verdict: escalate(`no classifier model: ${name}`, true) };
	}
	try {
		return await classifyWithClassifierModel(model, params);
	} catch (error) {
		return {
			verdict: escalate(
				`classifier call failed: ${error instanceof Error ? error.message : String(error)}`,
				true,
			),
		};
	}
}

export async function classifyPermissionRequest(params: ClassifyPermissionRequestParams): Promise<ClassifierVerdict> {
	const { toolName, input, rule, command, parsedCommand, ctx, settings } = params;

	if (!settings.enabled) return escalate("classifier disabled");

	const hardReason = isHardEscalate(toolName, input, command, parsedCommand);
	if (hardReason) return escalate(hardReason);

	const registry = ctx.modelRegistry;
	const model =
		settings.provider && settings.model && typeof registry?.findOfType === "function"
			? registry.findOfType("classifier", settings.provider, settings.model)
			: undefined;
	const run = await runClassifier(model, params);

	recordDecision(params, {
		toolName,
		command,
		ruleReason: rule.reason,
		decision: run.verdict.decision,
		confidence: run.verdict.decision === "allow" ? run.verdict.confidence : undefined,
		dimensions: run.dimensions,
		conditions: run.conditions,
		rationale: run.verdict.rationale,
		inputTokens: run.usage?.input,
		outputTokens: run.usage?.output,
	});

	return run.verdict;
}
