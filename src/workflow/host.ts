/**
 * host.ts — binds a workflow run to the real `AgentManager`.
 *
 * `runtime.ts` deliberately knows nothing about this extension: its only seam is
 * the injected {@link WorkflowHost}, which is what keeps the runtime's tests
 * free of sessions, models and git. This file is the other half of that seam —
 * everything the script can reach through `agent()`, `resume` and `gate` ends up
 * here, and nowhere else.
 *
 * Four mappings carry most of the weight:
 *
 *   - **ids.** The runtime hands out its own `wf-agent-N` handles before
 *     anything spawns, because it needs a stable progress-entry identity. The
 *     manager issues a different id when the child actually starts. `records`
 *     is the translation, and it is kept for the whole run rather than cleared
 *     on completion: `resume` reaches back to a child that has already
 *     finished.
 *   - **agent type and model.** Resolved through `resolveSpawnType` and
 *     `getAgentConfig` — the same dispatch the `Agent` tool uses — so a
 *     workflow and a tool call disagree about nothing.
 *   - **failure.** A strict worktree-isolation failure throws out of
 *     `spawnAndWait`; the script must see that as an agent that failed
 *     (`{ok: false}` → `null`), not as an unhandled rejection that takes the
 *     run down.
 *   - **when a `gate` runs.** For an isolated child it cannot wait until the
 *     spawn resolves: the manager commits the worktree to a branch and deletes
 *     the copy inside the child's own settle, so by then the only tree left to
 *     run `npm test` in is the main one — which would report on code the child
 *     never wrote. So the gate runs from `onBeforeWorktreeCleanup`, inside that
 *     settle, and the verdict travels back on the spawn result. `runGate` still
 *     exists for a child that had no worktree; the runtime uses whichever of
 *     the two happened, never both.
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { reopenTarget, worktreeLost } from "../agent-record-entry.js";
import type { ToolActivity } from "../agent-runner.js";
import { getAgentConfig, resolveSpawnType } from "../agent-types.js";
import { resolveModel } from "../model-resolver.js";
import { checkModelScope } from "../model-scope.js";
import type { AgentRecord, ThinkingLevel } from "../types.js";
import { getLifetimeTotal } from "../usage.js";
import type { WorkflowGateResult, WorkflowHost, WorkflowSpawnRequest, WorkflowSpawnResult } from "./runtime.js";
import { resolveWorkflowSource } from "./saved.js";
import { trackInFlight } from "./task.js";

/**
 * Wall-clock bound on a `gate` command. Generous — a gate is routinely a test
 * suite — but not unbounded: `pi.exec` reports a timeout as `killed`, and a
 * gate that hangs forever would wedge the agent slot it is holding.
 */
export const DEFAULT_GATE_TIMEOUT_MS = 10 * 60_000;

export interface WorkflowHostOptions {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  manager: AgentManager;
  /** The run's abort signal, so killing the workflow kills its children. */
  signal?: AbortSignal;
  /** Groups child transcripts under the parent session. */
  rootSessionId?: string;
  /**
   * The run id every child is stamped with.
   *
   * What makes them the workflow's rather than the session's: stamped children
   * are filtered out of the fleet list, the widget, the `/agents` menus and
   * `@handle` resolution, and they take no `maxConcurrent` slot. The run
   * reports for them, and it has its own concurrency cap.
   */
  workflowId?: string;
  gateTimeoutMs?: number;
  /** Holds each spawn, resume and gate until it ends, so a stop can wait for them. */
  inFlight?: Set<Promise<unknown>>;
}

/**
 * Where the child worked, when that directory still exists.
 *
 * The guard is not defensive padding. `cleanupWorktree` commits the child's
 * changes to a branch and *removes* the copy before `spawnAndWait` resolves, so
 * an isolated child's worktree is normally already gone by the time a result is
 * built. That is exactly why a gate cannot wait until here — it runs from
 * `onBeforeWorktreeCleanup` instead — and why this reports nothing rather than
 * a path that no longer exists: handing a stale path to a command would fail
 * every gated worktree agent with a spawn error instead of a test result.
 */
function childCwd(record: AgentRecord): string | undefined {
  // `path`, not `workPath`: a workflow spawn never passes a cwd, so the manager
  // runs the child at the copied repo's root.
  const path = record.worktree?.path;
  return path !== undefined && existsSync(path) ? path : undefined;
}

/**
 * Whether the child itself succeeded — the same condition {@link toSpawnResult}
 * turns into `ok`, read from the live record so the pre-cleanup hook can tell a
 * finished child from a failed one before the result exists.
 */
