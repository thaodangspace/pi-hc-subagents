import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_WATCHDOG_POLL_MS,
  DEFAULT_WATCHDOG_STRIKES,
  parseParentPid,
  installParentWatchdog,
  processAlive,
  startParentWatchdog,
} from "../../src/child/parent-watchdog.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("parseParentPid accepts a plain pid and rejects junk", () => {
  assert.equal(parseParentPid("4242", 1), 4242);
  assert.equal(parseParentPid(" 4242\n", 1), 4242);
  assert.equal(parseParentPid(undefined, 1), null);
  assert.equal(parseParentPid("", 1), null);
  assert.equal(parseParentPid("0", 1), null);
  assert.equal(parseParentPid("-5", 1), null);
  assert.equal(parseParentPid("12ab", 1), null);
  assert.equal(parseParentPid("4242", 4242), null);
});

test("processAlive reports the current process and a dead pid differently", () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(2 ** 30), false);
});

test("watchdog fires once after the configured strikes", async () => {
  let alive = true;
  let calls = 0;
  const watchdog = startParentWatchdog({
    parentPid: 999_999,
    pollMs: 20,
    strikes: 2,
    isAlive: () => alive,
    onDead: () => {
      calls += 1;
    },
  });

  await sleep(50);
  assert.equal(calls, 0, "an alive parent never triggers the callback");

  alive = false;
  await sleep(120);
  assert.equal(calls, 1, "a dead parent triggers exactly one callback");
  watchdog.stop();
});

test("a transient miss does not fire the callback", async () => {
  const answers = [true, false, true, true, true, true, true, true];
  let index = 0;
  let calls = 0;
  const watchdog = startParentWatchdog({
    parentPid: 999_999,
    pollMs: 10,
    strikes: 2,
    isAlive: () => answers[Math.min(index++, answers.length - 1)] ?? true,
    onDead: () => {
      calls += 1;
    },
  });

  await sleep(100);
  watchdog.stop();
  assert.equal(calls, 0);
});

test("stop() prevents a later callback", async () => {
  let calls = 0;
  const watchdog = startParentWatchdog({
    parentPid: 999_999,
    pollMs: 10,
    strikes: 1,
    isAlive: () => false,
    onDead: () => {
      calls += 1;
    },
  });
  watchdog.stop();
  await sleep(60);
  assert.equal(calls, 0);
});

test("defaults are conservative", () => {
  assert.equal(DEFAULT_WATCHDOG_POLL_MS, 5_000);
  assert.equal(DEFAULT_WATCHDOG_STRIKES, 2);
});

test("installParentWatchdog ignores sessions without a parent pid", () => {
  assert.equal(installParentWatchdog({ env: {} }), null);
  assert.equal(installParentWatchdog({ env: { PI_INTERACTIVE_SUBAGENT_PARENT_PID: "0" } }), null);
  assert.equal(installParentWatchdog({ env: { PI_INTERACTIVE_SUBAGENT_PARENT_PID: "777" }, selfPid: 777 }), null);
});

test("installParentWatchdog wires the marker to the shutdown callback", async () => {
  const dead: number[] = [];
  const watchdog = installParentWatchdog({
    env: { PI_INTERACTIVE_SUBAGENT_PARENT_PID: "424242" },
    pollMs: 10,
    strikes: 1,
    isAlive: () => false,
    onDead: (pid) => dead.push(pid),
  });
  assert.ok(watchdog);
  await sleep(60);
  watchdog.stop();
  assert.deepEqual(dead, [424242]);
});

test("installParentWatchdog stays quiet while the parent lives", async () => {
  let fired = 0;
  const watchdog = installParentWatchdog({
    env: { PI_INTERACTIVE_SUBAGENT_PARENT_PID: String(process.ppid) },
    pollMs: 10,
    strikes: 1,
    onDead: () => {
      fired += 1;
    },
  });
  assert.ok(watchdog);
  await sleep(80);
  watchdog.stop();
  assert.equal(fired, 0);
});
