# Driving subagents from another extension

Another pi extension can spawn a subagent, listen for subagent completion, read the result, steer and stop the run — all over the `pi.events` bus, without importing this package directly. Ten request/reply channels (`subagents:rpc:ping`, `subagents:rpc:spawn`, `subagents:rpc:stop`, `subagents:rpc:consume`, `subagents:rpc:steer`, `subagents:rpc:get`, `subagents:rpc:list`, `subagents:rpc:workflow_get`, `subagents:rpc:workflow_list`, `subagents:rpc:workflow_stop`), the lifecycle events in README's [event table](../README.md#events), two workflow-run events (`subagents:workflow_started`, `subagents:workflow_settled`), one per-message usage event (`subagents:usage`), three child-session events (`subagents:child:session-created`, `:bound`, `:disposed`), one terminal `subagents:disposed`, and one in-process registry at `Symbol.for("pi-subagents:manager")`.

The thing worth understanding up front is that **the bus is in-process.** Every "RPC" call here is a synchronous `pi.events.emit` into the same event loop, and every reply comes back the same way. That single fact explains most of what follows: why `signal` and the `on*` callbacks work on a spawn payload at all, why a `consume` fired inside a `subagents:completed` handler lands *before* the notification decision has been made, and why none of this survives a real process boundary.

