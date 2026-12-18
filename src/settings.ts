// Persistence for pi-subagents operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — machine-wide defaults
// - Project: <cwd>/.pi/subagents.json — per-project overrides; wins over global on load
// /agents → Settings writes the scope the page is switched to (Tab). It opens
// on the project file when the project already has one, and on the global
// file otherwise — a settings change must not leave a `.pi` directory in every
// repo the user happens to be in unless they chose Project (#391). Only the
// keys that changed are merged into the file: the global file is shared by
// every pi session, and writing a whole snapshot would revert other sessions'
// changes and freeze built-in defaults into it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NO_FALLBACK } from "./agent-types.js";
import type { AgentMentionMode, CacheRetentionSetting, JoinMode, SessionLayout, ViewerMarkdownMode, WidgetMode } from "./types.js";

export interface SubagentsSettings {
  maxConcurrent?: number;
  /**
   * Max concurrent FOREGROUND (blocking) agents — `0` = unlimited, the default,
   * which preserves the behaviour that has always applied: nothing bounded
   * foreground work, and pi dispatches a message's tool calls through
   * `Promise.all`, so an unqualified fan-out of blocking `Agent` calls runs all
   * at once. Set it to bound that (#253 — on local models, parallel agents
   * thrash the prompt cache).
   *
   * Deliberately independent of `maxConcurrent` rather than folded into it: a
   * foreground agent blocks the parent anyway, so charging it to the background
   * pool would let a saturated pool starve the main session of work it could
   * have done itself.
   *
   * Bounds only spawns a caller is blocking on inline. Nested children are
   * exempt — their parent is blocked awaiting them, so queueing a child behind
   * its own parent would deadlock — and so are detached spawns from
   * cross-extension RPC or `@handle` mentions, which block nobody and are
   * documented to start immediately. Foreground `resume` is also outside the
   * pool: it reuses an existing session and never reaches the spawn path, so
   * several blocking resumes in one message can still exceed the limit.
   */
  maxConcurrentForeground?: number;
  /**
   * Cap on running nested children (outside workflows) — `0` = unlimited,
   * default 10. A nested spawn over it is refused, not queued, and the parent
   * is told to do the work itself (#352). Top-level and workflow agents neither
   * count nor are refused.
   */
  maxConcurrentNested?: number;
  /**
   * 0 = unlimited — the extension's single source of truth for that convention:
   * `normalizeMaxTurns()` in agent-runner.ts treats 0 → `undefined`, and the
   * `/agents` → Settings input prompt explicitly says "0 = unlimited".
   */
  defaultMaxTurns?: number;
  graceTurns?: number;
  /**
   * How long a headless parent (`pi -p`, JSON mode) waits, in minutes, for
   * background agents and workflows after its turn ends before stopping them —
   * `0` = no limit, the default. Claude Code's equivalent ceiling is 10 minutes
   * (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`), so `10` matches it.
   */
  headlessWaitMinutes?: number;
  defaultJoinMode?: JoinMode;
  /**
   * Whether a top-level `Agent` spawn that doesn't say runs detached.
   * Defaults to `true`, following Claude Code, where the agent backgrounds
   * unless the caller passes `run_in_background: false`. Set `false` to restore
   * the previous behaviour, where an unqualified spawn blocked the turn and
   * returned its result inline.
   *
   * Top-level only. Nested spawns (a subagent spawning its own) always default
   * to foreground regardless of this setting — see `nested-tools.ts`. A
   * detached nested child reports only to its parent, whose run the runner
   * holds open until it does (`drainChildren` in `agent-runner.ts`).
   *
   * An explicit `run_in_background` on the call, or in the agent file's
   * frontmatter, overrides this in both directions; the setting only decides
   * what "unspecified" means.
   */
  backgroundByDefault?: boolean;
  /**
   * Master switch for the schedule subagent feature. Defaults to `true`.
   * When `false`: the `Agent` tool's `schedule` param + its guideline are
   * stripped from the tool spec at registration (zero LLM-context cost), the
   * scheduler doesn't bind to the session, and the `/agents → Scheduled jobs`
   * menu entry is hidden. Schema-level removal applies at extension load
   * (next pi session); runtime menu/runtime-fire short-circuit is immediate.
   */
  schedulingEnabled?: boolean;
  /**
   * When true, the effective model of each subagent spawn is validated
   * against `enabledModels` from pi's settings — both global
   * (`<agentDir>/settings.json`) and project-local (`<cwd>/.pi/settings.json`),
   * with project overriding global (mirrors pi's SettingsManager deep-merge).
   *
   * scopeModels guards against runtime LLM choices, not user-level config.
   * Out-of-scope handling reflects this:
   *   - Caller-supplied via `Agent({ model: "..." })` (only when frontmatter
   *     has no `model:`, since frontmatter is authoritative): hard error
   *     returned to the orchestrator, listing the allowed models. The LLM
   *     made an explicit out-of-scope choice and gets explicit feedback.
   *   - Frontmatter-pinned: warning toast + the pinned model runs. The
   *     agent's author/installer chose this; trust it.
   *   - Parent-inherited (neither caller nor frontmatter sets a model):
   *     warning toast + parent's model runs. The user chose the parent's
   *     model when starting the session; trust it.
   *
   * No-op when pi's `enabledModels` is empty or absent — nothing to validate
   * against. Defaults to false: subagents may use any model.
   */
  scopeModels?: boolean;
  /**
   * When true, an unreadable or unparseable agent `.md` aborts extension load
   * instead of being skipped with a warning — pi exits, naming the file.
   *
   * Startup only, by design. Mid-session reloads (one per `Agent` call) keep
   * warning: a bad edit at 3pm should not kill the session on the next
   * unrelated spawn, where the failure would look disconnected from its cause.
   * For a checked-in `.pi/agents/`, failing at startup is the point — the
   * alternative is running a *different* agent than the file names.
   * Defaults to false.
   */
  strictAgentFiles?: boolean;
  /**
   * When true, the three built-in default agents (general-purpose, Explore, Plan)
   * are not registered at startup. User-defined agents from project/global custom
   * agent dirs are completely unaffected — only the hardcoded DEFAULT_AGENTS are suppressed.
   * Defaults to false.
   */
  disableDefaultAgents?: boolean;
  /**
   * Which Agent tool description the LLM sees. "full" (default) is the rich
   * Claude Code-style prompt; "compact" is a ~75% smaller version (one-line
   * agent type list, terse usage notes) for small/local models where tool-spec
   * tokens are expensive; "custom" reads `.pi/agent-tool-description.md`
   * (project, falling back to `<agentDir>/agent-tool-description.md`) with
   * `{{placeholder}}` substitution — a missing/empty file falls back to "full".
   * The mode is read once at tool registration — changing it applies on the
   * next pi session.
   */
  toolDescriptionMode?: ToolDescriptionMode;
  /**
   * Where the SubagentWorkflow script reference reaches the model. "inline"
   * (default) puts it in the tool description, where the model cannot skip it.
   * "skill" saves about 4k tokens every session: one line points at the
   * bundled `workflow-authoring` skill file by path instead, and the model has
   * to choose to read it before writing a script — a model that does not
   * writes the script without the reference. "deferred" keeps the tool out of
   * the tool spec until pi's `tool_search` loads it, then carries the inline
   * reference; it needs `tool_search` active. Read once at tool registration;
   * applies on the next pi session.
   */
  workflowToolExposure?: WorkflowToolExposureMode;
  /**
   * How the main model gets the `Agent` tool (#235). "on" (default) offers it;
   * "off" withholds it, so the model cannot start agents itself. Only the
   * model loses it: workflows and the agents they start, `@type` mentions,
   * running agents, scheduled jobs and cross-extension RPC are unaffected.
   * `/agents tool on|off` overrides it for one session. Applies immediately.
   */
  agentToolExposure?: AgentToolExposureMode;
  /**
   * Whether the Claude Code-style FleetView (the navigable main+subagents list
   * rendered below the editor) is shown. Defaults to `true`. Pure-UI: when off,
   * the list never registers and the global key handler never captures input.
   */
  fleetView?: boolean;
  /**
   * Whether `@handle message` typed at the prompt is routed to that subagent
   * instead of the main model, and whether `@` offers running agents alongside
   * pi's file completion. Defaults to `model`. Applied live.
   *
   *   - `model`: mentioning an agent that is not running asks the main model to
   *     spawn it with the `Agent` tool, Claude Code's behaviour. Costs a turn,
   *     and the model writes the agent's prompt rather than your text being it.
   *   - `direct`: that agent is started here instead, with the typed message as
   *     its prompt and no main-model turn spent.
   *   - `off`: the input hook falls straight through and the stacked
   *     autocomplete provider delegates everything back to pi's built-in one.
   *
   * Messaging a running agent and resuming a finished one are direct in both
   * `model` and `direct`. The legacy booleans are still accepted: `true` reads
   * as `model`, `false` as `off`.
   */
  agentMentions?: AgentMentionMode;
  /**
   * Whether subagents persist their pi session by default, so `@handle`,
   * `Agent({ resume })` and a workflow's `resume` can reopen an agent's
   * conversation long after its in-memory record is gone.
   * Defaults to `true`. Per-agent `persist_session:` frontmatter overrides it
   * in both directions. Turning it off restores the previous behaviour, where
   * a handle stops resolving roughly ten minutes after the agent finishes and
   * mentioning it starts a fresh run instead. Where the sessions go is
   * `sessionLayout`.
   */
  rememberAgents?: boolean;
  /**
   * Where a persisted subagent's session file is created. Defaults to
   * `per-parent`: a folder named after the spawning session's id, beside that
   * session, so `pi --continue`, `/resume` and id lookup list only the user's
   * own conversations. `flat` creates it in pi's own session folder for the
   * agent's cwd, as before, which is normally beside the spawning session.
   * An agent's `session_dir:` frontmatter wins over both.
   */
  sessionLayout?: SessionLayout;
  /**
   * Prompt-cache retention for subagent model calls: `none`, `short` (5 min on
   * Anthropic) or `long` (1 hour). Defaults to `inherit`, which leaves pi's
   * default — and its `PI_CACHE_RETENTION` environment variable — in charge.
   * Per-agent `cache_retention:` frontmatter overrides it, and a request that
   * sets its own retention (compaction passes `none`) keeps it. The parent
   * session is never affected. Read at spawn.
   */
  cacheRetention?: CacheRetentionSetting;
  /**
   * Display mode for the persistent above-editor agent widget:
   *   - `all`: show every agent (foreground + background).
   *   - `background`: hide foreground agents — they already render inline as the
   *     Agent tool result, so the widget would otherwise double-render them
   *     (#118); everything else (background, queued, scheduled, RPC) stays.
   *   - `off`: hide the widget entirely.
   * Defaults to `background`. Pure-UI and applied live (toggling refreshes the
   * widget).
   */
  widgetMode?: WidgetMode;
  /**
   * Project/global default for writing each subagent's `.output` transcript
   * (a JSON-lines copy of the run, stored under the OS temp dir).
   * Defaults to `true`. Set `false` to make transcripts opt-in for the whole
   * project (e.g. a repo that shouldn't leave run transcripts on disk for backup
   * or DLP tooling to ingest). A custom agent's `output_transcript` frontmatter
   * overrides this per agent. This governs only the transcript — it does NOT
   * affect the persisted pi session (`persist_session`), worktree commits
   * (`isolation: worktree`), or memory files.
   */
  outputTranscript?: boolean;
  /**
   * Whether `isolation: "worktree"` may create a worktree at all. Defaults to
   * `true`. Set `false` on a repo where worktrees are too slow or too large to
   * be worth it (#184): a requested worktree is then dropped and the agent runs
   * in the main checkout.
   *
   * The drop is deliberately silent — there is no per-result note, because the
   * setting exists for projects whose model asks for a worktree on every call,
   * where a note would be noise on every result. What keeps the orchestrator
   * from claiming a `pi-agent-*` branch anyway is that it is never told the
   * capability exists: `isolationParam` (invocation-config.ts) drops the field
   * from both tool schemas, and `isolationGuideline` (index.ts) drops the
   * matching prose from the full and compact descriptions — a custom one opts
   * in via the `{{isolationGuideline}}` placeholder. Anything that
   * reintroduces the prose has to reintroduce a note with it.
   *
   * Deliberately a downgrade rather than an error. The fail-loud rule covers
   * worktrees that *cannot* be created; this is the user declining one, and
   * throwing would reject exactly the calls that the `isolation: "off"` value
   * exists to tolerate. Enforced below the tool boundary, so it also covers the
   * scheduler and the unvalidated cross-extension RPC path.
   */
  worktreeIsolation?: boolean;
  /**
   * Master switch for scripted workflows. Defaults to `true`.
   *
   * Off is not a soft hide: the `SubagentWorkflow` tool is never registered, so
   * the model is not told it exists and cannot call it, the `/agents`
   * Workflows entry is hidden, and `--subagents-workflow-file` is refused.
   *
   * Absent is not the same as `true`. Unset means *auto*: on, but yielding to
   * another extension that already offers a workflow tool, because two
   * orchestrators in one tool spec is a worse default than none — the model
   * has to guess which to call, and pays for both descriptions to find out.
   * Setting it explicitly pins the answer in both directions: `true` keeps
   * ours whatever else is loaded, `false` is off regardless. See
   * `resolveWorkflowCollisions` in index.ts.
   *
   * Read once at extension init, before registration, so flipping it in
   * `/agents → Settings` takes effect on the next pi session — the same
   * contract `schedulingEnabled` has, and for the same reason: a tool spec is
   * fixed once pi has it.
   */
  workflowsEnabled?: boolean;
  /**
   * Hard ceiling on nested subagent delegation, counted from the main session:
   * main = 0, its subagents = 1, their children = 2. Defaults to `2`; `0` or `1`
   * disables nesting project-wide. Read when a subagent session is built, so a
   * change applies to agents started after it.
   */
  maxSubagentDepth?: number;
  /**
   * Agent type substituted when a caller-supplied `subagent_type` doesn't
   * resolve to exactly one enabled agent (unknown, disabled, or ambiguous by
   * case). Omitted keeps the historical `general-purpose` fallback; a type name
   * routes those calls to that agent instead; `"none"` disables the fallback so
   * dispatch fails closed with an error naming the available types.
   *
   * The boolean `false` is accepted as a spelling of `"none"`, because a boolean
   * would otherwise be dropped as the wrong type and silently leave the
   * PERMISSIVE default in place while the author believes strict dispatch is on
   * — the wrong direction to fail for this setting. Every other value is an
   * agent name, so a mistaken `"off"` fails loudly at dispatch rather than
   * meaning one thing here and another in the resolver.
   */
  fallbackSubagent?: string;
  /**
   * Whether this extension's tool results carry a `usage` field, so subagent
   * spend reaches the parent session's own accounting. Defaults to `false`.
   *
   * Subagents run in their own pi sessions, so by default the parent's footer,
   * statusline and `/cost` show only what the main model spent — a session that
   * delegated most of its work reads as nearly free. Pi folds
   * `toolResult.usage` into `getSessionStats()`, so attaching it makes those
   * surfaces count subagents too, under `/cost`'s "Tools/summaries" bucket.
   *
   * Off by default because it changes numbers the user may already be tracking
   * (a statusline reading session cost will step up), not because the numbers
   * are wrong.
   *
   * Three properties of what gets reported:
   *   - Tokens exclude `cacheRead`, for the reason in `usage.ts` — the parent's
   *     token total therefore rises by billed tokens only.
   *   - Cost is pi's own per-message `usage.cost.total`; we price nothing, and
   *     a model pi has no rates for contributes 0.
   *   - The context-window percentage is untouched. Pi derives it from assistant
   *     messages alone (`getContextUsage`), so a delegating session's context
   *     does not appear to fill up faster.
   */
  reportUsage?: boolean;
  /**
   * Whether the subagent surfaces show an estimated dollar cost next to their
   * token counts (widget, FleetView, conversation viewer, foreground results,
   * completion notifications). Defaults to `false`. Applied live.
   *
   * Rendered as `~$0.0042` — the tilde marks it as pi's reported estimate
   * rather than a billed figure, and it is omitted entirely when the model has
   * no pricing data, so a local model shows tokens and no dollars.
   *
   * Independent of `reportUsage`: this one is what a human reads, that one is
   * what the parent session counts.
   */
  showCost?: boolean;

