/**
 * Deterministic child launch contract.
 *
 * Builds the exact argv, environment, labels, and file paths for a child. It
 * never uses a shell, a `line`, or PTY input. Validation happens before any
 * terminal is created.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { effectiveAgentTools, validateAgentForSpawn, type AgentDefinition, type ThinkingLevel } from "../agents/agents.ts";
import { InteractiveSubagentError } from "../core/error.ts";
import { TEST_CHILD_ENV, testChildOverride } from "../test-hooks.ts";
import { LEGACY_SUBAGENT_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "../tools/names.ts";
import { buildSystemFile, buildTaskFile } from "./child-prompt.ts";
import type { RunPaths } from "./paths.ts";
import { resolvePiInvocation } from "./pi-invocation.ts";
import { pipeNameFor } from "./pipe-protocol.ts";

export const MAX_TASK_BYTES = 256 * 1024;
export const MAX_SYSTEM_BYTES = 128 * 1024;
export const CHILD_ENTRY = fileURLToPath(new URL("../../child.ts", import.meta.url));

/**
 * hc merges per-terminal env over the core environment, so omission alone
 * cannot remove inherited values. Empty strings clear parent-specific
 * variables; pi treats them as unset.
 */
const CLEARED_CHILD_ENV = [
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  // Canonical child markers plus every pre-rebrand marker a parent may still
  // export. hc merges per-terminal env over the core environment, so an
  // inherited value must be cleared explicitly rather than omitted.
  "PI_INTERACTIVE_SUBAGENT_PIPE",
  "PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS",
  "PI_INTERACTIVE_SUBAGENT_PARENT_PID",
  "PI_INTERACTIVE_SUBAGENTS_SOCKET",
  "PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL",
  "PI_HC_SUBAGENT",
  "PI_HC_RUN_ID",
  "PI_HC_RUN_DIR",
  "PI_HC_AGENT",
  "PI_HC_AGENT_FILE",
  "PI_HC_CHILD_ID",
  "PI_HC_PARENT_SESSION",
  "PI_HC_PIPE",
  "PI_HC_ALLOWED_COMMANDS",
  "PI_HC_PARENT_PID",
  "PI_HC_SUBAGENTS_SOCKET",
  "PI_HC_SUBAGENTS_PARENT_TERMINAL",
] as const;

/** Canonical child-context env names; the browser integration reads these. */
export const CHILD_ENV = {
  marker: "PI_INTERACTIVE_SUBAGENT",
  runId: "PI_INTERACTIVE_SUBAGENT_RUN_ID",
  runDir: "PI_INTERACTIVE_SUBAGENT_RUN_DIR",
  agent: "PI_INTERACTIVE_SUBAGENT_AGENT",
  agentFile: "PI_INTERACTIVE_SUBAGENT_AGENT_FILE",
  childId: "PI_INTERACTIVE_SUBAGENT_CHILD_ID",
  parentSession: "PI_INTERACTIVE_SUBAGENT_PARENT_SESSION",
  parentPid: "PI_INTERACTIVE_SUBAGENT_PARENT_PID",
  pipe: "PI_INTERACTIVE_SUBAGENT_PIPE",
  allowedCommands: "PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS",
} as const;

export interface SpawnPlanTrust {
  projectTrusted: boolean;
  parentCwd: string;
}

export interface BuildSpawnPlanInput {
  agent: AgentDefinition;
  task: string;
  cwd: string;
  paths: RunPaths;
  /** Anchor terminal, or null when the parent runs outside hc parentless. */
  parentTerminalId: string | null;
  parentSessionId: string;
  trust: SpawnPlanTrust;
  excludeTools?: string[];
  env?: NodeJS.ProcessEnv;
  piInvocation?: string[];
  /**
   * Parent model used when the agent does not pin one. Keeps a delegated child
   * on the model the user is actually talking to instead of pi's ambient
   * default, which can be a different provider entirely.
   */
  defaultModel?: string | null;
  /** Parent thinking level used when the agent does not pin one. */
  defaultThinking?: ThinkingLevel | null;
}

