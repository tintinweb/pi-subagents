/**
 * subagent-info.ts — The one agent shape other extensions read off `pi.events`.
 *
 * Every `subagents:*` lifecycle event carries it, plus whatever that event
 * adds of its own. It is a public contract, so it is built from a whitelist:
 * a field reaches listeners only by being named here, never because it was
 * added to `AgentRecord`. Documented in docs/rpc.md.
 *
 * Two rules keep the events one shape. A payload is flat: these fields, with
 * the event's own spread beside them, because existing listeners read
 * `payload.id`. And an event's own field never reuses a name from here, or a
 * listener reading it off any `subagents:*` event gets two meanings.
 * (`subagents:usage`'s per-message `usage` predates this rule.)
 */
import { type AgentRecordEntryData, savedEntryAsNow } from "./agent-record-entry.js";
import type { AgentRecord } from "./types.js";
import { getLifetimeTotal, type ReportedUsage, toReportedUsage } from "./usage.js";

export interface SubagentInfo {
  id: string;
  type: string;
  description: string;
  status: AgentRecord["status"];
  /** Nesting depth: a top-level agent is 1. */
  depth: number;
  /** The agent that spawned this one through its scoped `Agent` tool. */
  parentAgentId?: string;
  /** The workflow run that spawned this one. */
  workflowId?: string;
  /**
   * The model the agent runs on, as `provider/id`, once known; the same value
   * as `subagents:usage`'s `model`.
   */
  model?: string;
  /**
   * The model that was asked for and is not the one running, as written: an
   * agent file's pin that could not resolve, so the agent fell back to the
   * caller's model or the parent's, or a caller's `model` that the agent file's
   * pin outranked.
   */
  requestedModel?: string;
  startedAt: number;
  completedAt?: number;
  /** Until `completedAt`, the time elapsed so far. */
  durationMs: number;
  toolUses: number;
  result?: string;
  error?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON. Set only when
   * the spawn asked for a schema and the agent produced a valid report.
   */
  structuredJson?: string;
  /** The agent's pi session file, when the session is persisted. */
  sessionFile?: string;
  /**
   * Why a `stopped` agent stopped, when it was not the user or the caller:
   * `session_end`, stopped by the session shutting down.
   */
  stopReason?: "session_end";
  /**
   * Built from the session's saved record, not a live one: `subagents:rpc:get`
   * after the agent left memory, by eviction, a reload or a restart. Counts and
   * usage were not saved, so `toolUses` reads 0 and `tokens` and `usage` are
   * absent.
   */
  saved?: true;
  /**
   * Display token totals: excludes cacheRead (#38). Omitted when nothing was
   * produced.
   */
  tokens?: { input: number; output: number; total: number };
  /**
   * The run's spend as a pi `Usage`, its descendants' spend included, so
   * summing it across a tree double-counts. Omitted when nothing was spent.
   */
  usage?: ReportedUsage;
  /**
   * This agent's own spend, descendants excluded: the figure to sum across a
   * tree. Omitted when the agent itself spent nothing.
   */
  ownUsage?: ReportedUsage;
}

/**
 * Build a record's `SubagentInfo`. A key whose value is unknown is omitted,
 * never present as `undefined`, as on `subagents:usage`.
 */
export function toSubagentInfo(record: AgentRecord, now = Date.now()): SubagentInfo {
  // `lifetimeUsage` is lifetime-accumulated (Σ over every assistant
  // message_end), so it survives compaction: input + output ≤ total always.
  const u = record.lifetimeUsage;
  const total = getLifetimeTotal(u);
  // Two conventions, kept as they shipped. `usage` is pi's own `Usage`, so
  // `usage.cost.total` is where a listener already looks. `tokens` is a flat
  // view model like pi's `SessionStats`, carrying the DISPLAY total. Neither
  // derives from the other. Both are ungated by `showCost`: that governs what
  // a human is shown, not what the event carries.
  const usage = toReportedUsage(u);
  const ownUsage = toReportedUsage(record.ownUsage);
  return {
    id: record.id,
    type: record.type,
    description: record.description,
    status: record.status,
    depth: record.depth ?? 1,
    ...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
    ...(record.workflowId !== undefined ? { workflowId: record.workflowId } : {}),
    ...(record.invocation?.modelId !== undefined ? { model: record.invocation.modelId } : {}),
    ...(record.invocation?.requestedModel !== undefined ? { requestedModel: record.invocation.requestedModel } : {}),
    startedAt: record.startedAt,
    ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
    durationMs: (record.completedAt ?? now) - record.startedAt,
    toolUses: record.toolUses,
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.structuredJson !== undefined ? { structuredJson: record.structuredJson } : {}),
    ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
    ...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
    ...(total > 0 ? { tokens: { input: u.input, output: u.output, total } } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(ownUsage !== undefined ? { ownUsage } : {}),
  };
}

/**
 * A saved `subagents:record` entry as `SubagentInfo`. A lost agent reads as
 * stopped by the session ending ({@link savedEntryAsNow}), as
 * `get_subagent_result` reports it.
 */
export function savedSubagentInfo(saved: AgentRecordEntryData): SubagentInfo {
  const entry = savedEntryAsNow(saved);
  return {
    id: entry.id,
    type: entry.type,
    description: entry.description,
    status: entry.status,
    depth: 1,
    startedAt: entry.startedAt,
    ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
    durationMs: entry.completedAt !== undefined ? entry.completedAt - entry.startedAt : 0,
    toolUses: 0,
    ...(entry.result !== undefined ? { result: entry.result } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.sessionFile !== undefined ? { sessionFile: entry.sessionFile } : {}),
    ...(entry.stopReason !== undefined ? { stopReason: entry.stopReason } : {}),
    saved: true,
  };
}
