/**
 * Pi's JSONC dialect: `//` line comments and trailing commas, nothing else.
 *
 * Kept local to this extension: pi does not export its own helper, and sharing a parser
 * across extensions would couple them for six lines of code.
 */
export function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail: string | undefined) =>
			tail === undefined ? match : tail,
		);
}

export function parseJsonc(text: string): unknown {
	return JSON.parse(stripJsonComments(text));
}