  /**
   * Whether the widget's running rows name the model driving each agent and the
   * thinking level it is running at.
   *
   * Off by default, unlike the tool result and the conversation viewer, which
   * show the pair unconditionally: those have a line to themselves, while the
   * widget row already carries the description, turns, tool uses, tokens and
   * elapsed time, and every character it gains is one the description loses on a
   * narrow terminal.
   */
  showModel?: boolean;
  /**
   * Whether agents declared by installed pi packages load, and from which
   * packages. Defaults to `true`.
   *
   *   - `true`  — every package whose `package.json` declares `pi.subagents`
   *               (or the top-level `pi-subagents` key) contributes its agents.
   *   - `false` — none do.
   *   - list    — only packages matching an entry, compared case-insensitively
   *               against the unscoped short name (`@scope/foo` matches `foo`),
   *               the full package name, or the settings source string.
   *
   * On by default because installing is already the trust decision: pi executes
   * an installed package's `extensions/` and injects its `skills/` into the
   * system prompt with no further prompt, so a declared `.md` agent is strictly
   * less privileged than what the same package already runs. The gate exists for
   * users who want to narrow that anyway, not as a second install ritual.
   *
   * Package agents always load at the *lowest* precedence, below global and
   * project files, so a same-named local agent silently takes the name back.
   */
  packageAgents?: boolean | string[];
  /**
   * The same gate for workflow scripts declared by installed pi packages
   * (`pi.subagents.workflows`). Defaults to `true`.
   *
   * Deliberately separate from `packageAgents` rather than folded into it: an
   * agent is markdown we hand to a model, a workflow is `.js` we execute. Both
   * still sit below the package's own `extensions/`, which pi runs unsandboxed,
   * so the default matches — but a user who wants package agents without package
   * workflow scripts can have that without giving up either wholesale.
   *
   * No-op when `workflowsEnabled` is off: the tool is never registered, so there
   * is nothing to resolve a workflow name against.
   */
  packageWorkflows?: boolean | string[];
  /**
   * How much of the conversation viewer's transcript renders as Markdown.
   * Defaults to `assistant`. Applied live — the viewer's `m` key cycles this
   * same setting, so a choice made in the overlay persists like one made in
   * `/agents → Settings`.
   *
   * Scoped rather than all-or-nothing because the two kinds of content have
   * different contracts: assistant text is authored as Markdown, while a tool
   * result is whatever bytes the tool produced. Rendering the latter as
   * Markdown is lossy in ways that look like the tool misbehaved — see
   * `ViewerMarkdownMode` for the specific rewrites — so `all` is opt-in.
   */
  viewerMarkdown?: ViewerMarkdownMode;
}