export interface SpawnPlan {
  agent: AgentDefinition;
  /** Effective model: agent override, else the parent default, else null. */
  model: string | null;
  /** Effective thinking level: agent override, else the parent default. */
  thinking: ThinkingLevel | null;
  task: string;
  cwd: string;
  paths: RunPaths;
  argv: string[];
  env: Record<string, string>;
  labels: Record<string, string>;
  /** Anchor terminal; null starts a root terminal. */
  parent: string | null;
  trustFlag: boolean;
  taskContent: string;
  systemContent: string;
  /** Private follow-up pipe name; also passed as a child env marker. */
  pipeName: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCwdInside(parentCwd: string, childCwd: string): boolean {
  const canonical = (value: string): string => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  const parent = canonical(parentCwd);
  const child = canonical(childCwd);
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function resolveChildInvocation(
  env: NodeJS.ProcessEnv,
  override?: string[],
): { invocation: string[]; testChild: boolean } {
  const testChild = testChildOverride(env);
  if (testChild && testChild.length > 0) {
    const absolute = path.resolve(testChild);
    if (!fs.existsSync(absolute)) {
      throw new InteractiveSubagentError("validation", `${TEST_CHILD_ENV} does not exist: ${absolute}`);
    }
    if (/\.(?:ts|js|mjs|cjs)$/.test(absolute)) {
      return { invocation: [process.execPath, absolute], testChild: true };
    }
    return { invocation: [absolute], testChild: true };
  }
  if (override) return { invocation: override, testChild: false };
  const resolved = resolvePiInvocation({ env });
  if (!resolved.ok) {
    throw new InteractiveSubagentError("validation", resolved.reason ?? "cannot resolve pi", {
      hint: "install pi or ensure it is on PATH",
    });
  }
  return { invocation: resolved.invocation, testChild: false };
}

function buildChildEnv(parentEnv: NodeJS.ProcessEnv, markers: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    if (key.startsWith("HC_")) continue;
    if (key.startsWith("PI_SESSION_")) continue;
    if (key === "PI_PROVIDER" || key === "PI_MODEL" || key === "PI_REASONING_LEVEL") continue;
    if (key === "PI_HC_PIPE" || key === CHILD_ENV.pipe) continue;
    env[key] = value;
  }
  for (const key of CLEARED_CHILD_ENV) env[key] = "";
  return { ...env, ...markers };
}

function resolveExistingCwd(cwd: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new InteractiveSubagentError("validation", `cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new InteractiveSubagentError("validation", `cwd is not a directory: ${cwd}`);
  }
  try {
    return fs.realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

function resolveModel(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new InteractiveSubagentError("validation", "model id contains control characters");
  }
  return trimmed;
}

export function buildSpawnPlan(input: BuildSpawnPlanInput): SpawnPlan {
  const env = input.env ?? process.env;
  if (!isRecord(input.agent)) throw new InteractiveSubagentError("validation", "agent definition is missing");
  validateAgentForSpawn(input.agent, { trusted: input.trust.projectTrusted });
  const cwd = resolveExistingCwd(input.cwd);
  const model = resolveModel(input.agent.model ?? input.defaultModel ?? null);
  const thinking = input.agent.thinking ?? input.defaultThinking ?? null;

  if (input.agent.source === "project" && (input.agent.extensions?.length ?? 0) > 0 && !input.trust.projectTrusted) {
    throw new InteractiveSubagentError(
      "project_agent_not_trusted",
      `project agent ${input.agent.name} declares extensions and requires a trusted project`,
    );
  }

  const taskContent = buildTaskFile({
    task: input.task,
    parentSessionId: input.parentSessionId,
    cwd,
    agentName: input.agent.name,
    runId: input.paths.runId,
  });
  const systemContent = buildSystemFile(input.agent.systemPrompt);

  const taskBytes = Buffer.byteLength(taskContent, "utf8");
  if (taskBytes > MAX_TASK_BYTES) {
    throw new InteractiveSubagentError("validation", `task is ${taskBytes} bytes; maximum is ${MAX_TASK_BYTES}`);
  }
  const systemBytes = Buffer.byteLength(systemContent, "utf8");
  if (systemBytes > MAX_SYSTEM_BYTES) {
    throw new InteractiveSubagentError("validation", `system prompt is ${systemBytes} bytes; maximum is ${MAX_SYSTEM_BYTES}`);
  }

  if (input.task.trim().length === 0) {
    throw new InteractiveSubagentError("validation", "task must not be empty");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/.test(input.paths.childId)) {
    throw new InteractiveSubagentError("validation", `invalid session id: ${input.paths.childId}`);
  }

  const { invocation } = resolveChildInvocation(env, input.piInvocation);
  const pipeName = pipeNameFor(input.trust.parentCwd, input.paths.childId);
  const parentTerminalId = input.parentTerminalId?.trim() || null;

  const excludeTools = [
    ...new Set([
      ...SUBAGENT_TOOL_NAMES,
      ...LEGACY_SUBAGENT_TOOL_NAMES,
      ...(input.excludeTools ?? []),
      ...(input.agent.disallowedTools ?? []),
    ]),
  ];
  const tools = effectiveAgentTools(input.agent);
  const cwdInsideParent = isCwdInside(input.trust.parentCwd, cwd);
  const trustFlag = input.trust.projectTrusted && cwdInsideParent;

  const argv: string[] = [
    ...invocation,
    "--session-id",
    input.paths.childId,
    "--session-dir",
    input.paths.sessionDir,
    "--name",
    input.paths.sessionName,
    ...(model ? ["--model", model] : []),
    ...(thinking ? ["--thinking", thinking] : []),
    ...(tools && tools.length > 0 ? ["--tools", tools.join(",")] : []),
    "--exclude-tools",
    excludeTools.join(","),
    ...(input.agent.skills ?? []).flatMap((skill) => ["--skill", skill]),
    "-e",
    CHILD_ENTRY,
    ...(input.agent.extensions ?? []).flatMap((extension) => ["-e", extension]),
    "--append-system-prompt",
    input.paths.systemFile,
    ...(trustFlag ? ["-a"] : []),
    `@${input.paths.taskFile}`,
  ];

  const labels: Record<string, string> = {
    "interactive-subagents": "1",
    "interactive-subagents-run": input.paths.runId,
    "interactive-subagents-child": input.paths.childId,
    "interactive-subagents-parent": input.parentSessionId,
    "interactive-subagents-agent": input.paths.agentSlug,
  };

  return {
    agent: input.agent,
    model,
    thinking,
    task: input.task,
    cwd,
    paths: input.paths,
    argv,
    env: buildChildEnv(env, {
      // A newly launched child always carries canonical markers only. An older
      // parent that launches this child reads its own legacy names, so nothing
      // here depends on the pre-rebrand spelling.
      [CHILD_ENV.marker]: "1",
      [CHILD_ENV.runId]: input.paths.runId,
      // Child extensions need the selected agent's original frontmatter and per-run paths.
      [CHILD_ENV.runDir]: input.paths.runDir,
      [CHILD_ENV.agent]: input.agent.name,
      [CHILD_ENV.agentFile]: path.resolve(input.agent.filePath),
      [CHILD_ENV.childId]: input.paths.childId,
      [CHILD_ENV.parentSession]: input.parentSessionId,
      [CHILD_ENV.pipe]: pipeName,
      ...(input.agent.allowedCommands && input.agent.allowedCommands.length > 0
        ? { [CHILD_ENV.allowedCommands]: JSON.stringify(input.agent.allowedCommands) }
        : {}),
    }),
    labels,
    parent: parentTerminalId,
    trustFlag,
    taskContent,
    systemContent,
    pipeName,
  };
}

/** Snapshot-friendly description; no secrets, no task text. */
export function summarizeSpawnPlan(plan: SpawnPlan): Record<string, unknown> {
  return {
    runId: plan.paths.runId,
    childId: plan.paths.childId,
    terminalName: plan.paths.terminalName,
    agent: plan.agent.name,
    agentSource: plan.agent.source,
    disallowedTools: plan.agent.disallowedTools ?? [],
    allowedCommands: plan.agent.allowedCommands ?? [],
    model: plan.model,
    thinking: plan.thinking,
    cwd: plan.cwd,
    argv: plan.argv,
    labels: plan.labels,
    trustFlag: plan.trustFlag,
  };
}
