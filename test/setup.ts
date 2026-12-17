import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * One device store per worker process.
 *
 * Vitest runs test files in parallel workers, and two of them writing the same
 * store raced on Windows (`EPERM` on open). The pid is unique per worker, so
 * each file gets its own store and the suite stops flaking.
 *
 * The store is never the operator's real one: a test that saw a bound record
 * would send that account's device id to the mock upstream.
 */
const store = join(tmpdir(), `pi-provider-xhx-test-device-${process.pid}.json`);
process.env.XHX_DEVICE_STORE = store;
rmSync(store, { force: true });
process.on("exit", () => rmSync(store, { force: true }));
