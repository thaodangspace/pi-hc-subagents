/**
 * Once-per-session runtime state.
 *
 * `index.ts` creates this during `session_start`, after prerequisites. Later
 * phases attach the registry, scheduler, and lifecycle helpers.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ThinkingLevel } from "../agents/agents.ts";
import { prepareHerdrCore } from "../backend/herdr-core.ts";
import type { PrerequisitesResult } from "../backend/herdr-prerequisites.ts";
import type { TerminalBackend } from "../backend/terminal-backend.ts";
import { type InteractiveSubagentsConfig, type ConfigWarning } from "../config/schema.ts";
import { type LoadedConfig, loadConfig, resolveAgentDir } from "../config/config.ts";

export type RuntimeMode = "ready" | "setup" | "child";

export interface AgentDirectories {
  user: string;
  project: string | null;
  package: string;
}

export interface ExtensionRuntime {
  available: boolean;
  mode: RuntimeMode;
  prerequisites: PrerequisitesResult;
  backend: TerminalBackend;
  terminalEndpoint: string | null;
  config: InteractiveSubagentsConfig;
  configWarnings: ConfigWarning[];
  loadedConfig: LoadedConfig;
  agentDirs: AgentDirectories;
  /** Base pi agent directory (contains agents/). */
  agentDir: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  trusted: boolean;
  parentSessionId: string;
  parentTerminalId: string | null;
  /** Parent model (`provider/id`) used as the child default. Refreshable. */
  parentModel: string | null;
  /** Parent thinking level used as the child default. Refreshable. */
  parentThinking: ThinkingLevel | null;
  createdAt: string;
}

export interface CreateRuntimeOptions {
  cwd: string;
  trusted: boolean;
  parentSessionId: string;
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  /** Current parent model and thinking level, used as child defaults. */
  parentModel?: string | null;
  parentThinking?: ThinkingLevel | null;
}

const PACKAGE_AGENTS_DIR = fileURLToPath(new URL("../../agents", import.meta.url));

function findNearestProjectAgentsDir(cwd: string): string | null {
  let current = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(current, ".pi", "agents");
    if (path.dirname(current) === current) return null;
    // Existence is checked lazily by discovery; returning the nearest candidate
    // keeps diagnostics stable even before an agents directory exists.
    if (nearestExists(candidate)) return candidate;
    current = path.dirname(current);
  }
}

function nearestExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reference pi accepts for `--model`: `provider/id`. Kept structural so the
 * runtime does not depend on the pi-ai model type.
 */
export function modelRef(model: { provider?: unknown; id?: unknown } | null | undefined): string | null {
  if (!model) return null;
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (id.length === 0) return null;
  const provider = typeof model.provider === "string" ? model.provider.trim() : "";
  return provider.length > 0 ? `${provider}/${id}` : id;
}

export async function createRuntime(options: CreateRuntimeOptions): Promise<ExtensionRuntime> {
  const env = options.env ?? process.env;
  const agentDir = options.agentDir ?? resolveAgentDir(env);
  const loaded = await loadConfig({
    cwd: options.cwd,
    trusted: options.trusted,
    env,
    agentDir,
  });
  const { backend, prerequisites } = await prepareHerdrCore({
    env,
    ...loaded.config.herdrCore,
    parentSessionId: options.parentSessionId,
  });
  const mode: RuntimeMode =
    prerequisites.reason === "child_mode" ? "child" : prerequisites.available ? "ready" : "setup";

  return {
    available: prerequisites.available,
    mode,
    prerequisites,
    backend,
    terminalEndpoint: backend.socketPath,
    config: loaded.config,
    configWarnings: loaded.warnings,
    loadedConfig: loaded,
    agentDir,
    env,
    agentDirs: {
      user: path.join(agentDir, "agents"),
      project: findNearestProjectAgentsDir(options.cwd),
      package: PACKAGE_AGENTS_DIR,
    },
    cwd: options.cwd,
    trusted: options.trusted,
    parentSessionId: options.parentSessionId,
    parentTerminalId: prerequisites.parentTerminalId,
    parentModel: options.parentModel?.trim() || null,
    parentThinking: options.parentThinking ?? null,
    createdAt: new Date().toISOString(),
  };
}

/** Effective config + where agents are discovered from. */
export function runtimeDiagnostics(runtime: ExtensionRuntime): string {
  const dirs = [
    `agents.user: ${runtime.agentDirs.user}`,
    `agents.project: ${runtime.agentDirs.project ?? "(none)"}`,
    `agents.package: ${runtime.agentDirs.package}`,
    `herdrCore.version: ${runtime.prerequisites.coreVersion ?? "unknown"}`,
    `herdrCore.socket: ${runtime.terminalEndpoint ?? "(none)"}`,
    `herdrCore.parent: ${runtime.parentTerminalId ?? "(none: parentless children)"}`,
    `mode: ${runtime.mode}`,
  ];
  return dirs.join("\n");
}
