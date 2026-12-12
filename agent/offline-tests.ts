/**
 * Test preload. Tests must not touch the network.
 *
 * Every call to fetch fails at once with the URL it tried. A test that needs a server fails here,
 * in the suite, and not later in CI or on a machine with no network. Tests that need HTTP results
 * inject a fetch function or replace this global themselves.
 */
globalThis.fetch = ((input: unknown) => {
	const target = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
	throw new Error(`Test attempted network access: ${target}`);
}) as unknown as typeof globalThis.fetch;
