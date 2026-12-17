/**
 * The switch that takes the `Agent` tool away from the main model (#235): the
 * `agentToolExposure: "off"` setting, and `/agents tool on|off` for one session.
 *
 * Off removes `Agent` from the active tool set, so the model is never told it
 * exists. Only the model loses it: `SubagentWorkflow` and the agents a
 * workflow starts, `get_subagent_result` and `steer_subagent`, and a typed
 * `@type` mention (which runs its own copy of the tool, off-screen) all keep
 * working. `workflowsEnabled` is the switch for workflows.
 *
 * pi re-adds the tool on resume and reload, when the extension registers it
 * again, so the switch reapplies at every `session_start`. On tree navigation
 * pi 1.1.0 restores the branch's saved tool set, which can lack the tool after
 * the switch is turned back on. The session therefore records whether this
 * switch withheld the tool, and the session's own override, in a custom entry:
 * turning it on gives the tool back only if the switch took it, never when pi
 * left it out (`--exclude-tools Agent`).
 */

import { SUBAGENT_TOOL_NAMES } from "./agent-runner.js";

export const AGENT_TOOL_ENTRY_TYPE = "subagents:agent-tool";

/** What the session's latest switch entry records. */
export interface AgentToolEntryData {
  /** The session's own choice from `/agents tool on|off`; absent follows the setting. */
  disabled?: boolean;
  /** Whether the switch removed the Agent tool and has not given it back. */
  withheld: boolean;
}

type SessionEntryLike = { type: string; customType?: string; data?: unknown };

function isAgentToolEntryData(data: unknown): data is AgentToolEntryData {
  if (typeof data !== "object" || data === null) return false;
  const { disabled, withheld } = data as { disabled?: unknown; withheld?: unknown };
  return (disabled === undefined || typeof disabled === "boolean") && typeof withheld === "boolean";
}

/** The latest switch entry on the branch, if any. */
export function latestAgentToolEntry(entries: readonly SessionEntryLike[]): AgentToolEntryData | undefined {
  let latest: AgentToolEntryData | undefined;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === AGENT_TOOL_ENTRY_TYPE && isAgentToolEntryData(entry.data)) {
      latest = entry.data;
    }
  }
  return latest;
}

/**
 * The active tool set the switch wants, and whether it then holds the Agent
 * tool back. Off removes an active Agent tool; on gives it back only if the
 * switch withheld it and it is still registered.
 */
export function planAgentToolSurface(input: {
  active: readonly string[];
  disabled: boolean;
  withheld: boolean;
  registered: boolean;
}): { active: string[]; withheld: boolean } {
  const { active, disabled, withheld, registered } = input;
  const agent: string = SUBAGENT_TOOL_NAMES.AGENT;
  const has = active.includes(agent);
  if (disabled) {
    return has ? { active: active.filter((name) => name !== agent), withheld: true } : { active: [...active], withheld };
  }
  return { active: withheld && registered && !has ? [...active, agent] : [...active], withheld: false };
}
