export const SPAWN_TOOL_NAME = "interactive_subagent";
export const CONTROL_TOOL_NAME = "interactive_subagent_control";
export const SUBAGENT_TOOL_NAMES = [SPAWN_TOOL_NAME, CONTROL_TOOL_NAME] as const;

/** Block recursion even if a child loads an older installation. Not registered as aliases. */
export const LEGACY_SUBAGENT_TOOL_NAMES = ["hc_subagent", "hc_subagent_control"] as const;
