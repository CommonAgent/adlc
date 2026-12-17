// The wait for outbound internet before a worker job's work starts. The clock is
// a fake one, so nothing here sleeps.
// Run: node --test "test/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForNetwork, waitUntilReachable, NETWORK_WAIT_CEILING_MS } from "../one-message.mjs";

function clock() {
  const c = { t: 0, slept: [] };
  c.now = () => c.t;
  c.sleep = (ms) => { c.slept.push(ms); c.t += ms; };
  return c;
}

test("an answering network is ready on the first try, with no sleep", () => {
  const c = clock();
  const r = waitUntilReachable({ attempt: () => true, sleep: c.sleep, now: c.now });
  assert.deepEqual(r, { ready: true, tries: 1, waitedMs: 0 });
  assert.deepEqual(c.slept, []);
});

test("it succeeds after N failures, backing off 250 ms doubling to 1 s", () => {
  const c = clock();
  let calls = 0;
  const r = waitUntilReachable({ attempt: () => ++calls > 5, sleep: c.sleep, now: c.now });
  assert.equal(r.ready, true);
  assert.equal(r.tries, 6);
  assert.deepEqual(c.slept, [250, 500, 1000, 1000, 1000]);
  assert.equal(r.waitedMs, 3750);
});

test("a failed attempt that takes time counts against the ceiling", () => {
  const c = clock();
  let calls = 0;
  const r = waitUntilReachable({
    attempt: () => { c.t += 2000; return ++calls > 2; }, sleep: c.sleep, now: c.now,
  });
  assert.equal(r.ready, true);
  assert.equal(r.waitedMs, 2000 * 3 + 250 + 500);
});

test("the ceiling is reached: not ready, never waits past it", () => {
  const c = clock();
  let calls = 0;
  const r = waitUntilReachable({ attempt: () => { calls++; return false; }, sleep: c.sleep, now: c.now, ceilingMs: 20_000 });
  assert.equal(r.ready, false);
  assert.equal(r.waitedMs, 20_000);
  assert.equal(r.tries, calls);
  assert.ok(c.slept.every((ms) => ms <= 1000));
  assert.ok(c.t <= 20_000);
});

test("an attempt that throws is a failed attempt, not a crash", () => {
  const c = clock();
  let calls = 0;
  const r = waitUntilReachable({ attempt: () => { if (++calls < 3) throw new Error("boom"); return true; }, sleep: c.sleep, now: c.now });
  assert.equal(r.ready, true);
  assert.equal(r.tries, 3);
});

test("the default ceiling is about twenty seconds", () => {
  assert.equal(NETWORK_WAIT_CEILING_MS, 20_000);
});

test("on a Cloud Run job it logs how long the wait took", () => {
  const c = clock();
  const lines = [];
  let calls = 0;
  const r = waitForNetwork({ CLOUD_RUN_JOB: "brand-reader-worker" }, {
    attempt: () => ++calls > 2, sleep: c.sleep, now: c.now, log: (m, sev) => lines.push([sev ?? "INFO", m]),
  });
  assert.equal(r.ready, true);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], "INFO");
  assert.match(lines[0][1], /^outbound network ready after 0\.8 seconds \(3 tries\)$/);
});

test("when the ceiling passes it says so in one plain line and returns, so the work still starts", () => {
  const c = clock();
  const lines = [];
  const r = waitForNetwork({ CLOUD_RUN_JOB: "x" }, {
    attempt: () => false, sleep: c.sleep, now: c.now, log: (m, sev) => lines.push([sev ?? "INFO", m]),
  });
  assert.equal(r.ready, false);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], "WARNING");
  assert.match(lines[0][1], /^the network was not ready after 20\.0 seconds \(\d+ tries\); starting the work anyway$/);
});

test("off Cloud Run (a host, a test) there is nothing to wait for and no probe is made", () => {
  let probed = false;
  const r = waitForNetwork({}, { attempt: () => { probed = true; return false; }, sleep() {}, log() {} });
  assert.equal(r, null);
  assert.equal(probed, false);
});