function succeeded(record: AgentRecord | undefined): boolean {
  return record?.status === "completed" || record?.status === "steered";
}

/** Translate a settled record into what the script sees. */
/**
 * The effective-configuration half of a record, in the runtime's pi-free shape.
 *
 * `AgentRecord.invocation` is the one authoritative place for it (#168); this
 * only renames the fields across the boundary. Returns undefined until the
 * child's session has reported a model, which is when any of it is knowable.
 */
function resolvedInfo(record: AgentRecord | undefined) {
  const invocation = record?.invocation;
  if (invocation?.modelName === undefined) return undefined;
  return {
    modelName: invocation.modelName,
    modelId: invocation.modelId,
    thinking: invocation.thinking,
    requestedThinking: invocation.requestedThinking,
    requestedModel: invocation.requestedModel,
  };
}

type InvocationUsage = Required<Pick<WorkflowSpawnResult, "tokens" | "outputTokens" | "toolCalls">>;

/**
 * This invocation's counters: the record's lifetime totals minus `baseline`,
 * which a resume of a still-live record takes before it starts so the resumed
 * row counts only its continuation.
 */
function usageSince(record: AgentRecord, baseline?: InvocationUsage): InvocationUsage {
  return {
    tokens: getLifetimeTotal(record.lifetimeUsage) - (baseline?.tokens ?? 0),
    // Reported separately from `tokens`. The script's `budget` counts *output*
    // tokens, as Claude Code's does — billing the input and cache reads a
    // fan-out re-sends would over-report it by an order of magnitude and make
    // the documented guards useless.
    outputTokens: (record.lifetimeUsage?.output ?? 0) - (baseline?.outputTokens ?? 0),
    toolCalls: record.toolUses - (baseline?.toolCalls ?? 0),
  };
}

/**
 * The manager hooks that forward a running child's counters to its row. Tools
 * count on completion, and tokens on finalized `message_end` usage — never on
 * streaming estimates.
 */
function progressHooks(report: () => void) {
  return {
    onToolActivity: (activity: ToolActivity) => { if (activity.type === "end") report(); },
    onAssistantUsage: report,
  };
}

