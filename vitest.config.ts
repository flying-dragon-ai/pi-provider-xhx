import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		testTimeout: 20_000,
		hookTimeout: 20_000,
		// The request throttle is on by default; tests do not need it.
		env: {
			XHX_MIN_INTERVAL_MS: "0",
			// Never read the operator's real device store: a test that saw a bound
			// record would send that account's device id to the mock upstream.
			XHX_DEVICE_STORE: join(tmpdir(), "pi-provider-xhx-test-device.json"),
		},
	},
});