export type ToolDescriptionMode = "full" | "compact" | "custom";
export type WorkflowToolExposureMode = "skill" | "inline" | "deferred";

/** How the main model gets the `Agent` tool; see `SubagentsSettings.agentToolExposure`. */
export type AgentToolExposureMode = "on" | "off";

/** Setter hooks used by applySettings to wire persisted values into in-memory state. */
export interface SettingsAppliers {
  setMaxConcurrent: (n: number) => void;
  setMaxConcurrentForeground: (n: number) => void;
  setMaxConcurrentNested: (n: number) => void;
  setDefaultMaxTurns: (n: number) => void;
  setGraceTurns: (n: number) => void;
  setHeadlessWaitMinutes: (n: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setBackgroundByDefault: (b: boolean) => void;
  setSchedulingEnabled: (b: boolean) => void;
  setScopeModels: (enabled: boolean) => void;
  setStrictAgentFiles: (b: boolean) => void;
  setDisableDefaultAgents: (b: boolean) => void;
  setToolDescriptionMode: (mode: ToolDescriptionMode) => void;
  setWorkflowToolExposure: (mode: WorkflowToolExposureMode) => void;
  setAgentToolExposure: (mode: AgentToolExposureMode) => void;
  setFleetView: (b: boolean) => void;
  setAgentMentions: (mode: AgentMentionMode) => void;
  setRememberAgents: (b: boolean) => void;
  setSessionLayout: (layout: SessionLayout) => void;
  setCacheRetention: (v: CacheRetentionSetting) => void;
  setWidgetMode: (mode: WidgetMode) => void;
  setOutputTranscript: (b: boolean) => void;
  setWorktreeIsolation: (b: boolean) => void;
  setWorkflowsEnabled: (b: boolean) => void;
  setMaxSubagentDepth: (n: number) => void;
  setFallbackSubagent: (v: string | undefined) => void;
  setReportUsage: (b: boolean) => void;
  setShowCost: (b: boolean) => void;
  setShowModel: (b: boolean) => void;
  setViewerMarkdown: (mode: ViewerMarkdownMode) => void;
  setPackageAgents: (gate: boolean | string[]) => void;
  setPackageWorkflows: (gate: boolean | string[]) => void;
}

/** Emit callback — a subset of `pi.events.emit` to keep helpers testable. */
export type SettingsEmit = (event: string, payload: unknown) => void;

const VALID_JOIN_MODES: ReadonlySet<string> = new Set<JoinMode>(["async", "group", "smart"]);
const VALID_TOOL_DESCRIPTION_MODES: ReadonlySet<string> = new Set<ToolDescriptionMode>(["full", "compact", "custom"]);
const VALID_WORKFLOW_TOOL_EXPOSURE_MODES: ReadonlySet<string> = new Set<WorkflowToolExposureMode>(["skill", "inline", "deferred"]);
const VALID_AGENT_TOOL_EXPOSURE_MODES: ReadonlySet<string> = new Set<AgentToolExposureMode>(["on", "off"]);
const VALID_WIDGET_MODES: ReadonlySet<string> = new Set<WidgetMode>(["all", "background", "off"]);
const VALID_VIEWER_MARKDOWN_MODES: ReadonlySet<string> = new Set<ViewerMarkdownMode>(["off", "assistant", "all"]);
const VALID_AGENT_MENTION_MODES: ReadonlySet<string> = new Set<AgentMentionMode>(["model", "direct", "off"]);
const VALID_CACHE_RETENTIONS: ReadonlySet<string> = new Set<CacheRetentionSetting>(["inherit", "none", "short", "long"]);
const VALID_SESSION_LAYOUTS: ReadonlySet<string> = new Set<SessionLayout>(["per-parent", "flat"]);

// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const GRACE_TURNS_CEILING = 1_000;
const HEADLESS_WAIT_MINUTES_CEILING = 24 * 60;
const SUBAGENT_DEPTH_CEILING = 16;

/** The settings typed as whole numbers. */
export type NumericSettingKey =
  | "maxConcurrent" | "maxConcurrentForeground" | "maxConcurrentNested"
  | "defaultMaxTurns" | "graceTurns" | "headlessWaitMinutes" | "maxSubagentDepth";

export interface NumericBounds { min: number; max: number }

/**
 * The accepted range of each number setting, inclusive. Loading drops a value
 * outside it, and `/agents` → Settings refuses to type one, so a value the menu
 * saves always survives a restart. A floor of 0 is where 0 is meaningful:
 * "unlimited" for the foreground/nested caps and max turns, "nesting off" for depth.
 */
export const NUMERIC_SETTING_BOUNDS: Readonly<Record<NumericSettingKey, NumericBounds>> = {
  maxConcurrent: { min: 1, max: MAX_CONCURRENT_CEILING },
  maxConcurrentForeground: { min: 0, max: MAX_CONCURRENT_CEILING },
  maxConcurrentNested: { min: 0, max: MAX_CONCURRENT_CEILING },
  defaultMaxTurns: { min: 0, max: MAX_TURNS_CEILING },
  graceTurns: { min: 1, max: GRACE_TURNS_CEILING },
  headlessWaitMinutes: { min: 0, max: HEADLESS_WAIT_MINUTES_CEILING },
  maxSubagentDepth: { min: 0, max: SUBAGENT_DEPTH_CEILING },
};

/** A typed `/agents → Settings` row: its id is the setting it writes. */
export const isNumericSettingKey = (id: string): id is NumericSettingKey => Object.hasOwn(NUMERIC_SETTING_BOUNDS, id);

/**
 * The value each setting has when no settings file sets it, as the session
 * snapshot reports it — `/agents` → Settings resets a row to this once Del has
 * removed the key from every file. Every key is listed; `undefined` marks one
 * that is unset by default (fallback = general-purpose, workflows and package
 * gates on, and workflows still free to yield to another extension's tool).
 * `test/settings-defaults.test.ts` checks it against a boot with no files.
 */
export const SETTING_DEFAULTS: { readonly [K in keyof Required<SubagentsSettings>]: SubagentsSettings[K] } = {
  maxConcurrent: 10,
  maxConcurrentForeground: 0,
  maxConcurrentNested: 10,
  defaultMaxTurns: 0,
  graceTurns: 5,
  headlessWaitMinutes: 0,
  defaultJoinMode: "smart",
  backgroundByDefault: true,
  schedulingEnabled: true,
  scopeModels: false,
  strictAgentFiles: false,
  disableDefaultAgents: false,
  toolDescriptionMode: "full",
  workflowToolExposure: "inline",
  agentToolExposure: "on",
  fleetView: true,
  agentMentions: "model",
  rememberAgents: true,
  sessionLayout: "per-parent",
  cacheRetention: "inherit",
  widgetMode: "background",
  outputTranscript: true,
  worktreeIsolation: true,
  workflowsEnabled: undefined,
  maxSubagentDepth: 2,
  fallbackSubagent: undefined,
  reportUsage: false,
  showCost: false,
  showModel: false,
  viewerMarkdown: "assistant",
  packageAgents: undefined,
  packageWorkflows: undefined,
};

/**
 * Normalize a package gate: a boolean passes through, an array is trimmed to its
 * non-empty string entries, a bare string becomes a one-entry allowlist, and
 * anything else is dropped.
 *
 * The two coercions exist for the same reason: this setting's default is `true`,
 * so *dropping* a malformed value silently admits every package — the opposite
 * of what someone narrowing the gate meant. So an array that trims to empty is
 * kept as `[]` (matching nothing, like `false`) rather than dropped, and
 * `"my-package"` — the obvious typo for a one-entry list — is read as
 * `["my-package"]` rather than widened to everything.
 */
function sanitizePackageGate(val: unknown): boolean | string[] | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") return val.trim() ? [val.trim()] : [];
  if (!Array.isArray(val)) return undefined;
  return val.filter((e): e is string => typeof e === "string").map(e => e.trim()).filter(Boolean);
}

