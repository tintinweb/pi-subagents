/**
 * Cross-extension RPC handlers for the subagents extension.
 *
 * Exposes ping, spawn, stop, consume, steer, get, list, workflow_get,
 * workflow_list, and workflow_stop RPCs over the pi.events event bus, using
 * per-request scoped reply channels.
 *
 * Reply envelope follows pi-mono convention:
 *   success → { success: true, data?: T }
 *   error   → { success: false, error: string }
 *
 * @see docs/rpc.md — the caller-facing integration reference: spawn options
 * (including the fields spawnTopLevel strips), every error string, the
 * completion-notification race, and what protocol version 2 does not promise.
 */

import { isTopLevelAgent } from "./agent-manager.js";
import { type ModelRegistry, resolveModel } from "./model-resolver.js";
import { checkModelScope } from "./model-scope.js";
import { type SubagentInfo, toSubagentInfo } from "./subagent-info.js";
import type { AgentRecord } from "./types.js";
import type { WorkflowDetail, WorkflowInfo } from "./workflow-info.js";

/** Minimal event bus interface needed by the RPC handlers. */
export interface EventBus {
  on(event: string, handler: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

/** RPC reply envelope — matches pi-mono's RpcResponse shape. */
export type RpcReply<T = void> =
  | { success: true; data?: T }
  | { success: false; error: string };

/** RPC protocol version — bumped when the envelope or method contracts change. */
export const PROTOCOL_VERSION = 2;

/**
 * How long `subagents:rpc:stop` waits for the stopped agent and the agents it
 * owns to settle before replying `{ settled: false }`, and `workflow_stop` for
 * a run and its agents. Below the 10 s pi-tasks gives the stop reply, so a slow
 * settle never reads to it as a failed stop.
 */
export const STOP_SETTLE_TIMEOUT_MS = 5_000;

/** The largest `settleTimeoutMs` a `stop` or `workflow_stop` caller can ask for. */
export const STOP_SETTLE_TIMEOUT_MAX_MS = 60_000;

/**
 * What this build supports, on the `ping` reply. The envelope and spawn
 * contract are still `PROTOCOL_VERSION` 2; these name the additions a caller
 * may need to detect. A missing `features` array means a build older than all
 * of them. Append only: a consumer checks `features.includes(...)`.
 */
export const FEATURES = [
  "consume",
  "steer",
  "get",
  "list",
  "owned-lifecycle",
  "stop-settles",
  "settling",
  "notification-pending",
  "workflow-events",
  "workflow-get",
  "workflow-list",
  "workflow-result",
  "workflow-args",
  "workflow-logs",
  "saved-records",
  "child-sessions",
  "workflow-stop",
] as const;

/** Minimal AgentManager interface needed by the spawn/stop/consume RPCs. */
export interface SpawnCapable {
  spawn(pi: unknown, ctx: unknown, type: string, prompt: string, options: any): string;
  /** Resolves once the spawned agent is running; rejects on a startup failure. */
  awaitStartup(id: string): Promise<void>;
  abort(id: string): boolean;
  /**
   * Resolves true once the agent's run and every owned descendant's run have
   * settled, false if `timeoutMs` passes first.
   */
  waitForSettled(id: string, timeoutMs: number): Promise<boolean>;
  /**
   * Whether the agent or an agent it owns is still starting up or running,
   * whatever its status says — a stopped agent whose tool call ignored the
   * abort reads true until that call ends.
   */
  isSettling(id: string): boolean;
  /**
   * The record behind an id: the stop and steer handlers' ownership check, and
   * what `get` turns into a `SubagentInfo`. Unfiltered — owned agents included.
   */
  getRecord(id: string): AgentRecord | undefined;
  /**
   * The agent's latest saved record on the session's branch, for `get` once
   * the agent is no longer in memory: evicted, or from before a reload or a
   * restart.
   */
  getSaved(id: string): SubagentInfo | undefined;
  /** Every record the manager holds, owned agents included, any status. */
  listAgents(): AgentRecord[];
  /**
   * Whether the agent has settled but the parent has not been sent its
   * completion notification yet — still held for the parent's next boundary
   * or for its `group`. A notification that will start a parent turn.
   */
  isNotificationPending(id: string): boolean;
  /**
   * Mark a settled agent's result as read by the caller, suppressing the
   * completion notification — what `get_subagent_result` does when it returns
   * one. False when there is no such agent, or it has not settled yet.
   */
  consumeResult(id: string): boolean;
  /**
   * Deliver a message to a running or queued agent's conversation — what
   * `steer_subagent` does. False when the agent is unknown or has settled.
   */
  steer(id: string, message: string): boolean;
}

/**
 * Workflow runs: snapshots for `workflow_get` / `workflow_list`, and what
 * `workflow_stop` needs to end one.
 */
export interface WorkflowReader {
  /**
   * One run's live detail (summary + per-agent snapshot), or its saved record
   * once the run is no longer in memory, or undefined.
   */
  get(id: string): WorkflowDetail | undefined;
  /** Every current run, summary only. */
  list(): WorkflowInfo[];
  /**
   * Whether the run, one of its host calls, or an agent of the run or below it
   * has not ended yet, whatever the run's status says. False for a run known
   * only from its saved record.
   */
  isSettling(id: string): boolean;
  /** Signal the run to stop. Harmless when repeated. */
  abort(id: string): void;
  /**
   * Resolves true once nothing `isSettling` covers is left, false if
   * `timeoutMs` passes first.
   */
  waitForSettled(id: string, timeoutMs: number): Promise<boolean>;
}

export interface RpcDeps {
  events: EventBus;
  pi: unknown;                    // passed through to manager.spawn
  getCtx: () => unknown | undefined;  // returns current ExtensionContext
  manager: SpawnCapable;
  workflows: WorkflowReader;
}

export interface RpcHandle {
  unsubPing: () => void;
  unsubSpawn: () => void;
  unsubStop: () => void;
  unsubConsume: () => void;
  unsubSteer: () => void;
  unsubGet: () => void;
  unsubList: () => void;
  unsubWorkflowGet: () => void;
  unsubWorkflowList: () => void;
  unsubWorkflowStop: () => void;
}

/**
 * Wire a single RPC handler: listen on `channel`, run `fn(params)`,
 * emit the reply envelope on `channel:reply:${requestId}`.
 */
function handleRpc<P extends { requestId: string }>(
  events: EventBus,
  channel: string,
  fn: (params: P) => unknown | Promise<unknown>,
): () => void {
  return events.on(channel, async (raw: unknown) => {
    const params = raw as P;
    try {
      const data = await fn(params);
      const reply: { success: true; data?: unknown } = { success: true };
      if (data !== undefined) reply.data = data;
      events.emit(`${channel}:reply:${params.requestId}`, reply);
    } catch (err: any) {
      events.emit(`${channel}:reply:${params.requestId}`, {
        success: false, error: err?.message ?? String(err),
      });
    }
  });
}

/**
 * Register every RPC handler listed in the file header on the event bus.
 * Returns unsub functions for cleanup.
 */
export function registerRpcHandlers(deps: RpcDeps): RpcHandle {
  const { events, pi, getCtx, manager, workflows } = deps;

  const unsubPing = handleRpc(events, "subagents:rpc:ping", () => {
    return { version: PROTOCOL_VERSION, features: [...FEATURES] };
  });

  const unsubSpawn = handleRpc<{ requestId: string; type: string; prompt: string; options?: any }>(
    events, "subagents:rpc:spawn", async ({ type, prompt, options }) => {
      const ctx = getCtx();
      if (!ctx) throw new Error("No active session");

      // Cross-extension RPC callers (e.g. pi-tasks TaskExecute) naturally
      // forward serializable values, so options.model can be a string like
      // "openai-codex/gpt-5.5". Resolve it to a real Model instance here
      // — same pattern the scheduler path already uses — so the spawned
      // agent's auth lookup doesn't crash with "No API key found for
      // undefined".
      let normalizedOptions = options ?? {};
      // `!= null` on purpose: a JSON-forwarding caller can serialize an unset
      // field as null, and the runner reads `options.model ?? default`, so null
      // means "inherit" — not an override to resolve or scope-check.
      const override = normalizedOptions.model;
      if (override != null) {
        const { modelRegistry, cwd } = ctx as { modelRegistry?: ModelRegistry; cwd?: string };
        // Names the override the same way in both messages below; an object
        // override would otherwise interpolate as "[object Object]".
        const label = typeof override === "string" ? override : `${override.provider}/${override.id}`;
        if (!modelRegistry) {
          throw new Error(`Model override "${label}" provided but ctx.modelRegistry is unavailable`);
        }
        let model = override;
        if (typeof override === "string") {
          const resolved = resolveModel(override, modelRegistry);
          if (typeof resolved === "string") {
            // resolveModel returns a human-readable error string when the
            // input doesn't match any available model. Surface it instead of
            // silently falling back so the caller sees the auth/typo issue.
            throw new Error(resolved);
          }
          model = resolved;
          normalizedOptions = { ...normalizedOptions, model: resolved };
        }

        // A model on the RPC payload is an orchestrator-level choice, exactly
        // like Agent({ model }) — so it gets the Agent tool's hard error, never
        // the frontmatter warn (#240). The check reads the RESOLVED model:
        // resolveModel is fuzzy, so a bare "sonnet" can land on a provider the
        // caller never named. Frontmatter-pinned and parent-inherited models are
        // resolved later, in agent-runner, and keep warn-and-proceed.
        const verdict = checkModelScope({
          model,
          cwd: cwd ?? process.cwd(),
          modelRegistry,
          callerSupplied: true,
          agentLabel: type,
          modelInput: label,
        });
        if (verdict.kind === "error") throw new Error(verdict.message);
      }

      const id = manager.spawn(pi, ctx, type, prompt, normalizedOptions);
      // With isolation: "worktree" the agent starts asynchronously — wait for
      // it, so a strict-isolation failure is still an error envelope rather
      // than an id for an agent that never ran.
      await manager.awaitStartup(id);
      return { id };
    },
  );

  // Only the session's own agents are this RPC's to stop or steer. A nested
  // child or a workflow's agent is owned by something that is *waiting on it*,
  // and aborting or redirecting it out from under that owner turns another
  // extension's request into a failed step here. A live boundary: the
  // lifecycle events and `list` hand out every agent's id, owned ones
  // included, so a caller can name one it does not own. Same
  // refuse-what-we-should-not-touch stance as `consume` below.
  const assertOwned = (agentId: string): void => {
    const record = manager.getRecord(agentId);
    if (!record) throw new Error("Agent not found");
    if (!isTopLevelAgent(record)) throw new Error("Agent is owned by another agent or workflow");
  };

  /** The wait both stop handlers use: validated, defaulted and clamped. */
  const resolveSettleTimeout = (settleTimeoutMs: unknown): number => {
    if (settleTimeoutMs !== undefined && (typeof settleTimeoutMs !== "number" || !Number.isFinite(settleTimeoutMs))) {
      throw new Error("settleTimeoutMs must be a number of milliseconds");
    }
    return Math.min(Math.max(settleTimeoutMs ?? STOP_SETTLE_TIMEOUT_MS, 0), STOP_SETTLE_TIMEOUT_MAX_MS);
  };

  const unsubStop = handleRpc<{ requestId: string; agentId: string; settleTimeoutMs?: unknown }>(
    events, "subagents:rpc:stop", async ({ agentId, settleTimeoutMs }) => {
      const timeoutMs = resolveSettleTimeout(settleTimeoutMs);
      assertOwned(agentId);
      // `abort` returns false for a record that is neither running nor queued.
      // If its tree is still settling, this is a repeat stop after
      // `settled: false`, and it waits again. Otherwise the agent has finished:
      // not "not found", since the lookup above proved it exists.
      if (!manager.abort(agentId) && !manager.isSettling(agentId)) throw new Error("Agent is not running");
      // Stop means stopped: the reply waits until no tool call of this agent
      // or of any agent it owns can still land (#443). A caller that does not
      // care need not await it. `settled: false` says the bound passed first
      // and something may still be running; `get` then shows `settling`.
      return { settled: await manager.waitForSettled(agentId, timeoutMs) };
    },
  );

  // A caller that has already shown the model an agent's result — pi-tasks'
  // TaskOutput is the one in practice — says so here, so the completion
  // notification for that same result is not delivered on top of it and does
  // not cost the parent a turn. Deliberately outside the ping version
  // handshake: an extension built against protocol v2 simply never calls it.
  const unsubConsume = handleRpc<{ requestId: string; agentId: string }>(
    events, "subagents:rpc:consume", ({ agentId }) => {
      if (!manager.consumeResult(agentId)) throw new Error("Agent not found or still running");
    },
  );

  // An extension that spawned an agent over the bus and then learns something
  // that agent needs — a second CI failure on the head it is already fixing, a
  // review that landed mid-run — can hand it over instead of spawning a second
  // agent for the same work or dropping the fact. Additive: a caller detects
  // it through `FEATURES` on ping, not the version.
  const unsubSteer = handleRpc<{ requestId: string; agentId: string; message: unknown }>(
    events, "subagents:rpc:steer", ({ agentId, message }) => {
      if (typeof message !== "string" || message.trim().length === 0) throw new Error("Steer message must be a non-empty string");
      assertOwned(agentId);
      if (!manager.steer(agentId, message)) throw new Error("Agent is not running");
    },
  );

  // Snapshots, for a listener that joined after the lifecycle events it needed
  // had already fired — bound late, or reloaded mid-run. Reads only, so owned
  // agents are included: they carry `parentAgentId` / `workflowId` exactly as
  // on the events, and the caller filters. `assertOwned` guards only the
  // mutations. Detected through `FEATURES` on ping, like steer.
  //
  // Snapshots also say what the events cannot: `notificationPending`, set while
  // a settled agent's completion is still on its way to the parent. An
  // orchestrator that waits for "nothing active" must wait for it too, or the
  // notification starts a parent turn right after it concluded none would
  // (#103). Not on the events: `completed` fires before the notification is
  // queued, so there it would always read false.
  //
  // `settling` is the other half: set while a terminal agent's tree still has
  // a run in flight — a stopped agent whose tool call ignored the abort, or a
  // child still unwinding (#443). Not on the events either: the terminal
  // event fires from inside the settle path.
  const snapshot = (record: AgentRecord, now?: number) => {
    const terminal = record.status !== "running" && record.status !== "queued";
    return {
      ...toSubagentInfo(record, now),
      ...(terminal && manager.isSettling(record.id) ? { settling: true } : {}),
      ...(manager.isNotificationPending(record.id) ? { notificationPending: true } : {}),
    };
  };

  const unsubGet = handleRpc<{ requestId: string; agentId: string }>(
    events, "subagents:rpc:get", ({ agentId }) => {
      const record = manager.getRecord(agentId);
      if (record) return { agent: snapshot(record) };
      const saved = manager.getSaved(agentId);
      if (!saved) throw new Error("Agent not found");
      return { agent: saved };
    },
  );

  const unsubList = handleRpc(events, "subagents:rpc:list", () => {
    const now = Date.now();
    return { agents: manager.listAgents().map(record => snapshot(record, now)) };
  });

  // Workflow-run snapshots, for a consumer that missed `workflow_started` or
  // wants the live per-agent detail — pulled rather than pushed, at whatever
  // cadence the consumer wants. A run is top-level, so no ownership guard.
  // `get` carries the per-agent `agents` snapshot; `list` is summaries only.
  const unsubWorkflowGet = handleRpc<{ requestId: string; workflowId: string }>(
    events, "subagents:rpc:workflow_get", ({ workflowId }) => {
      const workflow = workflows.get(workflowId);
      if (!workflow) throw new Error("Workflow not found");
      return { workflow };
    },
  );

  const unsubWorkflowList = handleRpc(events, "subagents:rpc:workflow_list", () => {
    return { workflows: workflows.list() };
  });

  // Stops a whole run, where `stop` refuses its agents one by one: the run is
  // the session's own, and ending it leaves no script waiting on a lost step.
  // `isSettling` rather than the status decides "not running", so a repeat stop
  // after `settled: false` waits again.
  const unsubWorkflowStop = handleRpc<{ requestId: string; workflowId: string; settleTimeoutMs?: unknown }>(
    events, "subagents:rpc:workflow_stop", async ({ workflowId, settleTimeoutMs }) => {
      const timeoutMs = resolveSettleTimeout(settleTimeoutMs);
      if (!workflows.get(workflowId)) throw new Error("Workflow not found");
      if (!workflows.isSettling(workflowId)) throw new Error("Workflow is not running");
      workflows.abort(workflowId);
      return { settled: await workflows.waitForSettled(workflowId, timeoutMs) };
    },
  );

  return {
    unsubPing, unsubSpawn, unsubStop, unsubConsume, unsubSteer, unsubGet, unsubList,
    unsubWorkflowGet, unsubWorkflowList, unsubWorkflowStop,
  };
}
