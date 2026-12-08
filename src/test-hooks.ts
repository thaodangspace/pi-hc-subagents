/**
 * Test hooks. These are environment switches used only by the test suite; they
 * are documented as test-only and are never required in production.
 *
 * Each hook has a canonical name and a pre-rebrand alias that is still read
 * when the canonical one is absent.
 */
import { envValue } from "./config/env.ts";

export const TEST_CHILD_ENV = "PI_INTERACTIVE_SUBAGENTS_TEST_CHILD";
export const LEGACY_TEST_CHILD_ENV = "PI_HC_SUBAGENTS_TEST_CHILD";
export const TEST_CHILD_MODE_ENV = "PI_INTERACTIVE_SUBAGENTS_TEST_CHILD_MODE";
export const LEGACY_TEST_CHILD_MODE_ENV = "PI_HC_TEST_CHILD_MODE";
export const TEST_RUNS_ROOT_ENV = "PI_INTERACTIVE_SUBAGENTS_RUNS_ROOT";
export const LEGACY_TEST_RUNS_ROOT_ENV = "PI_HC_SUBAGENTS_RUNS_ROOT";
export const LIVE_MODEL_ENV = "PI_INTERACTIVE_SUBAGENTS_LIVE_MODEL";
export const LEGACY_LIVE_MODEL_ENV = "PI_HC_SUBAGENTS_LIVE_MODEL";

export type FakeChildMode =
  | "success"
  | "error"
  | "blocked"
  | "blocked-success"
  | "startup-idle"
  | "empty"
  | "length"
  | "aborted"
  | "tooluse"
  | "silent"
  | "exit-early";

export function testChildOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return envValue(env, TEST_CHILD_ENV, LEGACY_TEST_CHILD_ENV);
}

export function isTestChildEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = testChildOverride(env);
  return typeof value === "string" && value.length > 0;
}

export function fakeChildMode(env: NodeJS.ProcessEnv = process.env): FakeChildMode {
  const value = envValue(env, TEST_CHILD_MODE_ENV, LEGACY_TEST_CHILD_MODE_ENV);
  switch (value) {
    case "error":
    case "blocked":
    case "blocked-success":
    case "startup-idle":
    case "empty":
    case "length":
    case "aborted":
    case "tooluse":
    case "silent":
    case "exit-early":
      return value;
    default:
      return "success";
  }
}

export function liveModelTestsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envValue(env, LIVE_MODEL_ENV, LEGACY_LIVE_MODEL_ENV) === "1";
}
