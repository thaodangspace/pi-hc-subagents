import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import childPipeExtension from "../../child.ts";
import { InteractiveSubagentError } from "../../src/core/error.ts";
import { splitCompleteLines } from "../../src/core/jsonl.ts";
import { NOTIFICATION_VERSION, decodePipeNotification, pipeNameFor, pipePathFor } from "../../src/child/pipe-protocol.ts";
import { PipeClient } from "../../src/child/pipe-transport.ts";
import { FakeHcServer } from "../fixtures/fake-hc-server.ts";

const fixtureSession = fileURLToPath(new URL("../fixtures/sessions/stop.jsonl", import.meta.url));

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("child.ts starts the pipe, labels the session, delivers safely, and never registers tools", async () => {
  const pipeName = pipeNameFor("/tmp/pi-ia-child-tests", `child-${randomBytes(6).toString("hex")}`);
  const fakeHc = new FakeHcServer((method) => {
    if (method === "terminal.get") {
      return { result: { address: "t-child", state: "live", turn: 7 } };
    }
    return { result: {} };
  });
  await fakeHc.start();
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_PIPE = pipeName;
  process.env.HC_TERMINAL_ID = "t-child";
  process.env.HC_TERMINAL_SOCKET = fakeHc.socketPath;

  const handlers = new Map<string, (...args: any[]) => any>();
  const sent: Array<{ text: string; options: unknown }> = [];
  let aborted = 0;
  let shutdownRequested = 0;
  let idle = true;
  let toolRegistrations = 0;
  const sessionText = await readFile(fixtureSession, "utf8");

  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
      return () => {};
    },
    sendUserMessage(text: string, options?: unknown) {
      sent.push({ text, options });
    },
    registerTool() {
      toolRegistrations++;
    },
  } as any;

  const context = {
    hasUI: false,
    ui: { notify() {} },
    sessionManager: {
      getSessionFile: () => fixtureSession,
    },
    isIdle: () => idle,
    abort: () => {
      aborted++;
    },
    shutdown: () => {
      shutdownRequested++;
    },
  } as any;

  childPipeExtension(pi);
  await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, context);
  await sleep(25);
  assert.equal(
    fakeHc.requests.some((request) => {
      const labels = request.params.labels as Record<string, string> | undefined;
      return request.method === "terminal.label" && labels?.["interactive-subagent-session"] === fixtureSession;
    }),
    true,
    "child labels its terminal with the session file",
  );

  const client = new PipeClient(pipePathFor(pipeName), { timeoutMs: 2000 });
  const listener = net.createConnection(pipePathFor(pipeName));
  let notifications = "";
  listener.setEncoding("utf8");
  listener.on("data", (chunk: string) => {
    notifications += chunk;
  });
  listener.on("error", () => {});
  try {
    const pong = await client.ping();
    assert.equal(pong.version, 1);

    await client.prompt("do the first thing");
    assert.deepEqual(sent.at(-1), { text: "do the first thing", options: undefined });

    idle = false;
    await client.followUp("steer this", true);
    assert.deepEqual(sent.at(-1), { text: "steer this", options: { deliverAs: "steer" } });
    await client.followUp("queue this", false);
    assert.deepEqual(sent.at(-1), { text: "queue this", options: { deliverAs: "followUp" } });

    handlers.get("ui_prompt_start")?.({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm" });
    await assert.rejects(() => client.followUp("answer it", true), (error: unknown) => {
      assert.equal((error as InteractiveSubagentError).code, "blocked");
      return true;
    });
    handlers.get("ui_prompt_end")?.({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm" });

    await client.interrupt();
    assert.equal(aborted, 1);

    const result = await client.result();
    assert.equal(result.sessionFile, fixtureSession);
    assert.ok(String(result.text).length > 0);
    assert.equal(sessionText.includes("assistant"), true);

    await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, context);
    await sleep(75);
    const frames = splitCompleteLines(notifications).lines;
    assert.equal(frames.length, 1, "one settled notification is broadcast per settle");
    const frame = frames[0] ?? "";
    const settled = decodePipeNotification(frame);
    assert.equal(settled.type, "settled");
    assert.equal(settled.v, NOTIFICATION_VERSION);
    assert.equal(settled.turn, 7, "the frame carries the real terminal turn");
    assert.equal(settled.status, "completed");
    assert.equal(typeof settled.at, "string");
    assert.equal(Number.isNaN(Date.parse(settled.at)), false, "at is an ISO timestamp");
    assert.equal(settled.sessionFile, fixtureSession);
    assert.equal("text" in settled, false, "the frame never carries result text");

    await client.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(shutdownRequested, 1);
    assert.equal(toolRegistrations, 0);
  } finally {
    listener.destroy();
    await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, context);
    await fakeHc.stop();
    delete process.env.PI_INTERACTIVE_SUBAGENT;
    delete process.env.PI_INTERACTIVE_SUBAGENT_PIPE;
    delete process.env.HC_TERMINAL_ID;
    delete process.env.HC_TERMINAL_SOCKET;
  }
});