function toSpawnResult(record: AgentRecord, baseline?: InvocationUsage): WorkflowSpawnResult {
  const { tokens, outputTokens, toolCalls } = usageSince(record, baseline);
  const cwd = childCwd(record);
  const common = {
    ...(tokens > 0 ? { tokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(toolCalls > 0 ? { toolCalls } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };

  if (succeeded(record)) {
    return {
      ...common,
      ok: true,
      // The schema'd payload when there is one: `result` is prose, and for a
      // worktree child it has had the branch note appended, so it would not
      // parse. A child asked for a schema that produced none never reaches
      // here — `runAgent` reports that through `failure`.
      text: record.structuredJson ?? record.result ?? "",
      ...(record.structuredRetried ? { structuredRetried: true } : {}),
    };
  }
  // "stopped" is someone reaching in and stopping this child — /agents, the
  // fleet list, a workflow abort. That is the same thing the workflows dialog's
  // skip action means, so it renders as skipped rather than failed.
  if (record.status === "stopped") {
    return { ...common, ok: false, skipped: true, error: record.error ?? "Stopped." };
  }
  return { ...common, ok: false, error: record.error ?? `Agent ${record.status}.` };
}

/** Shell used to run a `gate` command, mirroring how a user would type it. */
const GATE_SHELL: readonly [string, string] =
  process.platform === "win32" ? ["cmd", "/c"] : ["sh", "-c"];

export function createWorkflowHost(deps: WorkflowHostOptions): WorkflowHost {
  const { pi, ctx, manager } = deps;
  /** Runtime agent id → the manager record it spawned. Never pruned mid-run. */
  const records = new Map<string, string>();
  /**
   * Manager record id → what reopening that child needs once the manager has
   * evicted it, ten minutes after it finished. A long review or a merge queue
   * outlasts that easily, and `resume` must still reach the child (#385).
   * Lives exactly as long as the run, like `records`, so memory stays bounded
   * by the run itself; the manager keeps no tombstone for an owned child.
   */
  const settled = new Map<string, Pick<AgentRecord, "type" | "description" | "sessionFile"> & { worktreeLost: boolean }>();
  const remember = (record: AgentRecord): void => {
    settled.set(record.id, {
      type: record.type,
      description: record.description,
      sessionFile: record.sessionFile,
      worktreeLost: worktreeLost(record),
    });
  };
  /**
   * scopeModels warnings already toasted, so a fan-out that pins one
   * out-of-scope agent file raises one notification rather than one per child.
   * Kept for the whole run: the same message is the same warning at agent 200
   * as it was at agent 1.
   */
  const warnedScopeMessages = new Set<string>();

  /**
   * Run a gate command in `cwd`. The only place a gate is executed — `runGate`
   * and the pre-cleanup hook both come through here — so "gate passed" is
   * decided from one behaviour, whichever route the command took.
   */
  async function executeGate(command: string, cwd: string): Promise<WorkflowGateResult> {
    // The runtime goes from a finished child to its gate without checking for
    // an abort, so a stop landing in between would start a command afterwards.
    if (deps.signal?.aborted) return { ok: false, output: "Workflow aborted." };
    const result = await pi.exec(GATE_SHELL[0], [GATE_SHELL[1], command], {
      cwd,
      timeout: deps.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
    const output = [result.stdout, result.stderr]
      .map(stream => stream.trim())
      .filter(Boolean)
      .join("\n");
    // `pi.exec` reports a timeout as `killed` with exit code 0, so the code
    // alone would read a killed gate as a passing one.
    if (result.killed) {
      return { ok: false, output: output || `Gate command timed out: ${command}` };
    }
    return { ok: result.code === 0, output };
  }

  /**
   * Resume a child the manager has evicted: reopen its saved session under the
   * same id, still owned by this run, as `Agent({ resume })` does for a
   * top-level agent. The continuation runs under the agent type's current
   * definition, like every reopen — the script's model, schema and isolation
   * for the first run are not replayed.
   */
  async function reopenAgent(
    id: string,
    prompt: string,
    onResolved: WorkflowSpawnRequest["onResolved"],
    onProgress: WorkflowSpawnRequest["onProgress"],
  ): Promise<WorkflowSpawnResult> {
    const kept = settled.get(id);
    if (kept === undefined) return { ok: false, error: `Agent ${id} cannot be resumed — it never finished a run to resume from.` };
    const reopen = reopenTarget(kept.type, kept.sessionFile, kept.worktreeLost);
    if (!reopen.ok) return { ok: false, error: `Agent ${id} cannot be resumed — ${reopen.reason}.` };
    const config = getAgentConfig(reopen.type);
    // A reclaimed record starts from zero, so its lifetime totals already are
    // this continuation's — no baseline, unlike a resume of a live record.
    const reportProgress = () => {
      const record = manager.getRecord(id);
      if (record !== undefined) onProgress?.(usageSince(record));
    };
    try {
      const { record } = await manager.spawnAndWait(
        pi,
        ctx,
        reopen.type,
        prompt,
        {
          description: kept.description,
          resumeSessionFile: reopen.sessionFile,
          reclaim: { id },
          ...(config?.isolated !== undefined ? { isolated: config.isolated } : {}),
          ...(deps.workflowId !== undefined ? { workflowId: deps.workflowId } : {}),
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          ...(deps.rootSessionId !== undefined ? { rootSessionId: deps.rootSessionId } : {}),
          ...progressHooks(reportProgress),
        },
        () => { onResolved?.({ recordId: id }); reportProgress(); },
      );
      remember(record);
      const info = resolvedInfo(record);
      if (info !== undefined) onResolved?.(info);
      return toSpawnResult(record);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const host = {
    async spawnAgent(request) {
      const dispatch = resolveSpawnType(request.agentType);
      if (!dispatch.ok) return { ok: false, error: dispatch.message };

      // Same precedence as the Agent tool: the caller's model wins, the agent
      // definition's is next, and the parent's is the floor. A model the script
      // named and we cannot resolve is an error; one the definition named falls
      // back to the parent silently, because the script never asked for it.
      let model = ctx.model;
      const config = getAgentConfig(dispatch.type);
      const modelInput = request.model ?? config?.model;
      if (modelInput !== undefined) {
        const resolved = resolveModel(modelInput, ctx.modelRegistry);
        if (typeof resolved === "string") {
          if (request.model !== undefined) return { ok: false, error: resolved };
        } else {
          model = resolved;
        }
      }

      // Same scopeModels policy as the Agent tool and the nested delegation
      // tools: a script's `agent({ model })` is a runtime LLM choice, and the
      // script is written by the model, so it must not reach a model the user's
      // enabledModels list excludes. `callerSupplied` keys off `request.model`
      // and NOT `modelInput` — the latter has already absorbed the agent file's
      // own `model:`, which is user-authored config and so earns the
      // warn-and-proceed branch rather than a refusal.
      const scopeVerdict = checkModelScope({
        model,
        cwd: ctx.cwd,
        modelRegistry: ctx.modelRegistry,
        callerSupplied: request.model !== undefined,
        agentLabel: config?.displayName ?? dispatch.type,
        modelInput,
      });
      // This agent's failure, not the run's — the same shape a bad agent type
      // takes above. The script sees `null` and its siblings carry on, which is
      // the difference between one refused model and a discarded fan-out.
      if (scopeVerdict.kind === "error") return { ok: false, error: scopeVerdict.message };
      if (scopeVerdict.kind === "warn" && !warnedScopeMessages.has(scopeVerdict.message)) {
        warnedScopeMessages.add(scopeVerdict.message);
        ctx.ui.notify(scopeVerdict.message, "warning");
      }

      /**
       * The gate's verdict, set only if the hook below actually ran the command.
       * Its presence is what stops the runtime running the gate a second time,
       * so it is set on the failure route too — a gate we tried and could not
       * complete is a failed gate, never an un-run one that then re-runs
       * against the wrong tree.
       */
      let gate: WorkflowGateResult | undefined;
      let spawnedId: string | undefined;

      /**
       * Hand the child's EFFECTIVE configuration back to the run.
       *
       * `AgentRecord.invocation` is the one authoritative place for it (#168),
       * filled by the manager the moment the child's session exists — which is
       * before this fires, so it is populated by the time we read it. Reading it
       * rather than re-deriving "the session, else the request" is the whole
       * point of that field existing.
       */
      let sessionReady = false;
      const reportResolved = () => {
        // Called from BOTH the session hook and the spawn hook, because their
        // order is not guaranteed: the manager fires `onSpawned` after
        // `runAgent` returns, but `runAgent` decides when its own
        // `onSessionCreated` fires — synchronously, for a stub. Each fires once,
        // so the first call finds a half missing and returns, and the second is
        // the one that reports.
        if (!sessionReady || spawnedId === undefined) return;
        const info = resolvedInfo(manager.getRecord(spawnedId));
        if (info !== undefined) request.onResolved?.(info);
      };
      const reportProgress = () => {
        const record = spawnedId === undefined ? undefined : manager.getRecord(spawnedId);
        if (record !== undefined) request.onProgress?.(usageSince(record));
      };
      const command = request.gate;
      /**
       * Verify the child's work while its worktree still exists.
       *
       * The manager destroys that copy inside the child's own settle, so this
       * is the last (and only) moment at which `npm test` can mean "the code
       * this child just wrote" rather than "whatever is in the main tree".
       */
      const onBeforeWorktreeCleanup =
        command === undefined
          ? undefined
          : async (worktreePath: string): Promise<void> => {
              // A failed child's gate is never consulted — the runtime reports
              // the child's own failure — so running it would be pure cost.
              if (spawnedId === undefined || !succeeded(manager.getRecord(spawnedId))) return;
              try {
                gate = await executeGate(command, worktreePath);
              } catch (error) {
                gate = { ok: false, output: error instanceof Error ? error.message : String(error) };
              }
            };

      try {
        const { record } = await manager.spawnAndWait(
          pi,
          ctx,
          dispatch.type,
          request.prompt,
          {
            description: request.label,
            // Same as the Agent tool: `isolated` comes off the agent definition.
            // Left out, a hermetic agent's script-spawned children loaded every
            // host extension and picked up its MCP and web tools.
            ...(config?.isolated !== undefined ? { isolated: config.isolated } : {}),
            // The stamp is what keeps this child out of the session's
            // `maxConcurrent` pool — see `occupiesPoolSlot`. The run already
            // bounds how many of its agents run at once, and counting them
            // twice would let one fan-out starve everything else the user is
            // doing. No `bypassQueue` needed: an agent outside the pool is
            // never queued behind it.
            ...(deps.workflowId !== undefined ? { workflowId: deps.workflowId } : {}),
            ...(model !== undefined ? { model } : {}),
            // Validated worker-side against the same list pi accepts, so the
            // cast asserts what the boundary has already checked. Left unset,
            // the agent definition's `thinking` (then the parent's) still wins —
            // same precedence as `model` above.
            ...(request.effort !== undefined ? { thinkingLevel: request.effort as ThinkingLevel } : {}),
            // Seeded with the REQUEST, not the outcome. The manager overwrites
            // the effective half at session creation; without a seed there is
            // nothing for it to compare against, so a level pi clamped would be
            // indistinguishable from one that was honoured.
            //
            // Only the level. #182's other half — a caller parameter an agent
            // file outranked — cannot arise here: this path resolves
            // `request.model ?? config?.model`, so the script always wins and
            // therefore always got what it asked for. Seeding a `requestedModel`
            // would describe a precedence this path does not have.
            invocation: {
              ...(request.effort !== undefined ? { thinking: request.effort as ThinkingLevel } : {}),
            },
            // Fires once the child's session exists, which is where the model
            // and the clamped thinking level first become knowable.
            onSessionCreated: () => { sessionReady = true; reportResolved(); },
            ...progressHooks(reportProgress),
            ...(request.schema !== undefined ? { structuredOutput: request.schema } : {}),
            ...(request.disallowedTools !== undefined ? { disallowedTools: request.disallowedTools } : {}),
            ...(request.isolation !== undefined ? { isolation: request.isolation } : {}),
            ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
            ...(deps.rootSessionId !== undefined ? { rootSessionId: deps.rootSessionId } : {}),
            ...(onBeforeWorktreeCleanup !== undefined ? { onBeforeWorktreeCleanup } : {}),
          },
          id => {
            spawnedId = id;
            records.set(request.agentId, id);
            // Ahead of `reportResolved`, and not folded into it: that one waits
            // for the child's session so it can name the effective model, while
            // the record id is known here and is what the inspector opens a
            // conversation on. A child that fails before its session resolves
            // would otherwise never be openable at all.
            request.onResolved?.({ recordId: id });
            reportResolved();
            // Counters a stub reported synchronously, before the id existed.
            reportProgress();
          },
        );
        remember(record);
        return { ...toSpawnResult(record), ...(gate !== undefined ? { gate } : {}) };
      } catch (error) {
        // Strict worktree isolation rejects out of `awaitStartup` — the child
        // never ran. That is this agent's failure, not the run's: the script
        // sees `null` and its siblings carry on.
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },

    abortAgent(agentId) {
      const id = records.get(agentId);
      // Nothing to abort before the manager has issued an id — the child is
      // still in startup, and the run's own signal reaches it there.
      if (id !== undefined) manager.abort(id);
    },

    async resumeAgent(agentId, prompt, onResolved, onProgress) {
      const id = records.get(agentId);
      if (id === undefined) {
        return { ok: false, error: `Cannot resume "${agentId}" — it never started.` };
      }
      // A live record carries the earlier runs' totals; the resumed row counts
      // only what this continuation adds.
      const previous = manager.getRecord(id);
      const baseline = previous === undefined ? undefined : usageSince(previous);
      const record = await manager.resume(id, prompt, deps.signal, progressHooks(() => {
        const current = manager.getRecord(id);
        if (current !== undefined) onProgress?.(usageSince(current, baseline));
      }));
      // No live session: the manager evicted the child, or it never got as far
      // as having one. `reopenAgent` refuses the second with the reason — and a
      // record still in memory without a session is refused by the manager,
      // which never reopens an id that is still live.
      if (record === undefined) return reopenAgent(id, prompt, onResolved, onProgress);
      // The resumed row is built from scratch, so it has to be told the same
      // thing the first one was — the child's session already exists, so this is
      // simply read back rather than waited for. The id goes first for the same
      // reason it does on the spawn path: it is knowable even when the rest is
      // not.
      onResolved?.({ recordId: id });
      const info = resolvedInfo(record);
      if (info !== undefined) onResolved?.(info);
      return toSpawnResult(record, baseline);
    },

    /**
     * Resolve a nested `workflow()` reference. The runtime decides whether what
     * comes back is a workflow; this only finds it.
     */
    loadWorkflow(ref) {
      return resolveWorkflowSource(ref, ctx.cwd);
    },

    // Reached only for a gate the spawn did not already run — a child with no
    // worktree of its own, or a host wired without the pre-cleanup hook.
    async runGate(command, gate) {
      // The child's worktree when it had one and it survived; otherwise the
      // session's own directory, which is where a non-isolated child worked.
      return await executeGate(command, gate.cwd ?? ctx.cwd);
    },
  } satisfies WorkflowHost;

  const track = <T>(call: Promise<T>): Promise<T> =>
    deps.inFlight !== undefined ? trackInFlight(deps.inFlight, call) : call;
  return {
    ...host,
    spawnAgent: request => track(host.spawnAgent(request)),
    resumeAgent: (agentId, prompt, onResolved, onProgress) =>
      track(host.resumeAgent(agentId, prompt, onResolved, onProgress)),
    runGate: (command, gate) => track(host.runGate(command, gate)),
  };
}