/** Drop fields that don't match the expected shape. Silent — garbage becomes absent. */
function sanitize(raw: unknown): SubagentsSettings {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: SubagentsSettings = {};
  for (const [key, { min, max }] of Object.entries(NUMERIC_SETTING_BOUNDS) as [NumericSettingKey, NumericBounds][]) {
    const v = r[key];
    if (Number.isInteger(v) && (v as number) >= min && (v as number) <= max) out[key] = v as number;
  }
  if (typeof r.defaultJoinMode === "string" && VALID_JOIN_MODES.has(r.defaultJoinMode)) {
    out.defaultJoinMode = r.defaultJoinMode as JoinMode;
  }
  if (typeof r.backgroundByDefault === "boolean") {
    out.backgroundByDefault = r.backgroundByDefault;
  }
  if (typeof r.schedulingEnabled === "boolean") {
    out.schedulingEnabled = r.schedulingEnabled;
  }
  if (typeof r.scopeModels === "boolean") {
    out.scopeModels = r.scopeModels;
  }
  if (typeof r.strictAgentFiles === "boolean") {
    out.strictAgentFiles = r.strictAgentFiles;
  }
  if (typeof r.disableDefaultAgents === "boolean") {
    out.disableDefaultAgents = r.disableDefaultAgents;
  }
  if (typeof r.toolDescriptionMode === "string" && VALID_TOOL_DESCRIPTION_MODES.has(r.toolDescriptionMode)) {
    out.toolDescriptionMode = r.toolDescriptionMode as ToolDescriptionMode;
  }
  if (typeof r.workflowToolExposure === "string" && VALID_WORKFLOW_TOOL_EXPOSURE_MODES.has(r.workflowToolExposure)) {
    out.workflowToolExposure = r.workflowToolExposure as WorkflowToolExposureMode;
  }
  if (typeof r.agentToolExposure === "string" && VALID_AGENT_TOOL_EXPOSURE_MODES.has(r.agentToolExposure)) {
    out.agentToolExposure = r.agentToolExposure as AgentToolExposureMode;
  }
  if (typeof r.fleetView === "boolean") {
    out.fleetView = r.fleetView;
  }
  // Was a boolean before the `model` mode existed. A hand-written or
  // previously-written `true` means "on", which is now the default `model`.
  if (typeof r.agentMentions === "boolean") {
    out.agentMentions = r.agentMentions ? "model" : "off";
  } else if (typeof r.agentMentions === "string" && VALID_AGENT_MENTION_MODES.has(r.agentMentions)) {
    out.agentMentions = r.agentMentions as AgentMentionMode;
  }
  if (typeof r.rememberAgents === "boolean") {
    out.rememberAgents = r.rememberAgents;
  }
  if (typeof r.sessionLayout === "string" && VALID_SESSION_LAYOUTS.has(r.sessionLayout)) {
    out.sessionLayout = r.sessionLayout as SessionLayout;
  }
  if (typeof r.cacheRetention === "string" && VALID_CACHE_RETENTIONS.has(r.cacheRetention)) {
    out.cacheRetention = r.cacheRetention as CacheRetentionSetting;
  }
  if (typeof r.widgetMode === "string" && VALID_WIDGET_MODES.has(r.widgetMode)) {
    out.widgetMode = r.widgetMode as WidgetMode;
  }
  if (typeof r.outputTranscript === "boolean") {
    out.outputTranscript = r.outputTranscript;
  }
  if (typeof r.worktreeIsolation === "boolean") {
    out.worktreeIsolation = r.worktreeIsolation;
  }
  if (typeof r.reportUsage === "boolean") {
    out.reportUsage = r.reportUsage;
  }
  if (typeof r.showCost === "boolean") {
    out.showCost = r.showCost;
  }
  if (typeof r.showModel === "boolean") {
    out.showModel = r.showModel;
  }
  if (typeof r.viewerMarkdown === "string" && VALID_VIEWER_MARKDOWN_MODES.has(r.viewerMarkdown)) {
    out.viewerMarkdown = r.viewerMarkdown as ViewerMarkdownMode;
  }
  if (typeof r.workflowsEnabled === "boolean") {
    out.workflowsEnabled = r.workflowsEnabled;
  }
  const packageAgents = sanitizePackageGate(r.packageAgents);
  if (packageAgents !== undefined) out.packageAgents = packageAgents;
  const packageWorkflows = sanitizePackageGate(r.packageWorkflows);
  if (packageWorkflows !== undefined) out.packageWorkflows = packageWorkflows;
  if (r.fallbackSubagent === false) {
    // The only non-string spelling worth accepting: a boolean would otherwise be
    // dropped, silently leaving the PERMISSIVE default in place. Every string is
    // an agent name except the `none` sentinel, which the resolver recognizes —
    // so a mistaken "off" fails loudly at dispatch instead of meaning something
    // different here than it does there.
    out.fallbackSubagent = NO_FALLBACK;
  } else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
    out.fallbackSubagent = r.fallbackSubagent.trim();
  }
  return out;
}

function globalPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "subagents.json");
}

function projectPath(cwd: string): string {
  return join(cwd, ".pi", "subagents.json");
}

/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be parsed emits a warning to stderr so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(path: string): SubagentsSettings {
  if (!existsSync(path)) return {};
  try {
    return sanitize(JSON.parse(readFileSync(path, "utf-8")));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${reason}`);
    return {};
  }
}

/**
 * Resolve machine-level policy extensions that must load into every child
 * session. This setting is read only from the global file so project config
 * cannot weaken it. Missing key/file means none; an unreadable/malformed file
 * or invalid value fails closed, because the required set is unknown.
 */
export function loadRequiredExtensionPaths(agentDir: string = getAgentDir()): string[] {
  const path = globalPath(agentDir);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot load required subagent extensions from ${path}: ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot load required subagent extensions: ${path} must contain an object`);
  }
  const raw = (parsed as Record<string, unknown>).requiredExtensions;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error(`Cannot load required subagent extensions: ${path}.requiredExtensions must contain non-empty strings`);
  }
  const paths = (raw as string[]).map((entry) => {
    const value = entry.trim();
    if (value === "~") return resolve(homedir());
    if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
    return isAbsolute(value) ? resolve(value) : resolve(agentDir, value);
  });
  return [...new Set(paths)];
}

