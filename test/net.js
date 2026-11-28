// Keeps the unit tests off the network and apart from each other. Imported
// by every test file but the live smoke test (and only in the main thread,
// not in the runtimes of test/runtimes.js).
//
// - globalThis.fetch starts as one that throws: a test that wants answers
//   puts its own fake in place. Only HONGGUO_LIVE=1 leaves the real one.
// - Every fetch through globalThis.fetch is counted while it is out, and
//   after each test the file waits until none has been out for a while, so
//   that work a call left behind (a calendar page read to the end, a device
//   registration) finishes before the next test installs its host.
import { afterEach } from "node:test";

const QUIET_MS = 30;
const SETTLE_LIMIT_MS = 10_000;

let impl = globalThis.fetch;
let out = 0;
let lastDone = 0;

if (process.env.HONGGUO_LIVE !== "1") {
  impl = async (url) => {
    throw new Error(`the unit tests do not use the network: ${url}`);
  };
}

function counted(fn) {
  return async (...args) => {
    out++;
    try {
      return await fn(...args);
    } finally {
      out--;
      lastDone = Date.now();
    }
  };
}

let wrapped = counted(impl);
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  enumerable: true,
  get: () => wrapped,
  set: (fn) => {
    impl = fn;
    wrapped = counted(fn);
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// settle waits until no fetch is out and none has finished for QUIET_MS.
export async function settle() {
  const start = Date.now();
  for (;;) {
    await sleep(QUIET_MS);
    if (out === 0 && Date.now() - lastDone >= QUIET_MS) return;
    if (Date.now() - start > SETTLE_LIMIT_MS) {
      throw new Error(`${out} request(s) still out ${SETTLE_LIMIT_MS} ms after the test`);
    }
  }
}

afterEach(settle);
