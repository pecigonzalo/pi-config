import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { SandboxRuntimeAdapter } from "./sandbox";
import type { SandboxManagerLike } from "./shared";

const scratch = mkdtempSync(path.join(tmpdir(), "pi-sandbox-env-"));

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function passthroughManager(): SandboxManagerLike {
	return {
		initialize: async () => {},
		reset: async () => {},
		wrapWithSandbox: async (command) => command,
	};
}

describe("sandboxed bash operations", () => {
	it("forwards the caller environment into the sandboxed command", async () => {
		const adapter = new SandboxRuntimeAdapter(passthroughManager());
		const operations = adapter.createBashOperations({
			config: {},
			tmpDir: path.join(scratch, "tmp"),
		});
		let output = "";
		const result = await operations.exec("printf '%s' \"$PI_MODEL\"", process.cwd(), {
			onData: (chunk) => {
				output += chunk.toString("utf8");
			},
			env: { ...process.env, PI_MODEL: "sandboxed-model" },
		});

		expect(result.exitCode).toBe(0);
		expect(output).toBe("sandboxed-model");
	});
});