test("child.ts still starts when an older parent passed only legacy markers", async () => {
  const pipeName = pipeNameFor("/tmp/pi-ia-child-tests", `legacy-${randomBytes(6).toString("hex")}`);
  process.env.PI_HC_SUBAGENT = "1";
  process.env.PI_HC_PIPE = pipeName;
  process.env.HC_TERMINAL_ID = "t-legacy";
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
      return () => {};
    },
  } as any;
  const context = {
    hasUI: false,
    sessionManager: { getSessionFile: () => null },
    isIdle: () => true,
    abort: () => {},
    shutdown: () => {},
  };

  try {
    childPipeExtension(pi);
    assert.ok(handlers.get("session_start"), "a legacy-marked child still installs its handlers");
    await handlers.get("session_start")?.({ type: "session_start" }, context);
    const client = new PipeClient(pipePathFor(pipeName));
    const pong = await client.ping();
    assert.equal(pong.type, "ok");
  } finally {
    await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, context);
    delete process.env.PI_HC_SUBAGENT;
    delete process.env.PI_HC_PIPE;
    delete process.env.HC_TERMINAL_ID;
  }
});

test("a child rejects shell calls outside its allowedCommands prefixes", () => {
  const pipeName = pipeNameFor("/tmp/pi-ia-child-tests", "guarded-child");
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_PIPE = pipeName;
  process.env.PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS = JSON.stringify(["git status", "npm test"]);
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
      return () => {};
    },
  } as any;

  try {
    childPipeExtension(pi);
    const guard = handlers.get("tool_call");
    assert.ok(guard);

    const call = (toolName: string, input: Record<string, unknown>) =>
      guard({ type: "tool_call", toolCallId: "call-1", toolName, input });

    assert.equal(call("read", { path: "src/index.ts" }), undefined);
    assert.equal(call("bash", { command: "git status --short" }), undefined);
    assert.equal(call("bash", { command: "npm test -- --runInBand" }), undefined);

    const chained = call("bash", { command: "git status; rm -rf /" });
    assert.equal(chained?.block, true);
    assert.match(chained?.reason ?? "", /allowedCommands/);

    const outside = call("bash", { command: "git stash" });
    assert.equal(outside?.block, true);
  } finally {
    delete process.env.PI_INTERACTIVE_SUBAGENT;
    delete process.env.PI_INTERACTIVE_SUBAGENT_PIPE;
    delete process.env.PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS;
  }
});

test("an invalid command allowlist fails closed", () => {
  const pipeName = pipeNameFor("/tmp/pi-ia-child-tests", "invalid-policy-child");
  process.env.PI_INTERACTIVE_SUBAGENT = "1";
  process.env.PI_INTERACTIVE_SUBAGENT_PIPE = pipeName;
  process.env.PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS = "not-json";
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, handler);
      return () => {};
    },
  } as any;

  try {
    childPipeExtension(pi);
    const guard = handlers.get("tool_call");
    assert.ok(guard);
    const blocked = guard({ type: "tool_call", toolCallId: "call-1", toolName: "bash", input: { command: "git status" } });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /invalid command allowlist/);
    assert.equal(
      guard({ type: "tool_call", toolCallId: "call-2", toolName: "read", input: { path: "x" } }),
      undefined,
    );
  } finally {
    delete process.env.PI_INTERACTIVE_SUBAGENT;
    delete process.env.PI_INTERACTIVE_SUBAGENT_PIPE;
    delete process.env.PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS;
  }
});