For the channel list, the reply envelope, the per-channel snippets and the event table, see [`README.md`](../README.md#cross-extension-rpc). This document is the reference README does not have room for: the complete spawn-option surface, every error string, the notification race, the registry, and what protocol version `2` does and does not promise.

## The surface at a glance

Everything goes through `pi.events`. The lifecycle events push one agent shape, `SubagentInfo` (`toSubagentInfo` in `src/subagent-info.ts`). `get` and `list` return the same shape on request. `spawn`, `steer`, `consume` and `stop` act on an agent. A `SubagentWorkflow` run gets two lifecycle events of its own, carrying `WorkflowInfo` (`toWorkflowInfo` in `src/workflow-info.ts`); its live per-agent detail is pulled through `workflow_get`/`workflow_list`, never pushed, and `workflow_stop` ends the run. Every request gets its answer on its own `:reply:<requestId>` channel.

```mermaid
flowchart LR
  subgraph you["Your extension"]
    L["listener"]
    C["caller"]
  end
  subgraph ext["pi-subagents"]
    R["cross-extension-rpc.ts<br/>handlers"]
    M["AgentManager<br/>top-level, nested, workflow records"]
    I["toSubagentInfo()"]
  end
  C -- "subagents:rpc:ping / spawn / steer / consume / stop / get / list /<br/>workflow_get / workflow_list / workflow_stop" --> R
  R -- "subagents:rpc:CHANNEL:reply:REQUESTID<br/>{ success, data? } or { success: false, error }<br/>ping: { version: 2, features }" --> C
  R --> M
  M --> I
  I -- "subagents:created / started / completed /<br/>failed / steered / compacted" --> L
  M -- "subagents:usage (per message)" --> L
  M -- "subagents:workflow_started / workflow_settled" --> L
  I -- "subagents:child:session-created / bound / disposed" --> L
```

## Spawn options

`subagents:rpc:spawn` forwards `options` to `AgentManager.spawn` — but not verbatim. The manager's `spawn` behind the RPC is `spawnTopLevel` in `src/index.ts`, which deletes internal-only fields first, and then `spawnResolved` overwrites the activity-tracker callbacks with its own. The full interface is `SpawnOptions` in `src/agent-manager.ts`; what a bus caller actually gets is three different things.

**Honoured** — set these and they take effect:

| Field | Type | Notes |
|---|---|---|
| `description` | string | What the agent is doing. Shown in the widget, FleetView and the completion notification |
| `name` | string | A memorable second handle (`@auth-audit`). Slugged, never validated — anything unusable degrades rather than failing the spawn |
| `model` | `Model` **or** `"provider/modelId"` | Strings are resolved at the RPC boundary against `ctx.modelRegistry`. `null` means inherit, not override. Resolution is fuzzy — see [Model Scope](../README.md#model-scope) |
| `maxTurns` | number | Turn ceiling for the run |
| `isolated` | boolean | Strips extensions, skills and nested tools. Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. **Not** a git worktree — see the trap table below |
| `inheritContext` | boolean | Fork the parent conversation into the child. Only this option decides — an agent file's `inherit_context:` does not apply to RPC spawns |
| `thinkingLevel` | ThinkingLevel | Clamped to what the resolved model supports |
| `isBackground` | boolean | Occupies a `maxConcurrent` slot and queues behind them. Every RPC spawn runs detached regardless; this is what decides whether it is *pooled* |
| `bypassQueue` | boolean | Starts immediately even when the concurrency limit would queue it. The slot is still counted once running |
| `structuredOutput` | CompiledSchema | Makes the child report through a `StructuredOutput` tool |
| `isolation` | `"worktree"` | Temp git worktree, committed to a `pi-agent-*` branch on completion. The agent file's `isolation:` wins: `worktree` applies even when this is omitted, and `off` refuses it |
| `cwd` | absolute path | The agent's tools operate here; `.pi` config still loads from the parent session's project, and the child reports this directory as untrusted (`ctx.isProjectTrusted()` is `false`) |
| `invocation` | AgentInvocation | Resolved snapshot used for UI display |
| `signal` | AbortSignal | Aborting it stops the subagent |
| `onSpawned` / `onQueued` / `onCompaction` / `onBeforeWorktreeCleanup` | functions | Fire as documented on `SpawnOptions` |

**Silently stripped** — set these and nothing happens, with no error and no note. Each deletion is a deliberate guard, and the reasons are worth knowing because they say what the surface refuses to let a caller forge:

| Field | Why it is taken away |
|---|---|
| `parentAgentId` | Ownership. A forged parent hides your agent under someone else's nested tools |
| `workflowId` | A forged value would hide an RPC-spawned agent inside someone else's workflow — and take it out of the concurrency pool with it |
| `depth`, `maxSubagentDepth` | The nesting cap is inherited, not declared |
| `configCwd` | Config-discovery root; only nested launches may set it |
| `rootSessionId` | Names a transcript directory, so a forged value is a path-traversal primitive |
| `resumeSessionFile` | Worse: it names a file to **open and replay** as a conversation. Dispatcher only, and only from a path this extension itself recorded |
| `reclaim` | Bypasses handle allocation, so a forged value would duplicate a live agent's name and make `@handle` ambiguous |
| `blocking` | Every spawn through here is detached. A forged `blocking` would charge it to the foreground pool and defer it behind a queue whose gate nobody is holding |

**Silently overwritten** — `onToolActivity`, `onTextDelta`, `onTurnEnd`, `onSessionCreated` and `onAssistantUsage` are replaced by the activity tracker's own (`spawnResolved`, `src/index.ts`). Every programmatic spawn passes through one funnel so none can supply half-wired callbacks; a half-wired tracker renders worse than none, which is the bug behind a row that reads `thinking…` for an agent's whole life ([#181](https://github.com/tintinweb/pi-subagents/pull/181)).

Four things that are not obvious from the tables:

- **Nothing is required at runtime.** `description` is non-optional in TypeScript and never validated. A spawn with no `options` at all is legal and is what "returns agent id on success" in `test/cross-extension-rpc.test.ts` pins.
- **`bypassQueue` is not stripped.** Its own doc comment scopes it to the scheduler and the `/agents` generator, but a bus caller can set it and skip the `maxConcurrent` check.
- **`structuredOutput` is documented "set only by the workflow host"** (its field comment on `SpawnOptions`) and is also not stripped.
- **`signal` and the `on*` callbacks are function values.** They work only because the bus is in-process. A caller that genuinely serializes its payload cannot use them, and they arrive as `undefined` rather than failing.

### Names that look right and are not

One of these already shipped as a bug in this project's own README example, so it is worth reading the table even if you are sure.

| You might write | What it does | What you meant |
|---|---|---|
| `run_in_background` | Forwarded verbatim and ignored — it is the [`Agent`](../README.md#agent) *tool's* parameter name | `isBackground` |
| `isolated: true` | Disables extensions, skills and nested tools | `isolation: "worktree"` for a git worktree |
| `isolation: "worktree"` | Creates a git worktree | `isolated: true` to strip capabilities |
| `configCwd` | Stripped | `cwd` |
| `max_turns` / `thinking` / `inherit_context` | Ignored — tool and frontmatter spellings | `maxTurns` / `thinkingLevel` / `inheritContext` |
| `memory` | Nothing. **There is no such option** | Memory scope comes only from the agent definition's frontmatter |

**None of these produce an error.** Option keys are not validated on this path at all — unknown ones are accepted and dropped. (Contrast `agent()` inside a [workflow](workflows.md), which rejects unknown keys by name.)

## Errors

Every failure reaches the caller as `{ success: false, error }`, where `error` is `err?.message ?? String(err)` (`handleRpc` in `src/cross-extension-rpc.ts`) — so these strings are what you will actually see.

| Error | Source |
|---|---|
| `No active session` | spawn handler, `src/cross-extension-rpc.ts` — called before the first bound `session_start`, or in a session that excludes pi-subagents |
| `Model override "<label>" provided but ctx.modelRegistry is unavailable` | spawn handler, `src/cross-extension-rpc.ts` |
| `Model not found: "<input>".` + available models | `resolveModel`, `src/model-resolver.ts` |
| `Model not in scope: "<input>".` + allowed models | `checkModelScope`, `src/model-scope.ts` — only with `scopeModels` on, and checked against the *resolved* model |
| `Unknown or disabled agent type: "<raw>". Available: <list>.` | `resolveSpawnTypeIn`, `src/agent-types.ts` — only under `fallbackSubagent: none` |
| `No agent type given. Available: <list>.` | `resolveSpawnTypeIn` — same condition |
| `<reason> The configured fallbackSubagent "<x>" is itself unknown or disabled. Available: <list>.` | `resolveSpawnTypeIn` |
| `SpawnOptions.cwd must be an absolute path: "<value>"` | `assertValidSpawnCwd`, `src/agent-manager.ts` |
| `SpawnOptions.cwd does not exist: "<cwd>"` | `assertValidSpawnCwd` |
| `SpawnOptions.cwd is not a directory: "<cwd>"` | `assertValidSpawnCwd` |
| ``Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. Initialize git and commit at least once, or omit `isolation`.`` | `AgentManager.startAgent`, surfaced through `awaitStartup`. Every git failure ends here: `createWorktree` (`src/worktree.ts`) catches git's own error and returns nothing |
| `Agent not found` | stop handler, `src/cross-extension-rpc.ts` |
| `Agent is owned by another agent or workflow` | stop handler |
| `settleTimeoutMs must be a number of milliseconds` | stop and workflow_stop handlers — `settleTimeoutMs` is set but is not a finite number. Checked before the abort, so nothing is stopped |
| `Agent is not running` | stop handler. The agent exists, has finished, and nothing below it is still running |
| `Agent not found or still running` | consume handler |
| `Steer message must be a non-empty string` | steer handler — `message` missing, not a string, or whitespace |
| `Agent not found` / `Agent is owned by another agent or workflow` / `Agent is not running` | steer handler — same lookup, ownership guard and settled check as stop |
| `Workflow not found` | workflow_get and workflow_stop handlers — no run with this id, live or saved |
| `Workflow is not running` | workflow_stop handler. The run has finished and nothing of it is still running, or it is known only from its saved record |

Three things the table cannot show:

- **The failure that is not an error.** With `worktreeIsolation` off project-wide, `isolation: "worktree"` is dropped by the `isWorktreeIsolationEnabled()` check in `AgentManager.startAgent` with no error, no note on the record, and a success envelope on the wire. Your agent runs in the main tree. If you asked for isolation because two agents were going to write the same files, they now collide and nothing told you.
- **`data` is omitted** when a handler returns nothing, so a successful consume or steer reply is a bare `{ success: true }` and `reply.data.anything` throws. A successful stop replies `{ success: true, data: { settled } }`; see [Stopping](#stopping).
- **`requestId` is not validated.** It is interpolated straight into the reply channel, so a caller that omits it gets its reply on the literal channel `subagents:rpc:spawn:reply:undefined` — where every other caller that omitted it is also listening. Send one, and send a unique one.

## Stopping

`subagents:rpc:stop` aborts the agent, then waits to reply until the agent and every agent below it have finished (`waitForSettled` in `src/agent-manager.ts`, #443). `abort()` sets the status to `stopped` immediately, but a tool call that ignores the abort, such as a file write or a shell command, keeps running until it returns. Without the wait, that write could land on top of replacement work the caller started after the reply.

- **Time limit.** `settleTimeoutMs` on the request caps the wait. It is optional, clamped to `0`..`60000`, and defaults to `STOP_SETTLE_TIMEOUT_MS` (5 s, `src/cross-extension-rpc.ts`). The default stays under the 10 s pi-tasks allows for the stop reply. `0` replies immediately with the current state.
- **`settled: false`** means the time ran out and something may still be running. Agents started while the tree shuts down are waited for too.
- **Sending stop again.** After `settled: false`, `get` shows the agent with `settling: true` (see [Reading agent state](#reading-agent-state)). A second stop finds nothing to abort but something still running, so it goes straight to the wait and replies `{ settled }`. `Agent is not running` means everything has finished.
- **How it tracks runs.** `AgentManager` keeps a set of runs that have not finished (`trackRun`). `isSettling` and `waitForSettled` both read it.
- **Events are unchanged.** `subagents:failed` for the stopped agent still fires when its own run ends, so it can arrive before the stop reply.
- **`reply.success`** means the same as before. `data.settled` is new; a caller that ignores it just gets the reply later.

```mermaid
sequenceDiagram
  participant C as Caller
  participant M as AgentManager
  participant A as Stopped agent
  participant N as Its nested agent
  C->>M: subagents:rpc:stop { agentId, settleTimeoutMs? }
  M->>A: abort() sets stopped
  M->>M: waitForSettled(agentId, settleTimeoutMs) starts
  Note over N: in a tool call that ignores the abort
  A-->>M: run ends, abortOwnedChildren aborts N
  M-->>C: subagents:failed for A (same timing as before)
  alt N finishes in time
    N-->>M: tool call returns, run ends
    M-->>C: reply { success: true, data: { settled: true } }
  else time runs out first
    M-->>C: reply { success: true, data: { settled: false } }
    Note over C: get shows settling: true
    C->>M: subagents:rpc:stop { agentId } again
    M->>M: nothing left to abort, still running: wait again
    N-->>M: tool call returns, run ends
    M-->>C: reply { success: true, data: { settled: true } }
  end
  Note over C: start replacement work here, not on subagents:failed
```

`subagents:rpc:workflow_stop` stops a whole `SubagentWorkflow` run, with the same `settleTimeoutMs`, the same `{ settled }` reply and the same way of sending it again. It waits for the run itself, for each agent it is spawning, resuming or gating, and for every agent below those. After `settled: true` the run's status and saved record are final, and none of its agents can make another tool call. The run still reports to the parent as any stopped run does, once. One limit: a stop signals only the shell a `gate` command runs in. Something that shell started can outlive it. A gate that ignores SIGTERM is killed 5 s after the stop on pi 1.5.0 and later; on older versions it runs until it exits, even past its time limit.

## Ownership

`isTopLevelAgent(record)` is `parentAgentId === undefined && workflowId === undefined` (`src/agent-manager.ts`). `subagents:rpc:stop` and `subagents:rpc:steer` enforce it through one shared check (`assertOwned` in `src/cross-extension-rpc.ts`): a nested or workflow agent belongs to an agent or workflow that is *waiting on it*, and stopping or redirecting it behind that owner's back makes the owner's step fail. The check matters in practice: the lifecycle events and `subagents:rpc:list` expose every agent's id, nested and workflow ones included, so a caller can name an agent it does not own. Reads (`get`, `list`) have no check.

Two asymmetries to know about, stated as they are:

- **Stop takes an id only**: its `getRecord` is the manager's plain lookup. Consume takes an id *or* an `@handle`: its `consumeResult` (both wired in the `session_start` handler, `src/index.ts`) goes through `resolveAgentRef`.
- **Consume checks `parentAgentId` but not `workflowId`** (`consumeResult`, `src/index.ts`). A workflow-owned agent's result can be marked consumed over the bus even though the same agent cannot be stopped.

The lifecycle events do **not** use this check. `subagents:created`, `:started`, `:completed`, `:failed`, `:steered` and `:compacted` fire for nested and workflow agents too, with `parentAgentId` or `workflowId` set (#442). To see only the session's own agents, ignore events where either is set; up to 0.24 the events carried only those. After the event fires, the `isTopLevelAgent` checks in the `AgentManager` callbacks (`src/index.ts`) still keep nested and workflow agents out of completion messages, the saved `subagents:record` and the widget. A nested or workflow agent sends `subagents:created` when it starts (it is never queued), and again on each resume.

What reaches which kind of agent:

```mermaid
flowchart TB
  subgraph top["Top-level agent: isTopLevelAgent true"]
    T1["lifecycle events"]
    T2["get / list"]
    T3["stop / steer / consume"]
    T4["completion notification, subagents:record entry, widget"]
  end
  subgraph owned["Owned agent: parentAgentId or workflowId set"]
    O1["lifecycle events, with owner fields"]
    O2["get / list, with owner fields"]
    O3["stop / steer: refused by assertOwned"]
    O4["no notification, no subagents:record, no widget row"]
  end
```

**`subagents:disposed` is the last event of a session.** It is emitted at the end of this extension's `session_shutdown`, after every agent is stopped and every child session has shut down, so no `subagents:usage` can follow it. A listener gets only its synchronous prefix on quit: `pi.events.emit` does not await listeners, and pi calls `process.exit` once the shutdown handlers return. Flush with `writeFileSync`, not `fs.promises`. Fields, and the other events, are in README's [event table](../README.md#events).

**Read a finished agent's report from the final event.** `subagents:completed` and `subagents:failed` carry the shared [agent fields](../README.md#agent-fields). A caller that spawned with `options.structuredOutput` reads the validated report from `structuredJson` and the session file path from `sessionFile`, without the registry. Both are left out when there is no value: `structuredJson` when no schema was passed or no valid report was produced, `sessionFile` when the session was not saved to disk. `structuredJson` is JSON text; `JSON.parse` it.

## The notification race

When a background agent finishes, pi-subagents sends the user a completion notification. If you have already shown the model that result yourself, that notification arrives on top of an answer that was already given, and it costs the parent a turn to dismiss. `subagents:rpc:consume` is how you say you have handled it — the bus-side half of what `get_subagent_result` does when it returns a result.

**When you send it decides whether it works.** The timeline:

1. The agent settles, and the manager's completion callback in `src/index.ts` emits `subagents:completed`.
2. Next, in the same synchronous callback, it checks `record.resultConsumed` and decides whether to notify at all.
3. `pi.events` dispatch is synchronous and in-process, so a handler that emits `subagents:rpc:consume` **without awaiting anything** has already set that flag before step 2 evaluates.

```mermaid
sequenceDiagram
  participant M as AgentManager
  participant X as pi-subagents completion callback
  participant Y as Your listener
  participant O as Completion outbox
  participant P as Parent session
  M->>X: agent settles
  X->>Y: emit subagents:completed
  Y->>X: emit subagents:rpc:consume (sync, sets resultConsumed)
  X->>X: resultConsumed? then notify nothing
  Note over X,O: otherwise
  X->>O: queue notification
  Y-->>O: consume after an await cancels it here
  O->>P: sent 200 ms later if idle (starts a turn), or at turn_end if busy
```

| When you consume | What happens |
|---|---|
| Synchronously, inside your `subagents:completed` handler | The notification is never scheduled. This is the clean path |
| After an `await`, before the notification is sent | Still suppressed. The notification waits in the outbox (`src/completion-outbox.ts`), and consuming the result cancels it there. It is sent about 200 ms after the completion when the parent is idle (`NOTIFICATION_HOLD_MS`), and at the end of the parent's current tool batch when it is busy |
| After it was sent | Too late. pi has queued it with `triggerTurn: true`, and it costs the parent a model call |

Fire-and-forget is the intended use: the reply carries nothing to act on, and the channel sits outside the `subagents:rpc:ping` version handshake on purpose (the comment on the consume handler, `src/cross-extension-rpc.ts`), so you can send it unconditionally and an older pi-subagents with no handler simply keeps notifying.

Consumption is not terminal. An `@handle` steer un-consumes the record (the mention handler, `src/index.ts`) because the agent's reply to that message still needs relaying. A background resume (`AgentManager.resume`) does too, because the record is starting a new run, and so does handing a foreground agent to the background (`AgentManager.sendToBackground`), because its result now has to reach the parent as a notification.

One related thing that lives nowhere else: on every top-level settle, pi-subagents writes a session entry — not an event — via `pi.appendEntry("subagents:record", …)` (the manager's completion callback, `src/index.ts`, and the Agent tool's foreground `resume` branch, which settles inline without that callback; the shape is `AgentRecordEntryData` in `src/agent-record-entry.ts`), carrying `id`, `type`, `description`, `status`, `result`, `error`, `startedAt` and `completedAt`, plus `sessionFile`, `outputFile` (its `.output` transcript), `handle` and `alias` when the agent has them, `background: true` when it ran in the background, and `worktreeLost: true` when its work lived in a worktree that has since been removed. `get_subagent_result` answers from it once the live record is gone, by id or by the entry's handle or alias. `Agent({ resume })` reopens the agent's session from it the same way, by id, handle or alias, and the entry also serves cross-extension history reconstruction. A top-level background agent also writes one when it is queued for a slot, with `status: "queued"`, when its session is created, with `status: "running"`, and when it is stopped while still queued; its settle entry supersedes them, so read the latest entry for an id. A `queued` or `running` entry of a background agent with no live agent behind it, or a `stopped` one with `stopReason: "session_end"` (stopped by the session shutting down, not the user), marks an agent the previous session lost. The next session tells the model about it with the first prompt, in a `subagent-notification` message whose `details` carry `lostWork: true` and name its id. Once that message is in the session, after the entry, it is not repeated. Session start also rebuilds the `@handle` names from these entries, so a reload or a restart does not change what a name reaches. It is append-only history, not something to react to.

A `SubagentWorkflow` run writes its own entry the same way, `pi.appendEntry("subagents:workflow-run", …)` (`WorkflowRunEntryData` in `src/workflow/entry.ts`): once when it starts, with `status: "running"`, and again when it settles. It carries `runId`, `name`, `status`, `startTime`, `endTime`, `scriptPath` and `journalPath`, plus the same `stopReason: "session_end"` as above, with `status: "killed"` where an agent's would be `stopped`. A lost run is reported the same way. `resumeFromRunId` finds a run from it once the run is no longer in memory. It is separate from `subagents:workflow`, the result card a flag-launched run renders through.

## Steering a running agent

`subagents:rpc:steer` `{ requestId, agentId, message }` delivers `message` into a running or queued agent's conversation, the bus-side half of the `steer_subagent` tool. It exists for the caller that spawned an agent over the bus and then learns something that agent needs mid-run — a second CI failure on the head it is already fixing, a review that landed while it works — and would otherwise have to choose between spawning a duplicate agent for the same work and dropping the fact.

It takes an id only, enforces the same top-level ownership guard as stop, and answers `Agent is not running` for a record that has settled. A message queued before the agent's session exists is flushed when the session is created, exactly as the tool's steer is. A successful steer emits `subagents:steered` with the agent fields plus `message`, as every steer path does. An older build has no handler and the request times out on your side: check `features.includes("steer")` on the `ping` reply first, or give it a timeout and treat expiry as "not available here".

## Reading agent state

`subagents:rpc:get` `{ requestId, agentId }` replies `{ agent }`. `subagents:rpc:list` `{ requestId }` replies `{ agents }`. Both return the [agent fields](../README.md#agent-fields) the lifecycle events carry, built by the same `toSubagentInfo` (`src/subagent-info.ts`). Use them when your extension loaded after the events it needed had already fired. Detect them with `features.includes("get")` / `"list"` on the `ping` reply.

`get` also answers for an agent no longer in memory: evicted after it finished, or from before a `/reload` or a restart. It reads the agent's latest `subagents:record` entry on the session's branch and replies with `saved: true`. An agent the previous session lost reads as `stopped` with `stopReason: "session_end"`, as it does for the model. `list` stays in-memory only. Detect the fallback with `features.includes("saved-records")`.

`list` returns every agent the manager holds, in any status, nested and workflow agents included. Filter on `status`, `parentAgentId` and `workflowId` yourself.

A record stays readable until the manager removes it: 10 minutes after the agent finishes (`cleanup` in `src/agent-manager.ts`; a nested agent's waits for its parent's record to go), or sooner, at a session start or switch, if its result was consumed (`clearCompleted(true)` keeps records whose result was not read). After that, `get` returns `Agent not found`, and only a top-level agent's saved `subagents:record` session entry remains.

Both add two fields the events do not have. Both are computed when you ask, not stored on the record.

**`settling: true`**: the agent's status is final, but something below it is still running. For example, a stopped agent whose tool call ignored the abort, or a nested agent still shutting down after its parent finished (`isSettling` in `src/agent-manager.ts`). A `{ settled: false }` stop reply leaves the agent in this state. It clears once the last run ends. A running or queued agent never has it, since its `status` already says so.

```mermaid
stateDiagram-v2
  [*] --> Running
  Running --> Settling: finishes or is stopped, something below still runs
  Running --> Idle: finishes, nothing below still runs
  Settling --> Idle: the last run below ends
  Idle --> [*]
  note right of Settling
    settling is true only here.
    Sending stop again waits again.
  end note
```

**`notificationPending: true`**: a finished top-level agent's completion message has not reached the parent yet (`isNotificationPending` in the `session_start` RPC wiring, `src/index.ts`). The message waits in one of three places:

- the completion outbox: 200 ms if the parent is idle, until `turn_end` if it is busy, and through an Esc
- a `group` waiting for the agent's siblings, up to 30 s
- a `group` spawn whose turn has not ended yet

When the message is sent, it starts a parent turn. So while it waits, `hasRunning()` is false and every `status` reads `completed`, yet a turn is still coming. That is the race in [#103](https://github.com/tintinweb/pi-subagents/issues/103). The field is never set once the result has been read (a read result gets no message), or on nested and workflow agents.

```mermaid
stateDiagram-v2
  [*] --> Running
  Running --> Waiting: finishes with isBackground true, result not yet read
  Running --> Done: finishes without isBackground (foreground, or an RPC spawn that left it unset), or is nested
  Waiting --> Delivered: completion message sent to the parent
  Waiting --> Read: consume, or get_subagent_result
  Delivered --> [*]
  Read --> [*]
  Done --> [*]
  note right of Waiting
    notificationPending is true only here.
    outbox.has, groupJoin.isHolding, or turnGroupSpawns.
  end note
```

The two fields are independent: a stopped background agent can have both set at once. An agent is idle when its `status` is final and neither field is set. The check to run before injecting your own prompt, with `agents` from a `list` reply:

```typescript
const active = agents.some((a) =>
  a.parentAgentId === undefined && a.workflowId === undefined &&
  (a.status === "running" || a.status === "queued" || a.settling || a.notificationPending));
```

## Child sessions

`subagents:child:session-created`, `subagents:child:bound` and `subagents:child:disposed` announce each agent's pi session to an extension that must recognize a subagent session from inside it. The case they exist for is a permission extension that forwards a child's `ask` prompts to the main session's UI instead of refusing them ([#332](https://github.com/tintinweb/pi-subagents/issues/332)). The channel names and the `sessionId` and `parentSessionId` fields follow the subagent adapter convention that permission extensions already listen for, so they will not be renamed. The rest of the payload is the [agent fields](../README.md#agent-fields): `id` ties the session to the agent's other events.

- **`session-created` fires before the child's extensions load**, synchronously, on the call stack that then loads them. Every extension in the child, including your own extension's instance there, runs its `session_start` after your listener has returned. Register the child in your listener's synchronous prefix: pi's bus does not await listeners, so anything after an `await` may run after the child is already active.
- **`bound`** fires once the child's extensions have loaded and their `session_start` handlers have run. It is not emitted when loading failed. Use it to check that your extension's instance in the child started; at `session-created` it has not loaded yet, and by `disposed` it has shut down.
- **`disposed` fires once per `session-created`.** That is when the session is torn down, after the child's own `session_shutdown`: when the agent's record is removed (about ten minutes after it finishes, or at a session start or switch, see [Reading agent state](#reading-agent-state)), or at quit, before `subagents:disposed`. When the run fails while starting up, before the session reaches the agent's record (a failed extension load, for one), it fires as the run fails. It does not fire when a run finishes: a finished agent keeps its session, so a steer, an `@handle` message or `Agent({ resume })` continues it under the same `sessionId` with no new `subagents:child:*` events.
- **An agent reopened after its record was removed** gets a new `session-created`, with the same `sessionId`, since pi reopens the saved session file. If the old session is still shutting down, its `disposed` is sent first, so the pair never arrives in the wrong order.
- **`parentSessionId`** is the session that spawned the agent: the main session for a top-level, RPC, scheduled or workflow agent, and the parent agent's own session for a nested one. A permission extension that relays through the middle session handles the nested case. It is omitted when the spawning context reports no session id.
- **Nothing is announced** for a session without an id, which happens only on a pi build that lacks `AgentSession.sessionId`, nothing for an agent that never got a session (one stopped while queued, or one whose worktree could not be created), and nothing for a session created after this session shut down.

These differ from `subagents:created`, which is about the agent record and is not sent for every spawn (see [Availability](#availability)). Every agent that gets a session sends `subagents:child:session-created`, RPC spawns included. A child whose extensions do not include a permission extension, such as an agent with `isolated: true` or `extensions: false`, still announces itself; a permission extension may then report it as unguarded, which is accurate: its tools run without that extension's checks.

## Observing workflow runs

A `SubagentWorkflow` run is not an agent, so it has its own two events and two channels, carrying `WorkflowInfo` (`toWorkflowInfo`, `src/workflow-info.ts`), not `SubagentInfo`.

`subagents:workflow_started` fires once, before the first agent; `subagents:workflow_settled` fires once, when the run completes, fails or is stopped (`status` is `completed`, `failed` or `killed`, with `error`/`failures` on failure). Both carry the run summary — `id` (`wf_…`), `name`, `status`, `startedAt`/`completedAt`, `durationMs`, `agentCount`, `doneCount`, `failedCount`, `totalTokens`, `totalToolCalls`, `phaseLabel`, and `description`/`toolCallId` when present. The run's child agents are separate: they ride the ordinary agent-lifecycle events with `workflowId` set.

`subagents:workflow_settled` also carries `result`: the script's return value as returned (object, array or primitive), with no truncation and no `JSON.parse` needed. It is left out when the run failed, was stopped, or returned nothing. It is a copy, so mutating it never affects the run or its notification; listeners of one event share the same payload. `workflow_get` returns it too, for a listener that bound late; `workflow_started` and the `workflow_list` summaries never carry it.

`subagents:workflow_started` carries `args` the same way, at the other end of the run: what the call passed as the script's global `args`, so two runs of one saved workflow can be told apart. It is left out when the call passed none (always, for `--subagents-workflow-file`). It is a copy, `workflow_get` returns it too, and `workflow_settled` and `workflow_list` never carry it.

```typescript
pi.events.on("subagents:workflow_settled", (run) => {
  if (run.status === "completed" && run.result !== undefined) render(run.result);
});
```

There is deliberately **no** `workflow_progress` push. A run's `onProgress` fires on every finished tool call and every assistant message for every running agent — far too hot for the bus. Pull the live detail instead, at whatever cadence you render:

```typescript
pi.events.emit("subagents:rpc:workflow_get", { requestId, workflowId: "wf_..." });
// reply data: { workflow: WorkflowDetail }  — the summary, plus:
//   version: number            bumped once per applied progress batch; dedupe on it
//   agents: WorkflowAgentInfo[] per-agent snapshot, collapsed to latest-by-index:
//     index, label, state, phaseIndex?, phaseTitle?, agentType?, model?, thinking?,
//     tokens?, toolCalls?, durationMs?, error?, skipped?, resultPreview?, recordId?
//   logs: string[]             the script's log() lines in order, as the TUI shows them; [] when none
//   args?: unknown             the call's args, when it passed any
//   result?: unknown           the script's return value, once the run completed with one

pi.events.emit("subagents:rpc:workflow_list", { requestId });
// reply data: { workflows: WorkflowInfo[] }  — summaries only, no agents[] or result
```

`workflow_get` on an unknown id replies `{ success: false, error: "Workflow not found" }`. Both are reads with no ownership check — a run is top-level. `WorkflowAgentInfo` is a fixed public subset of the internal entry: the churn-prone fields the dialog uses (`lastProgressAt`, `promptPreview`, `attempt`, …) and the runtime's internal `wf-agent-N` handle are not exposed, and `model` is the effective model once the child's session reports one. Its `recordId` is the join back to that child's own agent-lifecycle events (their `id`), so an observer can pair the per-agent snapshot with the live `subagents:usage` / `completed` stream. Detect the surface with `features.includes("workflow-events")` / `"workflow-get"` / `"workflow-list"` / `"workflow-result"` / `"workflow-args"` / `"workflow-logs"` on the `ping` reply. A new log line bumps `version`, so a poller can skip a reply whose `version` it has already rendered. A settled run stays in `list` and `get` for the rest of the session — runs are evicted only at session shutdown, unlike agent records, which are swept about ten minutes after they finish. After a `/reload` or a restart, `workflow_get` still answers for a `SubagentWorkflow` run of this session from its `subagents:workflow-run` record, with `saved: true`; a run the previous session lost reads as `killed` with `stopReason: "session_end"`. `workflow_list` lists only the runs in memory.

## The manager registry

`globalThis[Symbol.for("pi-subagents:manager")]` (`MANAGER_KEY` and `registryEntry`, `src/index.ts`) is a second integration surface — the standard Node cross-package singleton pattern, no bus involved:

| Member | Signature | Notes |
|---|---|---|
| `waitForAll()` | `() => Promise<void>` | Resolves when nothing is running. **All** agents, including ones you did not spawn — a shutdown barrier, not a join |
| `hasRunning()` | `() => boolean` | |
| `spawn(pi, ctx, type, prompt, options)` | `=> string` | **Is** `spawnTopLevel`, so the strip list above applies identically |
| `getRecord(id)` | `=> AgentRecord \| undefined` | Filtered through `isTopLevelAgent`: someone else's child comes back `undefined`. The record is live and mutable (abort controller, session), so handing out an owned one would bypass the ownership guard `subagents:rpc:stop` enforces. `subagents:rpc:get` returns owned agents because it returns a copy |

The slot is claimed by the first activation only; subagent sessions re-activate this extension in the same process, and unconditionally overwriting would point the registry at a short-lived child manager whose shutdown would then delete the root session's entry ([#128](https://github.com/tintinweb/pi-subagents/pull/128)). Child activations leave it alone, and shutdown releases it only if this activation claimed it (`ownsManagerRegistry`, checked in the `session_shutdown` handler).

Prefer the bus. The registry has no reply envelope, no version, and no availability event — `globalThis[Symbol.for("pi-subagents:manager")] === undefined` is the only probe you get, and it is also `undefined` in a session that filtered pi-subagents out. `subagents:rpc:list` answers *what is still running*, including a finished agent whose notification is still on its way (`notificationPending`) or whose tree is still unwinding (`settling`), and `subagents:rpc:get` hands a record back after its terminal event has passed, both with the public agent fields rather than the live `AgentRecord`. Reach for the registry only for a headless host that wants to block on `waitForAll()` before exiting.

## Protocol versions

`subagents:rpc:ping` replies `{ version: PROTOCOL_VERSION, features: FEATURES }`, with the version currently `2` (`src/cross-extension-rpc.ts`). The constant was introduced already equal to `2` in 0.5.0; "v1" is a retroactive name for the pre-envelope contract, where spawn replied with a bare `{ id }` or `{ error }`, stop replied `{ success: boolean }` with no message, and each handler caught its own errors.

Everything added since kept version `2`, because each addition left existing calls working: stop's ownership check, string-`model` resolution ([#59](https://github.com/tintinweb/pi-subagents/pull/59)/[#60](https://github.com/tintinweb/pi-subagents/issues/60)), `scopeModels` enforcement ([#240](https://github.com/tintinweb/pi-subagents/issues/240)), and the channels and fields below. `features` tells you which of these a build has:

| Feature | Means |
|---|---|
| `consume` | `subagents:rpc:consume` exists |
| `steer` | `subagents:rpc:steer` exists |
| `get`, `list` | `subagents:rpc:get` and `subagents:rpc:list` exist |
| `owned-lifecycle` | The lifecycle events fire for nested and workflow agents too |
| `stop-settles` | The stop reply waits for the work to stop, returns `{ settled }`, and accepts `settleTimeoutMs` |
| `settling` | `get` / `list` set `settling`, and sending stop again while something still runs waits again |
| `notification-pending` | `get` / `list` set `notificationPending` |
| `workflow-events` | `subagents:workflow_started` / `subagents:workflow_settled` fire for `SubagentWorkflow` runs |
| `workflow-get`, `workflow-list` | `subagents:rpc:workflow_get` and `subagents:rpc:workflow_list` exist |
| `workflow-result` | `subagents:workflow_settled` and `workflow_get` carry the script's return value as `result` |
| `workflow-args` | `subagents:workflow_started` and `workflow_get` carry the call's `args` |
| `workflow-logs` | `workflow_get` returns the script's `log()` lines as `logs` |
| `saved-records` | `get` and `workflow_get` answer from the session's saved records once an agent or run is no longer in memory (`saved: true`), and both carry `stopReason` |
| `child-sessions` | `subagents:child:session-created`, `:bound` and `:disposed` fire for every agent's session (see [Child sessions](#child-sessions)) |
| `workflow-stop` | `subagents:rpc:workflow_stop` exists (see [Stopping](#stopping)) |

Check with `features.includes(...)`. Entries are only ever added, so a feature present today stays present. A reply without `features` comes from an older build. Model scope and stop's ownership check are older than `features` and have no entry.

You can send `consume` without checking: an older build has no handler and just keeps sending the completion message. For everything else, check the feature, and trust any error reply over your own guess.

## Availability

`subagents:ready` is the discovery signal, and both the RPC handlers and the event itself are wired on the first bound `session_start` (its handler in `src/index.ts`) — deliberately not at factory time. pi runs every extension factory *before* applying an agent's `extensions:` filter and only delivers lifecycle events to the survivors, so a factory-time broadcast made a filtered-out session advertise a spawn service it could never provide: `ping` succeeded and every `spawn` answered `No active session` ([#142](https://github.com/tintinweb/pi-subagents/issues/142)).

The consequence is worth stating plainly: **a session that excludes pi-subagents is indistinguishable from pi-subagents not being installed.** It emits no `subagents:ready` and answers nothing. Give discovery a timeout and treat expiry as "not available here" rather than waiting indefinitely. The payload is `{}` — read nothing off it. Handlers are torn down and `rpcHandle` reset in the `session_shutdown` handler, so a later `session_start` re-registers and re-emits.

One more trap on the way in: an RPC-spawned agent emits **no top-level `subagents:created`**. The only three emit sites, all in `src/index.ts`, are the `Agent` tool's `run_in_background` branch, a detached resume (`startBackgroundResume`), and a foreground `Agent` call handed to the background with ctrl+b or the viewer's `b` (`sendForegroundToBackground`). All three fire after the agent's `subagents:started`, unless the spawn queued: each emits `created` only after startup, which is where the manager's start callback emits `started`. Owned agents are announced separately, `created` then `started`, when they start. Your first event for your own agent is `subagents:started` (the manager's start callback), so key your bookkeeping off the id that `spawn` handed you, not off `subagents:created`.

## What the tests pin

This document has no test of its own, so it is worth knowing which claims are actually held in place:

| Test | Level | Pins |
|---|---|---|
| `test/cross-extension-rpc.test.ts` | Mocked `SpawnCapable` / `WorkflowReader` | Envelope shape, per-channel error strings (including steer's and `workflow_get`'s), the `features` list, `workflow_get`/`workflow_list` replies, `workflow_stop`'s replies, errors and time limit, model resolution and scope enforcement |
| `test/workflow-stop.test.ts` | Mocked `runAgent` / `resumeAgent`, real manager, workflow runtime and extension factory | What `workflow_stop` waits for (agents, a resume, a gate, a nested background agent), stopping again, `Workflow is not running`, and one notification to the parent |
| `test/workflow-info.test.ts` | Pure builder | The `WorkflowInfo` / `WorkflowDetail` field sets, omit-not-`undefined`, the `WorkflowAgentInfo` whitelist |
| `test/rpc-lifecycle-gating.test.ts` | Real extension factory | Nothing wired at factory time, everything once at `session_start`, and live widget activity for RPC spawns ([#142](https://github.com/tintinweb/pi-subagents/issues/142)/[#181](https://github.com/tintinweb/pi-subagents/pull/181)) |
| `test/rpc-result-consumption.test.ts` | Real delivery path | The notification firing, and not firing, around `consume` |
| `test/child-session-events.test.ts` | Mocked `runAgent`, real manager and extension factory | The `subagents:child:*` order around binding, the payload, `disposed` on removal, quit and a failed bind, and that it precedes `subagents:disposed` |

Not pinned anywhere, so treat them as descriptions rather than contracts: the `SpawnOptions.cwd` error strings, `subagents:ready`'s `{}` payload, consume's handle resolution, and its missing `workflowId` check.

## Reference implementation

[**`tintinweb/pi-tasks`**](https://github.com/tintinweb/pi-tasks) is the working integration and the one this surface was shaped by. Its `TaskExecute` drives `subagents:rpc:spawn` — including the serialized `"provider/modelId"` string form that the boundary now resolves — and its `TaskOutput` drives `subagents:rpc:consume`, which exists because pi-tasks joins an agent on `subagents:completed` and reports the result itself ([pi-tasks#62](https://github.com/tintinweb/pi-tasks/issues/62)).

Read it for the shape of the whole loop: waiting on `subagents:ready`, keeping an id-keyed map of outstanding spawns, resolving each from the `subagents:completed` / `subagents:failed` handler, and consuming the result in the same synchronous handler that reports it.

If what you want is many coordinated agents rather than one, hand a script to [`SubagentWorkflow`](workflows.md) instead of fanning out over `subagents:rpc:spawn` — and note that a workflow's agents are not yours: you can watch them on the lifecycle events (they carry `workflowId`), but `subagents:rpc:stop` refuses them. You can stop the whole run with `subagents:rpc:workflow_stop`. The run itself announces `subagents:workflow_started` and `subagents:workflow_settled`, enough to know it is going; pull its live detail with `subagents:rpc:workflow_get` (see [Observing workflow runs](#observing-workflow-runs)).
