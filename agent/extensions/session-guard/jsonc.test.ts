import { describe, expect, it } from "bun:test";
import { parseJsonc } from "./jsonc";

describe("parseJsonc", () => {
	it("strips line comments and trailing commas", () => {
		expect(
			parseJsonc(`{
				// comment
				"a": 1,
				"b": [1, 2,],
			}`),
		).toEqual({ a: 1, b: [1, 2] });
	});

	it("leaves string literals untouched", () => {
		expect(parseJsonc('{"url": "https://example.com//x", "tpl": "a,}",}')).toEqual({
			url: "https://example.com//x",
			tpl: "a,}",
		});
	});

	it("keeps escaped quotes inside strings", () => {
		expect(parseJsonc('{"a": "q\\"//",}')).toEqual({ a: 'q"//' });
	});

	it("rejects block comments, which pi does not support either", () => {
		expect(() => parseJsonc('{/* nope */"a": 1}')).toThrow();
	});
});