/** Which settings file a save wrote: `~/.pi/agent/subagents.json` or `<cwd>/.pi/subagents.json`. */
export type SettingsScope = "global" | "project";

/** The scope a save targets unless one is chosen: project if its file exists, else global (#391). */
export function defaultSettingsScope(cwd: string = process.cwd()): SettingsScope {
  return existsSync(projectPath(cwd)) ? "project" : "global";
}

/** The file a scope reads and writes. */
export function settingsFilePath(scope: SettingsScope, cwd: string = process.cwd()): string {
  return scope === "project" ? projectPath(cwd) : globalPath();
}

/** Load merged settings: global provides defaults, project overrides. */
export function loadSettings(cwd: string = process.cwd()): SubagentsSettings {
  return { ...readSettingsFile(globalPath()), ...readSettingsFile(projectPath(cwd)) };
}

/**
 * Which file supplies each key's loaded value: `project` when the project file
 * sets it (it wins on load), else `global`. A key absent from both is at its
 * shipped default. Invalid values are dropped before this, as on load.
 */
export function settingSources(cwd: string = process.cwd()): Partial<Record<keyof SubagentsSettings, SettingsScope>> {
  const sources: Partial<Record<keyof SubagentsSettings, SettingsScope>> = {};
  for (const key of Object.keys(readSettingsFile(globalPath()))) sources[key as keyof SubagentsSettings] = "global";
  for (const key of Object.keys(readSettingsFile(projectPath(cwd)))) sources[key as keyof SubagentsSettings] = "project";
  return sources;
}

