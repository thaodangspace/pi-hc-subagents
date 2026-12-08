/**
 * Environment variable lookup with legacy fallback.
 *
 * The canonical names are `PI_INTERACTIVE_SUBAGENTS_*` (parent) and
 * `PI_INTERACTIVE_SUBAGENT_*` (child context). A canonical name always wins; a
 * legacy `PI_HC_*` name is only consulted when the canonical one is
 * undefined, so an upgrade in place keeps working while a fresh launch writes
 * only canonical markers.
 */
export function envValue(
  env: NodeJS.ProcessEnv,
  name: string,
  ...legacy: readonly string[]
): string | undefined {
  const canonical = env[name];
  if (canonical !== undefined) return canonical;
  for (const previous of legacy) {
    const value = env[previous];
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Child-context marker: which child fields the parent passed down. */
export const CHILD_ENV_PREFIX = "PI_INTERACTIVE_SUBAGENT";
/** Parent-side configuration and test hooks. */
export const PARENT_ENV_PREFIX = "PI_INTERACTIVE_SUBAGENTS";

export const CHILD_MARKER_ENV = CHILD_ENV_PREFIX;
export const LEGACY_CHILD_MARKER_ENV = "PI_HC_SUBAGENT";

export const RUNS_ROOT_ENV = `${PARENT_ENV_PREFIX}_RUNS_ROOT`;
export const LEGACY_RUNS_ROOT_ENV = "PI_HC_SUBAGENTS_RUNS_ROOT";
