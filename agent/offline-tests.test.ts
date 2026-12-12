import { describe, expect, test } from "bun:test";

describe("offline test guard", () => {
	test("blocks a real network call", () => {
		expect(() => fetch("https://example.com")).toThrow("Test attempted network access");
	});
});
