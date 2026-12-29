import { describe, expect, test } from "bun:test";
import { executeWebfetch, WebfetchParams } from "./webfetch";

describe("WebfetchParams", () => {
	test("documents the supported timeout range without unsupported schema keywords", () => {
		const timeout = (WebfetchParams as { properties: { timeout: { description?: string } } }).properties.timeout;
		expect(timeout.description).toContain("1..120");
		expect(timeout).not.toHaveProperty("minimum");
		expect(timeout).not.toHaveProperty("maximum");
		expect(timeout).not.toHaveProperty("multipleOf");
	});
});

describe("executeWebfetch", () => {
	test("converts html to markdown by default", async () => {
		const result = await executeWebfetch(
			{ url: "https://example.com/docs" },
			{
				fetchImpl: async () =>
					new Response(
						"<html><head><title>Example Docs</title></head><body><h1>Hello</h1><p>world</p></body></html>",
						{
							status: 200,
							headers: { "content-type": "text/html; charset=utf-8" },
						},
					),
			},
		);

		expect(result.details.appliedFormat).toBe("markdown");
		expect(result.details.title).toBe("Example Docs");
		expect(result.structuredContent.appliedFormat).toBe("markdown");
		expect(result.structuredContent.finalUrl).toBe("https://example.com/docs");
		expect(result.structuredContent.contentKind).toBe("html");
		expect(result.content[0]?.text).toContain("# Hello");
		expect(result.content[0]?.text).toContain("world");
	});

	test("returns plain text for non-html content", async () => {
		const result = await executeWebfetch(
			{ url: "https://example.com/plain.txt", format: "text" },
			{
				fetchImpl: async () =>
					new Response("alpha\n\nbeta\n", {
						status: 200,
						headers: { "content-type": "text/plain" },
					}),
			},
		);

		expect(result.details.appliedFormat).toBe("text");
		expect(result.content[0]?.text).toContain("alpha");
		expect(result.content[0]?.text).toContain("beta");
	});

	test("leaves out-of-range numeric HTML entities intact instead of throwing", async () => {
		const result = await executeWebfetch(
			{ url: "https://example.com/bad-entity" },
			{
				fetchImpl: async () =>
					new Response("<html><head><title>&#x110000;</title></head><body><p>&#x110000;</p></body></html>", {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8" },
					}),
			},
		);

		expect(result.details.title).toBe("&#x110000;");
		expect(result.content[0]?.text).toBeTruthy();
	});

	test("flags responses that exceed the raw size cap", async () => {
		const result = await executeWebfetch(
			{ url: "https://example.com/big" },
			{
				fetchImpl: async () =>
					new Response("a".repeat(2 * 1024 * 1024 + 128), {
						status: 200,
						headers: { "content-type": "text/plain" },
					}),
			},
		);

		expect(result.details.responseTruncated).toBe(true);
		expect(result.details.responseBytes).toBe(2 * 1024 * 1024);
		expect(result.structuredContent.responseTruncated).toBe(true);
		expect(result.details.warnings.some((warning) => warning.includes("truncated before normalization"))).toBe(
			true,
		);

		const fullOutputPath = result.details.fullOutputPath;
		expect(fullOutputPath).toBeDefined();
		if (fullOutputPath) {
			expect(await Bun.file(fullOutputPath).text()).toHaveLength(2 * 1024 * 1024);
		}
	});

	test("preserves identifiers, paths, and code blocks in text mode", async () => {
		const html = [
			"<html><body>",
			"<p>account_blobs ~/code/foo *.nix ls * ~user/x</p>",
			'<pre><code class="language-bash">goat repo export $ACCOUNTDID &gt; ~/backups/account_data.car</code></pre>',
			'<p><em>emphasis</em> and <strong>strong</strong> and <a href="https://example.com/a_b_c">the docs</a></p>',
			"</body></html>",
		].join("");
		const result = await executeWebfetch(
			{ url: "https://example.com/text-format", format: "text" },
			{
				fetchImpl: async () =>
					new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
			},
		);

		const output = result.content[0]?.text ?? "";
		for (const expected of [
			"account_blobs",
			"~/code/foo",
			"*.nix",
			"ls *",
			"~user/x",
			"goat repo export $ACCOUNTDID > ~/backups/account_data.car",
			"the docs (https://example.com/a_b_c)",
			"emphasis and strong",
		]) {
			expect(output).toContain(expected);
		}
	});

	test("removes page chrome and keeps the content container", async () => {
		const html = [
			"<html><body>",
			"<nav>Navigation</nav>",
			"<header>Site header</header>",
			'<div role="region" aria-label="Service shutdown notice">Shutting down</div>',
			'<div id="content" class="section">',
			"<h1>Doc title</h1>",
			"<h2></h2>",
			`<p>${"Body text stays. ".repeat(20)}</p>`,
			'<img src="data:image/png;base64,AAAA" alt="inline pixel">',
			"<form>Subscribe form</form>",
			"<footer>Footer text</footer>",
			"<aside>Related links</aside>",
			"<svg><text>Icon text</text></svg>",
			"<template>Hidden template</template>",
			'<div aria-hidden="true">Hidden chrome</div>',
			'<a href="/docs"></a>',
			'<a href="/share"><button></button></a>',
			"</div>",
			"</body></html>",
		].join("");
		const result = await executeWebfetch(
			{ url: "https://example.com/chrome" },
			{
				fetchImpl: async () =>
					new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
			},
		);

		const markdown = result.content[0]?.text ?? "";
		expect(markdown).toContain("# Doc title");
		expect(markdown).toContain("Body text stays.");
		expect(markdown).not.toMatch(/^#{1,6}[ \t]*$/m);
		for (const removed of [
			"Navigation",
			"Site header",
			"Shutting down",
			"inline pixel",
			"Subscribe form",
			"Footer text",
			"Related links",
			"Icon text",
			"Hidden template",
			"Hidden chrome",
			"data:image",
		]) {
			expect(markdown).not.toContain(removed);
		}
	});

	test("normalizes from the main subtree when it has substantial text", async () => {
		const paragraph = "Substantial body paragraph. ".repeat(20);
		const html = `<html><body><header>Header chrome</header><div>Outside chrome</div><main><h1>Main heading</h1><p>${paragraph}</p></main><footer>Footer chrome</footer></body></html>`;
		const result = await executeWebfetch(
			{ url: "https://example.com/main" },
			{
				fetchImpl: async () =>
					new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
			},
		);

		const markdown = result.content[0]?.text ?? "";
		expect(markdown).toContain("# Main heading");
		expect(markdown).toContain("Substantial body paragraph.");
		expect(markdown).not.toContain("Outside chrome");
	});

	test("retries once after a transport failure", async () => {
		let attempts = 0;
		const result = await executeWebfetch(
			{ url: "https://example.com/retry" },
			{
				fetchImpl: async () => {
					attempts++;
					if (attempts === 1) throw new Error("fetch failed");
					return new Response("recovered", {
						status: 200,
						headers: { "content-type": "text/plain" },
					});
				},
			},
		);

		expect(attempts).toBe(2);
		expect(result.details.ok).toBe(true);
		expect(result.content[0]?.text).toContain("recovered");
	});

	test("reports transport failure after retries", async () => {
		let attempts = 0;
		await expect(
			executeWebfetch(
				{ url: "https://example.com/fail" },
				{
					fetchImpl: async () => {
						attempts++;
						throw new Error("fetch failed");
					},
				},
			),
		).rejects.toThrow("webfetch failed: fetch failed");
		expect(attempts).toBeGreaterThan(1);
	});

	test("always saves normalized output and exposes its path", async () => {
		const result = await executeWebfetch(
			{ url: "https://example.com/small" },
			{
				fetchImpl: async () =>
					new Response("<p>small body</p>", {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8" },
					}),
			},
		);

		expect(result.details.outputTruncation.truncated).toBe(false);
		expect(result.structuredContent.fullOutputPath).toBeDefined();
		const fullOutputPath = result.structuredContent.fullOutputPath;
		if (fullOutputPath) {
			expect(await Bun.file(fullOutputPath).text()).toContain("small body");
		}
	});

	test("rejects invalid urls", async () => {
		await expect(executeWebfetch({ url: "not-a-url" })).rejects.toThrow("Invalid url");
	});
});
