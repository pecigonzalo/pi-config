import { createHash } from "node:crypto";

const MAX_CYCLE_LENGTH = 4;
const REQUIRED_CYCLE_REPEATS = 3;

interface RecordedCall {
	signature: string;
	toolName: string;
}

export interface DetectedToolCycle {
	readonly fingerprint: string;
	readonly period: number;
	readonly repeats: number;
	readonly tools: readonly string[];
}

function stableJson(value: unknown): string {
	const serialized = JSON.stringify(value, (_key, current: unknown) => {
		if (current === null || typeof current !== "object" || Array.isArray(current)) {
			return current;
		}

		const entries = Object.entries(current).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return Object.fromEntries(entries);
	});

	return serialized ?? String(value);
}

export function toolSignature(toolName: string, input: unknown): string {
	const digest = createHash("sha256").update(stableJson(input)).digest("hex");
	return `${toolName}:${digest}`;
}

function cycleFingerprint(calls: readonly RecordedCall[]): string {
	const signatures = calls.map((call) => call.signature);
	const rotations = signatures.map((_, index) => [...signatures.slice(index), ...signatures.slice(0, index)]);
	const canonicalCycle = rotations.map((rotation) => JSON.stringify(rotation)).sort()[0] ?? "[]";
	return createHash("sha256").update(canonicalCycle).digest("hex");
}

export class ToolCycleDetector {
	private readonly history: RecordedCall[] = [];

	record(toolName: string, input: unknown): DetectedToolCycle | undefined {
		this.history.push({ toolName, signature: toolSignature(toolName, input) });

		const maxEntries = MAX_CYCLE_LENGTH * REQUIRED_CYCLE_REPEATS;
		if (this.history.length > maxEntries) {
			this.history.splice(0, this.history.length - maxEntries);
		}

		return this.findCycle();
	}

	reset(): void {
		this.history.length = 0;
	}

	private findCycle(): DetectedToolCycle | undefined {
		const length = this.history.length;
		for (let period = 1; period <= MAX_CYCLE_LENGTH; period++) {
			if (period * REQUIRED_CYCLE_REPEATS > length) continue;

			let repeatedLength = period;
			while (repeatedLength < length) {
				const older = this.history[length - 1 - repeatedLength];
				const newer = this.history[length - 1 - repeatedLength + period];
				if (older?.signature !== newer?.signature) break;
				repeatedLength++;
			}

			const repeats = Math.floor(repeatedLength / period);
			if (repeats >= REQUIRED_CYCLE_REPEATS) {
				const calls = this.history.slice(length - period);
				return {
					fingerprint: cycleFingerprint(calls),
					period,
					repeats,
					tools: calls.map((call) => call.toolName),
				};
			}
		}
		return undefined;
	}
}
