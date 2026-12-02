import { describe, expect, it } from "vitest";
import { describeError, isTimeoutFailure, isTransportFailure } from "../src/errors.ts";

describe("describeError", () => {
	it("keeps the cause chain that fetch hides", () => {
		const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
		const error = new TypeError("fetch failed", { cause });
		expect(describeError(error)).toBe("fetch failed <- other side closed (code=UND_ERR_SOCKET)");
	});

	it("includes syscall and hostname when present", () => {
		const cause = Object.assign(new Error("connect ECONNREFUSED"), {
			code: "ECONNREFUSED",
			syscall: "connect",
			hostname: "127.0.0.1",
			port: 10809,
		});
		expect(describeError(new TypeError("fetch failed", { cause }))).toContain("hostname=127.0.0.1");
		expect(describeError(new TypeError("fetch failed", { cause }))).toContain("port=10809");
	});

	it("stops at a bounded depth", () => {
		let error: Error = new Error("level-0");
		for (let index = 1; index <= 8; index += 1) error = new Error(`level-${index}`, { cause: error });
		const text = describeError(error);
		expect(text).toContain("level-8");
		expect(text).not.toContain("level-0");
	});

	it("handles non-Error values", () => {
		expect(describeError("plain text")).toBe("plain text");
		expect(describeError(undefined)).toBe("");
		expect(describeError(42)).toBe("42");
	});
});

describe("failure classification", () => {
	it("recognises transport failures", () => {
		expect(isTransportFailure("fetch failed <- other side closed (code=UND_ERR_SOCKET)")).toBe(true);
		expect(isTransportFailure("read ECONNRESET")).toBe(true);
		expect(isTransportFailure("上游错误：code=200108 blocked")).toBe(false);
	});

	it("recognises timeouts", () => {
		expect(isTimeoutFailure("The operation was aborted due to timeout")).toBe(true);
		expect(isTimeoutFailure("TimeoutError: signal timed out")).toBe(true);
		expect(isTimeoutFailure("上游响应缺少 choices")).toBe(false);
	});
});