/**
 * The keys whose value differs between two snapshots. A key that became
 * unset is present with `undefined`, which `saveSettings` reads as "remove".
 */
export function changedSettings(previous: SubagentsSettings, next: SubagentsSettings): SubagentsSettings {
  const changes: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const before = (previous as Record<string, unknown>)[key];
    const after = (next as Record<string, unknown>)[key];
    if (JSON.stringify(before) !== JSON.stringify(after)) changes[key] = after;
  }
  return changes as SubagentsSettings;
}

/**
 * Merge changed settings into the file of `scope`, which defaults to
 * `defaultSettingsScope`: an explicit `project` creates `.pi/subagents.json`
 * on the first change, the default never does (#391). The target is re-read and
 * only the given keys are set — or removed, when a key's value is `undefined`
 * — so other keys in the file, including ones another session wrote, survive.
 * `applied` is the setting the user just set. It is written too when the file
 * stores a different value for it: the value may be unchanged in memory (it
 * was set in the other scope first) while the chosen file still disagrees.
 * A target that exists but is not a JSON object is left untouched.
 * Returns the scope written, or `undefined` if the write failed so the caller
 * can surface a warning — persistence isn't fatal but isn't silent.
 */
export function saveSettings(
  changes: SubagentsSettings,
  cwd: string = process.cwd(),
  scope: SettingsScope = defaultSettingsScope(cwd),
  applied: SubagentsSettings = {},
): SettingsScope | undefined {
  const path = settingsFilePath(scope, cwd);
  try {
    const current: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    const stored = current as Record<string, unknown>;
    const stale = Object.entries(applied).filter(
      ([key, value]) => key in stored && JSON.stringify(stored[key]) !== JSON.stringify(value),
    );
    const writes = { ...Object.fromEntries(stale), ...changes };
    // Nothing to write — the file already agrees with what is in effect; don't
    // rewrite it, or create an empty one.
    if (Object.keys(writes).length === 0) return scope;
    mkdirSync(dirname(path), { recursive: true });
    // An `undefined` change overrides the file's value and is then dropped by
    // JSON.stringify — that is how a key is removed.
    writeFileSync(path, JSON.stringify({ ...stored, ...writes }, null, 2), "utf-8");
    return scope;
  } catch {
    return undefined;
  }
}

