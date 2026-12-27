/**
 * task.ts — the background record one workflow run lives in.
 *
 * A `SubagentWorkflow` tool call returns a task id immediately and the run continues
 * without it, so the run's state cannot live in the tool call's closure: the
 * inline card, the completion notification and (later) the `/agents → Workflows` dialog
 * all read it after `execute` has returned. This is that record, shaped after
 * Claude Code's `local_workflow` task so the fields line up with what the
 * renderers already expect.
 *
 * The progress log holds each agent's latest entry, replaced in place, plus
 * logs and phases in order, and collapses by index (see `progress.ts`),
 * so every derived counter here is recomputed from the log rather than
 * incremented as entries arrive — a re-emitted agent entry replaces its
 * predecessor, and adding its tokens on top would double-count them.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { escapeXml } from "../xml.js";
import type { WorkflowRunEntryData } from "./entry.js";
import type { WorkflowJournalEntry } from "./journal.js";
import type { WorkflowMeta } from "./meta.js";
import { activePhaseLabel, collapse, elapsedMs, stats, type WorkflowEntry, type WorkflowRunStatus } from "./progress.js";
import type { WorkflowControl, WorkflowRunResult } from "./runtime.js";

/** `wf_` + hex, matching Claude Code's `^wf_[a-z0-9-]{6,}$` run ids. */
export function workflowRunId(): string {
  return `wf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export interface WorkflowTask {
  /** Discriminator, alongside Claude Code's `local_agent` / `local_bash`. */
  type: "local_workflow";
  id: string;
  status: WorkflowRunStatus;
  script: string;
  /** Where the script can be edited and re-run from. */
  scriptPath?: string;
  args?: unknown;
  meta?: WorkflowMeta;
  workflowName?: string;
  /** The `tool_use_id` of the call that started this, when one did. */
  toolCallId?: string;

  /**
   * Pause, skip and retry, once the run is up.
   *
   * Absent before the runtime hands it over and after the run settles — the
   * dialog treats "no control" as "those keys do nothing", which is the same
   * thing it does for a run that has finished.
   */
  control?: WorkflowControl;
  /** When the current pause started, so `totalPausedMs` can be closed out. */
  pausedAt?: number;

  /** Where this run records its own settled calls, for a later resume. */
  journalPath?: string;
  /** A previous run's journal, when this call asked to resume one. */
  replay?: readonly WorkflowJournalEntry[];
  /** The run id this one resumed, for the result line that says so. */
  resumedFrom?: string;
  /** How many agents came back from {@link replay} instead of being spawned. */
  replayedCount: number;

  /**
   * The event log, in first-emission order, holding each agent's latest entry
   * only — see {@link updateWorkflowProgressBatch}. Logs and phases append.
   */
  workflowProgress: WorkflowEntry[];
  /** Agent index → its entry's position in {@link workflowProgress}. */
  agentSlots: Map<number, number>;
  /** Bumped once per applied batch, so a renderer can tell nothing changed. */
  progressVersion: number;
  agentCount: number;
  /**
   * Agents that have settled successfully, recomputed with the other counters.
   *
   * Cached rather than derived on read because the fleet list asks five times a
   * second: deriving it there would walk the whole progress log on every
   * tick, which for a thousand-agent run is real work in the render loop.
   */
  doneCount: number;
  /** `Reviewing (2/3)` — the phases with work outstanding, or "". Cached like {@link doneCount}. */
  phaseLabel: string;
  totalTokens: number;
  totalToolCalls: number;
  logs: string[];

  abortController: AbortController;
  /** The run itself and its host calls that have not ended: what a stop waits for. */
  inFlight: Set<Promise<unknown>>;
  startTime: number;
  endTime?: number;
  /** Excluded from the elapsed clock the header shows. */
  totalPausedMs: number;

  /** The script's return value, once the run produced one. */
  value?: unknown;
  error?: string;
  /** The run's failure lines, for the notification's `<failures>`. */
  failures?: string[];
  /** `session_end`: killed by the session shutting down, not by the user. */
  stopReason?: "session_end";
}

/** Keep `call` in `calls` until it settles, either way. Returns `call` itself. */
export function trackInFlight<T>(calls: Set<Promise<unknown>>, call: Promise<T>): Promise<T> {
  calls.add(call);
  const done = () => { calls.delete(call); };
  call.then(done, done);
  return call;
}

export function createWorkflowTask(init: {
  id: string;
  script: string;
  scriptPath?: string;
  args?: unknown;
  meta?: WorkflowMeta;
  toolCallId?: string;
  startTime?: number;
  journalPath?: string;
  replay?: readonly WorkflowJournalEntry[];
  resumedFrom?: string;
}): WorkflowTask {
  return {
    type: "local_workflow",
    id: init.id,
    status: "running",
    script: init.script,
    scriptPath: init.scriptPath,
    args: init.args,
    meta: init.meta,
    workflowName: init.meta?.name,
    toolCallId: init.toolCallId,
    journalPath: init.journalPath,
    replay: init.replay,
    resumedFrom: init.resumedFrom,
    replayedCount: 0,
    workflowProgress: [],
    agentSlots: new Map(),
    progressVersion: 0,
    agentCount: 0,
    doneCount: 0,
    phaseLabel: "",
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    abortController: new AbortController(),
    inFlight: new Set(),
    startTime: init.startTime ?? Date.now(),
    totalPausedMs: 0,
  };
}

/**
 * Apply one batch of progress entries.
 *
 * Batched rather than per-entry because that is how the worker emits them, and
 * because every counter below is an O(log) recompute — doing it once per fan-out
 * frame instead of once per agent is the difference that keeps a 200-agent run
 * cheap to render.
 */
export function updateWorkflowProgressBatch(
  task: WorkflowTask,
  entries: readonly WorkflowEntry[],
): void {
  if (entries.length === 0) return;
  for (const entry of entries) {
    // An agent's newer entry replaces its older one in place. Every reader goes
    // through `collapse`, which keeps only the latest entry per index, so this
    // loses nothing — and a running child's live counters, re-emitted on every
    // tool and message, would otherwise grow the log (and the session entry it
    // is persisted into) by one entry each.
    const slot = entry.type === "workflow_agent" ? task.agentSlots.get(entry.index) : undefined;
    if (slot !== undefined) {
      task.workflowProgress[slot] = entry;
      continue;
    }
    if (entry.type === "workflow_agent") task.agentSlots.set(entry.index, task.workflowProgress.length);
    task.workflowProgress.push(entry);
  }
  task.progressVersion++;

  const collapsed = collapse(task.workflowProgress);
  const { agents, logs } = collapsed;
  task.logs = logs;
  task.phaseLabel = activePhaseLabel(collapsed, task.meta?.phases);
  // `agentCount` is what the runtime has scheduled, which can lead what the log
  // has seen — never let a recompute walk it backwards.
  task.agentCount = Math.max(task.agentCount, agents.length);

  let totalTokens = 0;
  let totalToolCalls = 0;
  let done = 0;
  for (const agent of agents) {
    totalTokens += agent.tokens ?? 0;
    totalToolCalls += agent.toolCalls ?? 0;
    // Counted off the collapsed agents, so a re-emitted row counts once.
    if (agent.state === "done") done++;
  }
  task.totalTokens = totalTokens;
  task.totalToolCalls = totalToolCalls;
  task.doneCount = done;
}

/**
 * Hold the run, and stop its clock.
 *
 * The elapsed figure every surface shows subtracts `totalPausedMs`, so a run
 * left paused overnight does not come back reading as a twelve-hour run.
 */
export function pauseWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
  if (task.status !== "running" || task.control === undefined) return false;
  task.control.pause();
  task.status = "paused";
  task.pausedAt = now;
  return true;
}

/** Let it go again, banking however long it was held. */
export function resumeWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
  if (task.status !== "paused" || task.control === undefined) return false;
  task.control.resume();
  task.status = "running";
  task.totalPausedMs = (task.totalPausedMs ?? 0) + Math.max(0, now - (task.pausedAt ?? now));
  task.pausedAt = undefined;
  return true;
}

/** Settle a task from the run's own result. */
export function completeWorkflowTask(task: WorkflowTask, result: WorkflowRunResult): void {
  // Banked before the status moves off "paused": a run that finished while held
  // still spent that time held, and the elapsed figure has to say so.
  if (task.pausedAt !== undefined) {
    task.totalPausedMs = (task.totalPausedMs ?? 0) + Math.max(0, Date.now() - task.pausedAt);
    task.pausedAt = undefined;
  }
  // Nothing left to control, and holding the handle would let the dialog offer
  // pause on a run that has already stopped.
  task.control = undefined;
  task.status = result.status;
  task.meta ??= result.meta;
  task.workflowName ??= result.meta.name;
  task.agentCount = Math.max(task.agentCount, result.agentCount);
  task.replayedCount = result.replayedCount;
  task.value = result.value;
  task.error = result.error;
  task.failures = result.failures;
  task.endTime = Date.now();
}

/**
 * Settle a task that never produced a result — a script rejected before the
 * worker started (bad `meta`, oversized source, non-JSON `args`).
 */
export function failWorkflowTask(task: WorkflowTask, error: string): void {
  task.control = undefined;
  task.pausedAt = undefined;
  task.status = "failed";
  task.error = error;
  task.endTime = Date.now();
}

/** The run's outcome as text, for the notification and the LLM-facing result. */
export function workflowResultText(task: WorkflowTask): string {
  if (task.error !== undefined) return task.error;
  if (task.value === undefined) return "No output.";
  if (typeof task.value === "string") return task.value;
  return JSON.stringify(task.value, null, 2);
}

/**
 * Whether a run known only from its saved record can be resumed, and whether
 * a resume would replay anything. Its journal is created by the first agent
 * call that settles and sits in the OS temp dir, so a missing file means that
 * nothing settled or that the file was cleared: either way a resume runs every
 * agent live, which the tool's result already says. Only a run that never had
 * a journal is refused, as a live one is. `reason` completes "cannot be
 * resumed —".
 */
export function savedRunResumable(
  saved: Pick<WorkflowRunEntryData, "journalPath">,
): { ok: true; journalPath: string; replayable: boolean } | { ok: false; reason: string } {
  if (saved.journalPath === undefined) return { ok: false, reason: "it has no journal to resume from" };
  return { ok: true, journalPath: saved.journalPath, replayable: existsSync(saved.journalPath) };
}

/**
 * Resolve a `resumeFromRunId` against the runs this session has seen: the
 * runs live in this process first, then the session's saved records of
 * earlier ones (`saved`, latest per run), which outlast a reload or a restart.
 *
 * Same-session only, and deliberately so: the journal lives beside the
 * session's task files, and a run id from another session would silently find
 * nothing to replay — reporting that as "resumed" would be a lie the caller
 * could not see through. An unknown id is an error rather than a cold start,
 * because a caller that asked to resume is expecting not to pay.
 */
export function resolveResumeTarget(
  runId: string | undefined,
  tasks: ReadonlyMap<string, WorkflowTask>,
  saved: readonly WorkflowRunEntryData[] = [],
):
  | undefined
  | { ok: true; runId: string; journalPath: string; scriptPath: string }
  | { ok: false; message: string } {
  const id = runId?.trim();
  if (id === undefined || id === "") return undefined;

  const prior = tasks.get(id);
  if (prior === undefined) {
    const record = saved.find((entry) => entry.runId === id);
    if (record !== undefined) {
      const resumable = savedRunResumable(record);
      if (!resumable.ok) return { ok: false, message: `Workflow "${id}" cannot be resumed — ${resumable.reason}.` };
      return { ok: true, runId: id, journalPath: resumable.journalPath, scriptPath: record.scriptPath ?? "" };
    }
    const known = [...new Set([...tasks.keys(), ...saved.map((entry) => entry.runId)])];
    return {
      ok: false,
      message:
        `No workflow run "${id}" in this session. ` +
        (known.length > 0
          ? `Runs this session: ${known.join(", ")}.`
          : "Nothing has run yet — call this without `resumeFromRunId`."),
    };
  }
  if (prior.status === "running") {
    return {
      ok: false,
      message: `Workflow "${id}" is still running. Stop it from /agents → Workflows before resuming it.`,
    };
  }
  if (prior.journalPath === undefined) {
    return { ok: false, message: `Workflow "${id}" has no journal to resume from.` };
  }
  return {
    ok: true,
    runId: id,
    journalPath: prior.journalPath,
    // The persisted copy, which is what `scriptPath` holds when the call had
    // no file of its own.
    scriptPath: prior.scriptPath ?? "",
  };
}

/** `<task-notification>`, in the same shape a finished background agent sends. */
export function formatWorkflowNotification(task: WorkflowTask, now = Date.now()): string {
  const totals = stats(task.workflowProgress, task.agentCount);
  const status =
    task.status === "completed" ? "Done"
    : task.status === "killed" ? "Stopped"
    : `Error: ${task.error ?? "unknown"}`;
  const result = workflowResultText(task);
  return [
    `<task-notification>`,
    `<task-id>${task.id}</task-id>`,
    task.toolCallId ? `<tool-use-id>${escapeXml(task.toolCallId)}</tool-use-id>` : null,
    task.scriptPath ? `<script>${escapeXml(task.scriptPath)}</script>` : null,
    `<status>${escapeXml(status)}</status>`,
    `<summary>Workflow "${escapeXml(task.workflowName ?? task.id)}" ${task.status} — ${totals.done}/${totals.total} agents${
      task.replayedCount > 0 ? `, ${task.replayedCount} replayed from ${escapeXml(task.resumedFrom ?? "an earlier run")}` : ""
    }</summary>`,
    `<result>${escapeXml(result.length > 4000 ? `${result.slice(0, 4000)}\n...(truncated)` : result)}</result>`,
    // Compatible with Claude Code's: every failure line, capped, and absent
    // when nothing failed.
    task.failures?.length ? `<failures>${escapeXml(task.failures.join("\n").slice(0, 40_000))}</failures>` : null,
    `<usage><total_tokens>${task.totalTokens}</total_tokens><tool_uses>${task.totalToolCalls}</tool_uses><duration_ms>${elapsedMs(task, now)}</duration_ms></usage>`,
    `</task-notification>`,
  ].filter(Boolean).join("\n");
}
