/**
 * Load and merge configuration.
 *
 * Precedence: env > project (trusted only) > global > defaults.
 *
 * The canonical file names are `interactive-subagents.json` (global, in the pi
 * agent dir) and `.pi/interactive-subagents.json` (project). A pre-rebrand
 * `hc-subagents.json` at either location is still read as a fallback, and a
 * legacy project file is subject to the same project-trust gate as a new one.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  type ConfigWarning,
  type InteractiveSubagentsConfig,
  applyConfigLayer,
  cloneDefaultConfig,
  envOverrides,
  validateConfig,
} from "./schema.ts";

/** Canonical file name; the legacy name is only read, never written. */
export const CONFIG_FILE_NAME = "interactive-subagents.json";
export const LEGACY_CONFIG_FILE_NAME = "hc-subagents.json";

export interface ConfigPaths {
  global: string;
  project: string;
  projectIgnored: boolean;
  globalExists: boolean;
  projectExists: boolean;
  /** Pre-rebrand files that were actually read, for diagnostics. */
  legacyGlobal: string | null;
  legacyProject: string | null;
}

export interface LoadConfigOptions {
  cwd: string;
  trusted: boolean;
  env?: NodeJS.ProcessEnv;
  /** pi agent directory; defaults to PI_CODING_AGENT_DIR or ~/.pi/agent. */
  agentDir?: string;
}

export interface LoadedConfig {
  config: InteractiveSubagentsConfig;
  warnings: ConfigWarning[];
  paths: ConfigPaths;
}

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_DIR;
  return override && override.length > 0 ? path.resolve(override) : path.join(os.homedir(), ".pi", "agent");
}

export function configPaths(options: { cwd: string; agentDir?: string }): { global: string; project: string } {
  return {
    global: path.join(options.agentDir ?? resolveAgentDir(), CONFIG_FILE_NAME),
    project: path.join(options.cwd, ".pi", CONFIG_FILE_NAME),
  };
}

async function readJsonIfPresent(file: string): Promise<{ exists: boolean; value?: unknown; error?: string }> {
  try {
    const text = await readFile(file, "utf8");
    return { exists: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { exists: false };
    return { exists: true, error: error instanceof Error ? error.message : String(error) };
  }
}

interface LayerFile {
  file: string;
  legacy: boolean;
  value?: unknown;
  exists: boolean;
  error?: string;
}

/**
 * Read the canonical file, and the legacy file only when the canonical one is
 * absent. Two config files for one scope would need an ordering rule nobody
 * asked for, so the fallback is all-or-nothing: a user who renamed the file
 * gets exactly the old behavior.
 */
async function readLayerFile(canonical: string, legacy: string): Promise<LayerFile> {
  const primary = await readJsonIfPresent(canonical);
  if (primary.exists) return { file: canonical, legacy: false, ...primary };
  const previous = await readJsonIfPresent(legacy);
  if (previous.exists) return { file: legacy, legacy: true, ...previous };
  return { file: canonical, legacy: false, exists: false };
}

export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const paths = configPaths({ cwd: options.cwd, agentDir: options.agentDir });
  const warnings: ConfigWarning[] = [];
  let config = cloneDefaultConfig();

  const globalFile = await readLayerFile(paths.global, path.join(path.dirname(paths.global), LEGACY_CONFIG_FILE_NAME));
  if (globalFile.error) {
    warnings.push({ source: "global", field: "<file>", message: globalFile.error });
  } else if (globalFile.exists) {
    const validated = validateConfig(globalFile.value, "global");
    warnings.push(...validated.warnings);
    config = applyConfigLayer(config, validated.value);
  }

  const projectFile = await readLayerFile(paths.project, path.join(path.dirname(paths.project), LEGACY_CONFIG_FILE_NAME));
  const projectIgnored = projectFile.exists && !options.trusted;
  if (projectFile.exists && options.trusted) {
    if (projectFile.error) {
      warnings.push({ source: "project", field: "<file>", message: projectFile.error });
    } else {
      const validated = validateConfig(projectFile.value, "project");
      warnings.push(...validated.warnings);
      config = applyConfigLayer(config, validated.value);
    }
  }

  const fromEnv = envOverrides(env);
  warnings.push(...fromEnv.warnings);
  config = applyConfigLayer(config, fromEnv.value);

  return {
    config,
    warnings,
    paths: {
      global: globalFile.exists ? globalFile.file : paths.global,
      project: projectFile.exists ? projectFile.file : paths.project,
      projectIgnored,
      globalExists: globalFile.exists,
      projectExists: projectFile.exists,
      legacyGlobal: globalFile.legacy ? globalFile.file : null,
      legacyProject: projectFile.legacy ? projectFile.file : null,
    },
  };
}

/** Human-readable config diagnostics for `/interactive-subagents config`. */
export function formatConfigDiagnostics(loaded: LoadedConfig, extra: Record<string, string> = {}): string {
  const lines: string[] = [];
  lines.push("pi-interactive-subagents configuration");
  lines.push(`global: ${loaded.paths.global}${loaded.paths.globalExists ? "" : " (absent)"}`);
  lines.push(
    `project: ${loaded.paths.project}${loaded.paths.projectExists ? "" : " (absent)"}${
      loaded.paths.projectIgnored ? " (ignored: project is not trusted)" : ""
    }`,
  );
  if (loaded.paths.legacyGlobal || loaded.paths.legacyProject) {
    const legacy = [loaded.paths.legacyGlobal, loaded.paths.legacyProject].filter(
      (file): file is string => typeof file === "string",
    );
    lines.push(`legacy config in use: ${legacy.join(", ")} (rename to ${CONFIG_FILE_NAME})`);
  }
  for (const [key, value] of Object.entries(extra)) lines.push(`${key}: ${value}`);
  lines.push("");
  lines.push(JSON.stringify(loaded.config, null, 2));
  if (loaded.warnings.length > 0) {
    lines.push("");
    lines.push("warnings:");
    for (const warning of loaded.warnings) {
      lines.push(`- ${warning.source}.${warning.field}: ${warning.message}`);
    }
  }
  return lines.join("\n");
}