/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (typeof s.maxConcurrent === "number") appliers.setMaxConcurrent(s.maxConcurrent);
  if (typeof s.maxConcurrentForeground === "number") {
    appliers.setMaxConcurrentForeground(s.maxConcurrentForeground);
  }
  if (typeof s.maxConcurrentNested === "number") appliers.setMaxConcurrentNested(s.maxConcurrentNested);
  if (typeof s.defaultMaxTurns === "number") appliers.setDefaultMaxTurns(s.defaultMaxTurns);
  if (typeof s.graceTurns === "number") appliers.setGraceTurns(s.graceTurns);
  if (typeof s.headlessWaitMinutes === "number") appliers.setHeadlessWaitMinutes(s.headlessWaitMinutes);
  if (typeof s.maxSubagentDepth === "number") appliers.setMaxSubagentDepth(s.maxSubagentDepth);
  if (typeof s.fallbackSubagent === "string") appliers.setFallbackSubagent(s.fallbackSubagent);
  if (s.defaultJoinMode) appliers.setDefaultJoinMode(s.defaultJoinMode);
  if (typeof s.backgroundByDefault === "boolean") appliers.setBackgroundByDefault(s.backgroundByDefault);
  if (typeof s.schedulingEnabled === "boolean") appliers.setSchedulingEnabled(s.schedulingEnabled);
  if (typeof s.scopeModels === "boolean") appliers.setScopeModels(s.scopeModels);
  if (typeof s.strictAgentFiles === "boolean") appliers.setStrictAgentFiles(s.strictAgentFiles);
  if (typeof s.disableDefaultAgents === "boolean") appliers.setDisableDefaultAgents(s.disableDefaultAgents);
  if (s.toolDescriptionMode) appliers.setToolDescriptionMode(s.toolDescriptionMode);
  if (s.workflowToolExposure) appliers.setWorkflowToolExposure(s.workflowToolExposure);
  if (s.agentToolExposure) appliers.setAgentToolExposure(s.agentToolExposure);
  if (typeof s.fleetView === "boolean") appliers.setFleetView(s.fleetView);
  if (s.agentMentions) appliers.setAgentMentions(s.agentMentions);
  if (typeof s.rememberAgents === "boolean") appliers.setRememberAgents(s.rememberAgents);
  if (s.sessionLayout) appliers.setSessionLayout(s.sessionLayout);
  if (s.cacheRetention) appliers.setCacheRetention(s.cacheRetention);
  if (s.widgetMode) appliers.setWidgetMode(s.widgetMode);
  if (typeof s.outputTranscript === "boolean") appliers.setOutputTranscript(s.outputTranscript);
  if (typeof s.worktreeIsolation === "boolean") appliers.setWorktreeIsolation(s.worktreeIsolation);
  if (typeof s.reportUsage === "boolean") appliers.setReportUsage(s.reportUsage);
  if (typeof s.showCost === "boolean") appliers.setShowCost(s.showCost);
  if (typeof s.showModel === "boolean") appliers.setShowModel(s.showModel);
  if (s.viewerMarkdown) appliers.setViewerMarkdown(s.viewerMarkdown);
  if (typeof s.workflowsEnabled === "boolean") appliers.setWorkflowsEnabled(s.workflowsEnabled);
  if (s.packageAgents !== undefined) appliers.setPackageAgents(s.packageAgents);
  if (s.packageWorkflows !== undefined) appliers.setPackageWorkflows(s.packageWorkflows);
}

/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(
  successMsg: string,
  scope: SettingsScope | undefined,
  shadowed = false,
): { message: string; level: "info" | "warning" } {
  if (!scope) return { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
  const note = shadowed ? "; project settings override it" : "";
  return { message: `${successMsg} (saved to ${scope} settings${note})`, level: "info" };
}

/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): SubagentsSettings {
  const settings = loadSettings(cwd);
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

/**
 * Persist what changed between the last saved snapshot and the current one,
 * emit the `subagents:settings_changed` event (regardless of persist outcome
 * so listeners see the in-memory change), and return the toast the UI should
 * display plus whether the write landed. Event payload carries the full
 * snapshot and the same `persisted` flag so listeners can react to failures.
 */
export function saveAndEmitChanged(
  snapshot: SubagentsSettings,
  previous: SubagentsSettings,
  successMsg: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
  target?: SettingsScope,
  applied: SubagentsSettings = {},
): { message: string; level: "info" | "warning"; persisted: boolean } {
  const changes = changedSettings(previous, snapshot);
  const scope = saveSettings(changes, cwd, target, applied);
  const persisted = scope !== undefined;
  emit("subagents:settings_changed", { settings: snapshot, persisted });
  // A changed value saved to global that the project file overrides holds only
  // for this session; say so rather than let the next restart revert it
  // silently. An unchanged value is already what the next start loads.
  const project = scope === "global" ? readSettingsFile(projectPath(cwd)) : {};
  const shadowed = Object.keys(changes).some((key) => key in project);
  return { ...persistToastFor(successMsg, scope, shadowed), persisted };
}
