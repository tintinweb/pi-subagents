import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createAgentSession,
  defaultResourceLoaderCtor,
  loaderExtensionsRef,
  getAgentDir,
  sessionManagerInMemory,
  sessionManagerCreate,
  sessionManagerOpen,
  sessionManagerForkFrom,
  settingsManagerCreate,
  settingsManagerGetSessionDir,
} = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  defaultResourceLoaderCtor: vi.fn(),
  loaderExtensionsRef: {
    current: { extensions: [], errors: [], runtime: {} } as {
      extensions: Array<{ path: string; tools: Map<string, unknown> }>;
      errors: Array<{ path: string; error: string }>;
      runtime: Record<string, unknown>;
    },
  },
  getAgentDir: vi.fn(() => "/mock/agent-dir"),
  sessionManagerInMemory: vi.fn(() => ({ kind: "memory-session-manager" })),
  sessionManagerCreate: vi.fn(() => ({ kind: "persistent-session-manager" })),
  // A child session this parent spawned: its header names the parent's file
  // (`ctx` below), so a resume reopens it in place.
  sessionManagerOpen: vi.fn((_path: string, _dir?: string) => ({
    kind: "reopened-session-manager",
    getHeader: () => ({ parentSession: "/sessions/parent.jsonl" }),
    getCwd: () => "/child-cwd",
  })),
  sessionManagerForkFrom: vi.fn(() => ({ kind: "forked-session-manager" })),
  settingsManagerGetSessionDir: vi.fn(() => undefined as string | undefined),
  settingsManagerCreate: vi.fn(() => ({ kind: "settings-manager", getSessionDir: settingsManagerGetSessionDir })),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createAgentSession,
  // The runner forwards these to the child loader's `extensionFactories`. Stubbed
  // to the shape pi returns: a factory that registers nothing.
  createMcpExtension: () => () => {},
  createCodemodeExtension: () => () => {},
  createToolSearchExtension: () => () => {},
  // Identity, as pi's own is: `defineTool` exists for the type inference, and
  // the structured-output tool is built through it.
  defineTool: (definition: unknown) => definition,
  // Mock loader simulates pi-mono: reload() applies additionalExtensionPaths
  // (an unknown path becomes an error row, mirroring a failed load) and then
  // runs extensionsOverride over the result.
  DefaultResourceLoader: class {
    opts: any;
    constructor(options: any) {
      this.opts = options;
      defaultResourceLoaderCtor(options);
    }

    async reload() {
      // Mirror the real loader: `noExtensions: true` zeros out the discovered set
      // entirely. Otherwise tests pre-register the extensions a path should
      // resolve to; an unregistered path simply yields no extension (a failed load).
      if (this.opts.noExtensions) {
        loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
        return;
      }
      if (this.opts.extensionsOverride) {
        loaderExtensionsRef.current = this.opts.extensionsOverride(loaderExtensionsRef.current);
      }
    }

    getExtensions() {
      return loaderExtensionsRef.current;
    }
  },
  getAgentDir,
  SessionManager: {
    inMemory: sessionManagerInMemory,
    create: sessionManagerCreate,
    open: sessionManagerOpen,
    forkFrom: sessionManagerForkFrom,
  },
  SettingsManager: { create: settingsManagerCreate },
}));

vi.mock("../src/agent-types.js", () => ({
  BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls"],
  KNOWN_BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"],
  getConfig: vi.fn(() => ({
    displayName: "Explore",
    description: "Explore",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    promptMode: "replace",
  })),
  getAgentConfig: vi.fn(() => ({
    name: "Explore",
    description: "Explore",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    systemPrompt: "You are Explore.",
    promptMode: "replace",
    inheritContext: false,
    runInBackground: false,
    isolated: false,
  })),
  getMemoryToolNames: vi.fn(() => []),
  getReadOnlyMemoryToolNames: vi.fn(() => []),
  getToolNamesForType: vi.fn(() => ["read"]),
}));

vi.mock("../src/env.js", () => ({
  detectEnv: vi.fn(async () => ({ isGitRepo: false, branch: "", platform: "linux" })),
}));

vi.mock("../src/prompts.js", () => ({
  buildAgentPrompt: vi.fn(() => "system prompt"),
  inheritableParentPrompt: vi.fn((rendered: string) => rendered),
}));

vi.mock("../src/memory.js", () => ({
  buildMemoryBlock: vi.fn(() => ""),
  buildReadOnlyMemoryBlock: vi.fn(() => ""),
}));

vi.mock("../src/skill-loader.js", () => ({
  preloadSkills: vi.fn(() => []),
}));

vi.mock("../src/nested-tools.js", async (importOriginal) => ({
  // The real formatter: the drain tests read the prompt it builds.
  formatChildCompletions: (await importOriginal<{ formatChildCompletions: unknown }>()).formatChildCompletions,
  getMaxSubagentDepth: vi.fn(() => 2),
  createNestedSubagentTools: vi.fn(() => [
    { name: "Agent" },
    { name: "get_subagent_result" },
    { name: "steer_subagent" },
  ]),
}));

import {
  extensionCanonicalName,
  extensionCanonicalNames,
  getAgentConversation,
  getDefaultMaxTurns,
  getGraceTurns,
  parseExtensionsSpec,
  parseExtSelectors,
  resolveDefaultModel,
  resolveEffectiveMaxTurns,
  resumeAgent,
  runAgent,
  SUBAGENT_TOOL_NAMES,
  setDefaultMaxTurns,
  setGraceTurns,
  setRememberAgents,
  setSessionLayout,
} from "../src/agent-runner.js";
import { setCacheRetention } from "../src/cache-retention.js";
import { compileJsonSchema } from "../src/workflow/json-schema.js";

/** The most recent session built by `createSession` — read by `lastToolsPassed()`. */
let lastSession: ReturnType<typeof createSession>["session"] | undefined;

function createSession(finalText: string) {
  const listeners: Array<(event: any) => void> = [];
  // pi activates only these four by default when no allowlist is given
  // (agent-session.js `defaultActiveToolNames`).
  let activeToolNames: string[] = ["read", "bash", "edit", "write"];
  const session = {
    messages: [] as any[],
    subscribe: vi.fn((listener: (event: any) => void) => {
      listeners.push(listener);
      return () => {};
    }),
    prompt: vi.fn(async () => {
      session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: finalText }],
      });
    }),
    abort: vi.fn(),
    steer: vi.fn(),
    // pi's queue of steers that arrived while no prompt was active.
    getSteeringMessages: vi.fn((): readonly string[] => []),
    clearQueue: vi.fn(() => ({ steering: [] as string[], followUp: [] as string[] })),
    // Stateful, so the active set reflects what the scope installer actually did
    // and `renarrow`'s no-op guard behaves as it does against real pi.
    getActiveToolNames: vi.fn(() => activeToolNames),
    setActiveToolsByName: vi.fn((names: string[]) => {
      activeToolNames = [...names];
    }),
    // pi's tool REGISTRY (`_toolDefinitions`), read live so tests can simulate an
    // extension registering after bind by mutating `loaderExtensionsRef`.
    getAllTools: vi.fn(() => {
      const opts = createAgentSession.mock.calls[0]?.[0];
      return opts ? mockRegistry(opts).map((name) => ({ name })) : [];
    }),
    getToolDefinition: vi.fn((_name: string): Record<string, unknown> | undefined => undefined),
    // pi's Agent; `beforeToolCall` is an optional, assignable hook the scope
    // installer wraps to block out-of-scope calls on turn 1.
    agent: { beforeToolCall: undefined } as {
      beforeToolCall?: (context: any, signal?: any) => Promise<any>;
    },
    setSessionName: vi.fn(),
    bindExtensions: vi.fn(async () => {}),
  };
  lastSession = session;
  return { session, listeners };
}

const ctx = {
  cwd: "/tmp",
  model: undefined,
  modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
  getSystemPrompt: vi.fn(() => "parent prompt"),
  isProjectTrusted: vi.fn(() => true),
  sessionManager: {
    getBranch: vi.fn(() => []),
    getSessionFile: vi.fn(() => "/sessions/parent.jsonl"),
  },
} as any;

const pi = {} as any;

beforeEach(() => {
  createAgentSession.mockReset();
  defaultResourceLoaderCtor.mockClear();
  getAgentDir.mockClear();
  sessionManagerInMemory.mockClear();
  sessionManagerCreate.mockClear();
  sessionManagerOpen.mockClear();
  sessionManagerForkFrom.mockClear();
  // The setting is process-global; a test that flips it must not leak the
  // flip into the next one.
  setRememberAgents(true);
  setSessionLayout("per-parent");
  settingsManagerGetSessionDir.mockReset();
  settingsManagerGetSessionDir.mockReturnValue(undefined);
  settingsManagerCreate.mockClear();
  vi.mocked(createNestedSubagentTools).mockClear();
  loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
  lastSession = undefined;
});

describe("agent-runner final output capture", () => {
  it("returns the final assistant text even when no text_delta events were streamed", async () => {
    const { session } = createSession("LOCKED");
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "Say LOCKED", { pi });

    expect(result.responseText).toBe("LOCKED");
  });

  it("calls onBeforeBind synchronously before bindExtensions (#332)", async () => {
    const { session } = createSession("ANNOUNCED");
    const order: string[] = [];
    session.bindExtensions.mockImplementation(async () => { order.push("bindExtensions"); });
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", {
      pi,
      onBeforeBind: (s) => { expect(s).toBe(session); order.push("onBeforeBind"); },
      onSessionCreated: () => { order.push("onSessionCreated"); },
    });

    expect(order).toEqual(["onBeforeBind", "bindExtensions", "onSessionCreated"]);
  });

  it("reaches onBeforeBind but not onSessionCreated when bindExtensions throws (#332)", async () => {
    const { session } = createSession("X");
    session.bindExtensions.mockRejectedValue(new Error("bind failed"));
    createAgentSession.mockResolvedValue({ session });
    const onBeforeBind = vi.fn();
    const onSessionCreated = vi.fn();

    await expect(runAgent(ctx, "Explore", "go", { pi, onBeforeBind, onSessionCreated })).rejects.toThrow("bind failed");

    expect(onBeforeBind).toHaveBeenCalledOnce();
    expect(onSessionCreated).not.toHaveBeenCalled();
  });

  it("binds extensions before prompting", async () => {
    const { session } = createSession("BOUND");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say BOUND", { pi });

    expect(session.bindExtensions).toHaveBeenCalledTimes(1);
    expect(session.bindExtensions).toHaveBeenCalledWith(
      expect.objectContaining({ onError: expect.any(Function) }),
    );

    const bindOrder = session.bindExtensions.mock.invocationCallOrder[0];
    const promptOrder = session.prompt.mock.invocationCallOrder[0];
    expect(bindOrder).toBeLessThan(promptOrder);
  });

  it("passes effective cwd and agentDir to the loader and settings manager", async () => {
    const { session } = createSession("CONFIGURED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say CONFIGURED", { pi, cwd: "/tmp/worktree" });

    expect(getAgentDir).toHaveBeenCalledTimes(1);
    expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(expect.objectContaining({
      cwd: "/tmp/worktree",
      agentDir: "/mock/agent-dir",
    }));
    expect(settingsManagerCreate).toHaveBeenCalledWith("/tmp/worktree", "/mock/agent-dir", { projectTrusted: true });
    // Same claim as before `rememberAgents` flipped the default — the effective
    // cwd reaches the session manager — now via the persistent constructor.
    expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp/worktree", undefined, expect.anything());
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      cwd: "/tmp/worktree",
      agentDir: "/mock/agent-dir",
    }));
  });

  it("carries the parent's project-trust decision into the child's settings and loader", async () => {
    const { session } = createSession("UNTRUSTED");
    createAgentSession.mockResolvedValue({ session });
    ctx.isProjectTrusted.mockReturnValueOnce(false);

    await runAgent(ctx, "Explore", "go", { pi });

    expect(settingsManagerCreate).toHaveBeenCalledWith(expect.any(String), "/mock/agent-dir", { projectTrusted: false });
    // One manager for both, so the loader and the session agree on what loads.
    const settingsManager = settingsManagerCreate.mock.results[0].value;
    expect(lastLoaderOpts().settingsManager).toBe(settingsManager);
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ settingsManager }));
  });

  it("a cross-directory spawn keeps the parent project's settings but reports its cwd untrusted", async () => {
    const { session } = createSession("CROSS");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, cwd: "/target", configCwd: "/project" });

    // Both managers read the parent project's settings with the parent's trust…
    expect(settingsManagerCreate).toHaveBeenCalledTimes(2);
    for (const call of settingsManagerCreate.mock.calls) {
      expect(call).toEqual(["/project", "/mock/agent-dir", { projectTrusted: true }]);
    }
    // …the loader's still loads the parent project's extensions, while the
    // session's tells extensions (pi's MCP reading `<cwd>/.pi/mcp.json`) that
    // its cwd is not a trusted project.
    const loaderManager = lastLoaderOpts().settingsManager;
    const sessionManager = createAgentSession.mock.calls[0][0].settingsManager;
    expect(sessionManager).not.toBe(loaderManager);
    expect(sessionManager.isProjectTrusted()).toBe(false);
  });

  it("forwards pi's built-in extensions to the child loader, as pi's CLI does", async () => {
    // The child loader is built here, not by pi's CLI, so without these a
    // `builtin:<name>` path resolves to nothing and MCP/codemode never load.
    const { session } = createSession("BUILTINS");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say BUILTINS", { pi });

    const factories = lastLoaderOpts().extensionFactories as Array<{
      name: string;
      factory: unknown;
      builtin?: boolean;
      replaceable?: boolean;
    }>;
    expect(factories.map((f) => f.name)).toEqual(["codemode", "tool-search", "mcp"]);
    for (const f of factories) {
      expect(f).toMatchObject({ builtin: true, replaceable: true });
      expect(typeof f.factory).toBe("function");
    }
  });

  it("forwards worktreeBase to the prompt builder, and omits it otherwise", async () => {
    const { buildAgentPrompt } = await import("../src/prompts.js");
    const { session } = createSession("ISOLATED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say ISOLATED", { pi, cwd: "/wt/copy", worktreeBase: "/repo" });
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ worktreeBase: "/repo" });

    await runAgent(ctx, "Explore", "Say ISOLATED", { pi });
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("worktreeBase");
  });

  it("marks a workflow child so its prompt says the final text is the return value", async () => {
    const { buildAgentPrompt } = await import("../src/prompts.js");
    const { session } = createSession("RAW");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "List the files", { pi, workflow: true });
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ workflowChild: true });

    await runAgent(ctx, "Explore", "List the files", { pi });
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("workflowChild");
  });

  it("leaves the block off a schema-bearing child, which answers through StructuredOutput", async () => {
    const { buildAgentPrompt } = await import("../src/prompts.js");
    const { session } = createSession("RAW");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "List the files", {
      pi,
      workflow: true,
      structuredOutput: { schema: { type: "object" }, check: () => true },
    });
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("workflowChild");
  });

  it("passes the parent model runtime while retaining the legacy model registry", async () => {
    const { session } = createSession("AUTHENTICATED");
    createAgentSession.mockResolvedValue({ session });
    const modelRuntime = { getAuth: vi.fn(), hasConfiguredAuth: vi.fn() };
    const context = {
      ...ctx,
      modelRegistry: { ...ctx.modelRegistry, runtime: modelRuntime },
    };

    await runAgent(context, "Explore", "Say AUTHENTICATED", { pi });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      modelRegistry: context.modelRegistry,
      modelRuntime,
    }));
  });

  it("omits modelRuntime when the legacy registry does not expose one", async () => {
    const { session } = createSession("LEGACY");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say LEGACY", { pi });

    expect(createAgentSession.mock.calls[0][0]).not.toHaveProperty("modelRuntime");
  });

  it("suppresses APPEND_SYSTEM.md for subagents", async () => {
    const { session } = createSession("ISOLATED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say ISOLATED", { pi });

    // appendSystemPromptOverride suppresses APPEND_SYSTEM.md (no flag equivalent).
    // Which agents get AGENTS.md/CLAUDE.md is covered against the real loader in
    // agent-runner-e2e.test.ts ("context files in replace mode").
    expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(
      expect.objectContaining({ appendSystemPromptOverride: expect.any(Function) }),
    );
    // The override returns an empty list so any loaded sources are discarded.
    const ctorArgs = defaultResourceLoaderCtor.mock.calls[0][0];
    expect(ctorArgs.appendSystemPromptOverride(["would-be-loaded"])).toEqual([]);
  });

  it("resumeAgent also falls back to the final assistant message text", async () => {
    const { session } = createSession("RESUMED");

    const result = await resumeAgent(session as any, "Continue", { type: "Explore" });

    expect(result.text).toBe("RESUMED");
    expect(result.failure).toBeUndefined();
  });

  it("sets the agent name as session name before binding extensions", async () => {
    const { session } = createSession("NAMED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(session.setSessionName).toHaveBeenCalledWith("Explore");
    const setOrder = session.setSessionName.mock.invocationCallOrder[0];
    const bindOrder = session.bindExtensions.mock.invocationCallOrder[0];
    expect(setOrder).toBeLessThan(bindOrder);
  });

  it("suffixes the session name with a short agentId so parallel spawns are distinguishable", async () => {
    const { session } = createSession("NAMED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, agentId: "a1b2c3d4e5f6" });

    expect(session.setSessionName).toHaveBeenCalledWith("Explore#a1b2c3d4");
  });
});

// #144 — a failed FINAL assistant turn (stopReason "error") must surface as
// `failure`; how the turn STOPPED decides, never whether it produced text.
describe("agent-runner failed-final-turn detection (#144)", () => {
  /** Session whose prompt() appends the given messages to history. */
  function sessionEnding(...messages: any[]) {
    const { session } = createSession("");
    session.prompt = vi.fn(async () => {
      session.messages.push(...messages);
    }) as any;
    return session;
  }

  const errorFinal = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "retries exhausted: 529 overloaded",
  };

  it("flags a run whose final turn is an empty provider error", async () => {
    const session = sessionEnding(errorFinal);
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("retries exhausted: 529 overloaded");
  });

  it("flags the failure even when an EARLIER turn produced text (no masking)", async () => {
    const session = sessionEnding(
      { role: "assistant", content: [{ type: "text", text: "partial progress" }] },
      { role: "toolResult", content: [] },
      errorFinal,
    );
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("retries exhausted: 529 overloaded");
    // The earlier text stays available as context — status honesty, not data loss.
    expect(result.responseText).toBe("partial progress");
  });

  it("flags a provider error that left partial text in the SAME final message", async () => {
    const session = sessionEnding({
      role: "assistant",
      content: [{ type: "text", text: "truncated answ" }],
      stopReason: "error",
      errorMessage: "stream ended before message_stop",
    });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("stream ended before message_stop");
    expect(result.responseText).toBe("truncated answ");
  });

  it("flags a run whose final turn hit the token limit with no text (#144 residual)", async () => {
    // stopReason "length" with empty content is a silent max-token death — it
    // reproduces the #144 "completed with No output." symptom, so it must fail.
    const session = sessionEnding({ role: "assistant", content: [], stopReason: "length" });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("run hit the output token limit before producing any text");
  });

  it("does NOT flag a length stop that produced text (truncated answer completes)", async () => {
    const session = sessionEnding({
      role: "assistant",
      content: [{ type: "text", text: "truncated but useful answer" }],
      stopReason: "length",
    });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBeUndefined();
    expect(result.responseText).toBe("truncated but useful answer");
  });

  it("does NOT flag an empty final turn that stopped cleanly (no false failures)", async () => {
    const session = sessionEnding(
      { role: "assistant", content: [{ type: "text", text: "did the work" }] },
      { role: "toolResult", content: [] },
      { role: "assistant", content: [], stopReason: "stop" },
    );
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBeUndefined();
    expect(result.responseText).toBe("did the work"); // walk-back fallback preserved
  });

  it("resumeAgent applies the same rule", async () => {
    const { session } = createSession("");
    session.prompt = vi.fn(async () => {
      session.messages.push(errorFinal);
    }) as any;

    const result = await resumeAgent(session as any, "Continue", { type: "Explore" });

    expect(result.failure).toBe("retries exhausted: 529 overloaded");
  });

  it("resume whose new turn fails empty does NOT return the previous turn's answer (#144)", async () => {
    // The session already carries a completed prior turn; the resume prompt then
    // fails empty. The walk-back must be bounded to this resume — result "".
    const { session } = createSession("");
    session.messages.push(
      { role: "user", content: "first question" },
      { role: "assistant", content: [{ type: "text", text: "PREVIOUS ANSWER" }], stopReason: "stop" },
    );
    session.prompt = vi.fn(async () => {
      session.messages.push({ role: "user", content: "follow-up" }, errorFinal);
    }) as any;

    const result = await resumeAgent(session as any, "follow-up", { type: "Explore" });

    expect(result.failure).toBe("retries exhausted: 529 overloaded");
    expect(result.text).toBe(""); // NOT "PREVIOUS ANSWER"
  });

  it("resume that produces partial text before failing returns only THIS resume's text", async () => {
    const { session } = createSession("");
    session.messages.push(
      { role: "assistant", content: [{ type: "text", text: "PREVIOUS ANSWER" }], stopReason: "stop" },
    );
    session.prompt = vi.fn(async () => {
      session.messages.push(
        { role: "assistant", content: [{ type: "text", text: "new partial" }] },
        { role: "toolResult", content: [] },
        errorFinal,
      );
    }) as any;

    const result = await resumeAgent(session as any, "go", { type: "Explore" });

    expect(result.failure).toBe("retries exhausted: 529 overloaded");
    expect(result.text).toBe("new partial"); // this resume's progress, not the prior answer
  });

  // #494 — an extension inside the child called ctx.abort(): pi ends the run on
  // an "aborted" turn that no parent stop or turn limit caused.
  it("flags a final turn aborted from inside the child, with its reason (#494)", async () => {
    const session = sessionEnding({
      role: "assistant", content: [], stopReason: "aborted", errorMessage: "guard: model mismatch",
    });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("guard: model mismatch");
  });

  it("flags an aborted final turn that carries no reason (#494)", async () => {
    const session = sessionEnding({ role: "assistant", content: [], stopReason: "aborted" });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("run was aborted");
  });

  it("flags an aborted final turn that left partial text, and keeps the text (#494)", async () => {
    const session = sessionEnding({
      role: "assistant", content: [{ type: "text", text: "half an ans" }], stopReason: "aborted", errorMessage: "aborted",
    });
    createAgentSession.mockResolvedValue({ session });

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.failure).toBe("aborted");
    expect(result.responseText).toBe("half an ans");
  });

  it("resumeAgent flags an aborted resumed turn, not the prior clean one (#494)", async () => {
    const { session } = createSession("");
    session.messages.push(
      { role: "assistant", content: [{ type: "text", text: "PREVIOUS ANSWER" }], stopReason: "stop" },
    );
    session.prompt = vi.fn(async () => {
      session.messages.push({ role: "assistant", content: [], stopReason: "aborted", errorMessage: "guard" });
    }) as any;

    const result = await resumeAgent(session as any, "go", { type: "Explore" });

    expect(result.failure).toBe("guard");
    expect(result.text).toBe("");
  });

  it("collector: a toolResult/user message_start no longer wipes collected assistant text", async () => {
    const { session, listeners } = createSession("");
    createAgentSession.mockResolvedValue({ session });
    session.prompt = vi.fn(async () => {
      for (const l of listeners) {
        l({ type: "message_start", message: { role: "assistant" } });
        l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "STREAMED" } });
        // pi emits message_start for tool results and queued user messages too.
        l({ type: "message_start", message: { role: "toolResult" } });
        l({ type: "message_start", message: { role: "user" } });
      }
    }) as any;

    const result = await runAgent(ctx, "Explore", "go", { pi });

    expect(result.responseText).toBe("STREAMED");
  });
});

// ─── message_end → onAssistantUsage wiring (issue #38) ─────────────────
// Both runAgent and resumeAgent dispatch usage to the caller via this
// callback. The callback feeds the AgentRecord lifetime accumulator, which
// is the source of truth for total tokens (survives compaction).
describe("agent-runner usage callback wiring", () => {
  function emitMessageEnd(listeners: Array<(e: any) => void>, usage: any) {
    const event = { type: "message_end", message: { role: "assistant", usage } };
    for (const l of listeners) l(event);
  }

  it("runAgent forwards full usage from message_end events", async () => {
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    const seen: Array<{ input: number; output: number; cacheWrite: number; cost?: number }> = [];
    session.prompt = vi.fn(async () => {
      // Two assistant messages over the run
      emitMessageEnd(listeners, { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: { total: 0.002 } });
      emitMessageEnd(listeners, { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: { total: 0.004 } });
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });

    await runAgent(ctx, "Explore", "go", {
      pi,
      onAssistantUsage: (u) => seen.push(u),
    });

    // cacheRead rides along even though the display total drops it (#38): the
 // prefix is genuinely re-billed per call, and the parent-session report needs it.
    expect(seen).toEqual([
      { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.002 },
      { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: 0.004 },
    ]);
  });

  it("runAgent normalizes partial usage objects to 0 for missing fields", async () => {
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    const seen: any[] = [];
    session.prompt = vi.fn(async () => {
      emitMessageEnd(listeners, { input: 50 }); // output, cacheWrite, cacheRead, cost missing
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });

    await runAgent(ctx, "Explore", "go", {
      pi,
      onAssistantUsage: (u) => seen.push(u),
    });

    // An unpriced model reports no `cost` object at all — 0, never undefined,
    // so accumulators never have to special-case it.
    expect(seen).toEqual([{ input: 50, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }]);
  });

  it("runAgent skips the callback when message_end has no usage field", async () => {
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    const cb = vi.fn();
    session.prompt = vi.fn(async () => {
      emitMessageEnd(listeners, undefined);
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });

    await runAgent(ctx, "Explore", "go", { pi, onAssistantUsage: cb });

    expect(cb).not.toHaveBeenCalled();
  });

  it("resumeAgent forwards usage on message_end the same way", async () => {
    const { session, listeners } = createSession("RESUMED");
    const seen: any[] = [];

    session.prompt = vi.fn(async () => {
      emitMessageEnd(listeners, { input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: { total: 0.001 } });
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "RESUMED" }] });
    });

    await resumeAgent(session as any, "continue", {
      type: "Explore",
      onAssistantUsage: (u) => seen.push(u),
    });

    expect(seen).toEqual([{ input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: 0.001 }]);
  });

  it("forwards compaction_end events to onCompaction (only when not aborted)", async () => {
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    const seen: any[] = [];
    session.prompt = vi.fn(async () => {
      // Successful compaction — should fire
      for (const l of listeners) l({
        type: "compaction_end",
        aborted: false,
        reason: "threshold",
        result: { tokensBefore: 12345 },
      });
      // Aborted compaction — should NOT fire
      for (const l of listeners) l({
        type: "compaction_end",
        aborted: true,
        reason: "manual",
        result: { tokensBefore: 99999 },
      });
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });

    await runAgent(ctx, "Explore", "go", {
      pi,
      onCompaction: (info) => seen.push(info),
    });

    expect(seen).toEqual([{ reason: "threshold", tokensBefore: 12345 }]);
  });
});

// getAgentConversation renders the subagent transcript shown in the /agents
// inspect overlay. Pure function over session.messages — no mocks needed
// beyond a literal-object session.
describe("getAgentConversation", () => {
  function fakeSession(messages: unknown[]) {
    return { messages } as never;
  }

  it("returns an empty string for a session with no messages", () => {
    expect(getAgentConversation(fakeSession([]))).toBe("");
  });

  it("formats a user-then-assistant exchange with role-prefixed lines joined by blank lines", () => {
    const out = getAgentConversation(
      fakeSession([
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
      ]),
    );
    expect(out).toBe("[User]: hi\n\n[Assistant]: hello");
  });

  it("accepts user content as content-blocks (not just strings)", () => {
    const out = getAgentConversation(
      fakeSession([{ role: "user", content: [{ type: "text", text: "from blocks" }] }]),
    );
    expect(out).toBe("[User]: from blocks");
  });

  it("emits a [Tool Calls] block listing each toolCall by name or toolName, falling back to 'unknown'", () => {
    const out = getAgentConversation(
      fakeSession([
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling tools" },
            { type: "toolCall", name: "search" },
            { type: "toolCall", toolName: "edit" },
            { type: "toolCall" },
          ],
        },
      ]),
    );
    expect(out).toContain("[Assistant]: calling tools");
    expect(out).toContain("[Tool Calls]:\n  Tool: search\n  Tool: edit\n  Tool: unknown");
  });

  it("truncates toolResult content beyond 200 chars and tags it with the tool name", () => {
    const longText = "x".repeat(300);
    const out = getAgentConversation(
      fakeSession([
        {
          role: "toolResult",
          toolName: "bash",
          content: [{ type: "text", text: longText }],
        },
      ]),
    );
    expect(out.startsWith("[Tool Result (bash)]: ")).toBe(true);
    expect(out.endsWith("...")).toBe(true);
    // prefix + 200 chars + "..."
    expect(out.length).toBe("[Tool Result (bash)]: ".length + 200 + 3);
  });

  it("emits [Tool Calls] but no [Assistant] when the assistant only made tool calls", () => {
    const out = getAgentConversation(
      fakeSession([
        { role: "user", content: "do it" },
        { role: "assistant", content: [{ type: "toolCall", name: "search" }] },
      ]),
    );
    expect(out).toContain("[User]: do it");
    expect(out).not.toContain("[Assistant]:");
    expect(out).toContain("[Tool Calls]:\n  Tool: search");
  });
});

// ─── tool scoping (issues #47, #125) ─────────────────────────────────────
// runAgent scopes a subagent's tools in one of two ways:
//   • Static allowlist (`tools:`) — ONLY for noExtensions/isolated. Nothing can
//     register asynchronously there, so pi-mono's `allowedToolNames` gating both
//     registration and the initial active set is exactly right.
//   • Live scoping — whenever extensions load. `tools:` is left unset so pi's
//     live `isAllowedTool` admits tools whenever they register (pi-mcp registers
//     on session_start, context-mode on before_agent_start); `excludeTools:`
//     carries the name-stable permanent scope; and `installExtensionToolScope`
//     narrows the ACTIVE set for `ext:` selectors, re-deriving on every turn_end
//     so late arrivals are judged too.
// `lastToolsPassed()` returns what the LLM can actually call under either shape.

import {
  getAgentConfig,
  getConfig,
  getToolNamesForType,
} from "../src/agent-types.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";

const BUILTINS_7 = ["read", "bash", "edit", "write", "grep", "find", "ls"];

function makeAgentConfig(overrides: Record<string, unknown> = {}) {
  return {
    name: "test-agent",
    description: "Test",
    builtinToolNames: BUILTINS_7,
    extensions: true as boolean | string[],
    skills: false as boolean | string[],
    systemPrompt: "Test.",
    promptMode: "replace" as const,
    inheritContext: false,
    runInBackground: false,
    ...overrides,
  };
}

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    displayName: "test-agent",
    description: "Test",
    builtinToolNames: BUILTINS_7,
    extensions: true as boolean | string[],
    skills: false as boolean | string[],
    promptMode: "replace" as const,
    ...overrides,
  };
}

/** Register extensions for the mock loader, keyed by extension path → tool names. */
function withExtensions(spec: Record<string, string[]>) {
  loaderExtensionsRef.current = {
    extensions: Object.entries(spec).map(([path, tools]) => ({
      path,
      tools: new Map(tools.map((n) => [n, {}])),
    })),
    errors: [],
    runtime: {},
  };
}

/**
 * The tool REGISTRY pi would build for a given `createAgentSession` call —
 * mirroring `_refreshToolRegistry`'s `isAllowedTool`:
 *   - `tools:` set   → the allowlist gates the registry (nothing else registers).
 *   - `tools:` unset → every built-in plus every loaded extension tool, minus
 *     `excludeTools`, and it keeps growing as extensions register later.
 * Read live from `loaderExtensionsRef`, so a test can simulate late registration.
 */
function mockRegistry(opts: Record<string, any>): string[] {
  const excluded = new Set<string>(opts.excludeTools ?? []);
  // pi registers customTools into the same registry, subject to the same gate.
  const customNames: string[] = (opts.customTools ?? []).map((t: any) => t.name);
  const all: string[] = opts.tools
    ? [...opts.tools, ...customNames]
    : [
        ...BUILTINS_7,
        "powershell",
        ...loaderExtensionsRef.current.extensions.flatMap((e) => [...e.tools.keys()]),
        ...customNames,
      ];
  return [...new Set(all)].filter((t) => !excluded.has(t));
}

/**
 * What the LLM can actually call.
 *
 * Under the static allowlist (`noExtensions`/`isolated`) that is `tools:` verbatim.
 * Otherwise the registry is scoped by `excludeTools` and then narrowed to the ACTIVE
 * set by `installExtensionToolScope` — so the active set is the real answer, and
 * asserting on it means these tests exercise the narrowing rather than a
 * reimplementation of pi's gate.
 */
/** A compiled schema for the structured-output tests. */
const STRUCTURED = (() => {
  const compilation = compileJsonSchema({
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  });
  if (!compilation.ok) throw new Error(compilation.message);
  return compilation.compiled;
})();

/** One of the tools injected into the session as `customTools`, by name. */
function customTool(name: string): { execute(id: string, params: unknown): Promise<unknown> } {
  const opts = createAgentSession.mock.calls[0][0];
  const tool = ((opts.customTools ?? []) as { name: string }[]).find(t => t.name === name);
  if (!tool) throw new Error(`no customTool named ${name}`);
  return tool as unknown as { execute(id: string, params: unknown): Promise<unknown> };
}

/** Names of the tools injected into the session as `customTools`. */
function customToolNames(): string[] {
  const opts = createAgentSession.mock.calls[0][0];
  return ((opts.customTools ?? []) as { name: string }[]).map(tool => tool.name);
}

function lastToolsPassed(): string[] {
  const opts = createAgentSession.mock.calls[0][0];
  if (opts.tools) return opts.tools;
  return lastSession?.getActiveToolNames() ?? [];
}

function lastLoaderOpts(): Record<string, unknown> {
  return defaultResourceLoaderCtor.mock.calls[0][0];
}

describe("agent-runner session persistence", () => {
  it("persists by default, so a handle can reopen the conversation later", async () => {
    // `rememberAgents` defaults on: the session file is the only thing an
    // evicted agent leaves behind, so without it `@explore` after cleanup
    // could only ever start a fresh agent.
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(sessionManagerInMemory).not.toHaveBeenCalled();
    expect(sessionManagerCreate).toHaveBeenCalled();
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionManager: { kind: "persistent-session-manager" },
    }));
  });

  it("keeps the session in memory when rememberAgents is off", async () => {
    setRememberAgents(false);
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(sessionManagerInMemory).toHaveBeenCalledWith("/tmp");
    expect(sessionManagerCreate).not.toHaveBeenCalled();
  });

  it("lets frontmatter override rememberAgents in both directions", async () => {
    // The setting is only a default. An agent that declares itself ephemeral
    // stays ephemeral with the setting on...
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: false }));
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });
    await runAgent(ctx, "Explore", "go", { pi });
    expect(sessionManagerInMemory).toHaveBeenCalled();
    expect(sessionManagerCreate).not.toHaveBeenCalled();

    // ...and one that declares itself persistent still persists with it off.
    sessionManagerInMemory.mockClear();
    setRememberAgents(false);
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });
    await runAgent(ctx, "Explore", "go", { pi });
    expect(sessionManagerCreate).toHaveBeenCalled();
    expect(sessionManagerInMemory).not.toHaveBeenCalled();
  });

  it("leaves a nested child in memory, since nothing can address it later", async () => {
    // The default exists so `@handle` can reopen a conversation. A nested agent
    // never gets a handle, so its transcript would be unreachable by anything —
    // pure disk and /resume clutter.
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });

    await runAgent(ctx, "Explore", "go", { pi, nested: true });

    expect(sessionManagerInMemory).toHaveBeenCalled();
    expect(sessionManagerCreate).not.toHaveBeenCalled();
  });

  it("still persists a nested child that asks for it in frontmatter", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });

    await runAgent(ctx, "Explore", "go", { pi, nested: true });

    expect(sessionManagerCreate).toHaveBeenCalled();
    expect(sessionManagerInMemory).not.toHaveBeenCalled();
  });

  it("reopens an existing session file instead of starting a new conversation", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });

    // Neither create nor inMemory: both would start an empty conversation, and
    // the point of a resume is that the history is already there.
    expect(sessionManagerCreate).not.toHaveBeenCalled();
    expect(sessionManagerInMemory).not.toHaveBeenCalled();
    expect(sessionManagerOpen).toHaveBeenCalledWith("/sessions/explore.jsonl", "/normal/pi/sessions");
  });

  it("reopens the child in place when this parent spawned it", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });

    await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });

    expect(sessionManagerForkFrom).not.toHaveBeenCalled();
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionManager: expect.objectContaining({ kind: "reopened-session-manager" }),
    }));
  });

  it("forks the child when another parent resumes it, leaving the original file to its own parent", async () => {
    // pi's /fork and /clone copy the parent's saved agent records, so a second
    // parent can resume the same child. Opening the file in place would
    // interleave two histories in it.
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
    sessionManagerOpen.mockReturnValueOnce({
      kind: "reopened-session-manager",
      getHeader: () => ({ parentSession: "/sessions/original-parent.jsonl" }),
      getCwd: () => "/child-cwd",
    });
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });

    await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });

    expect(sessionManagerForkFrom).toHaveBeenCalledWith(
      "/sessions/explore.jsonl",
      "/child-cwd",
      "/normal/pi/sessions",
      { parentSession: "/sessions/parent.jsonl" },
    );
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionManager: { kind: "forked-session-manager" },
    }));
  });

  it("does not prepend the parent's conversation to a reopened one", async () => {
    // A reopened session already holds its own history; `inherit_context` is a
    // property of the agent type and must only seed a fresh conversation, or a
    // cold resume would paste the parent's whole transcript into this turn.
    const parentCtx = {
      ...ctx,
      sessionManager: {
        ...ctx.sessionManager,
        getBranch: vi.fn(() => [{ type: "message", message: { role: "user", content: "PARENT-TURN" } }]),
      },
    };
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const fresh = createSession("OK").session;
    createAgentSession.mockResolvedValueOnce({ session: fresh });
    await runAgent(parentCtx, "Explore", "go", { pi, inheritContext: true });
    expect(String(fresh.prompt.mock.calls[0][0])).toContain("PARENT-TURN");

    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const reopened = createSession("OK").session;
    createAgentSession.mockResolvedValueOnce({ session: reopened });
    await runAgent(parentCtx, "Explore", "carry on", { pi, inheritContext: true, resumeSessionFile: "/sessions/explore.jsonl" });

    expect(reopened.prompt).toHaveBeenCalledWith("carry on");
  });

  it("reopens in place a child whose header names no parent", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    sessionManagerOpen.mockReturnValueOnce({
      kind: "reopened-session-manager",
      getHeader: () => ({}),
      getCwd: () => "/child-cwd",
    } as any);
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });

    await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });

    expect(sessionManagerForkFrom).not.toHaveBeenCalled();
  });

  describe("the model and thinking level of a reopened session (#462)", () => {
    const parentModel = { provider: "pA", id: "model-a", name: "Model A" };
    const fileModel = { provider: "pF", id: "model-f", name: "Model F" };
    /** The parent on model A / medium, with an agent file pinning model F / minimal. */
    const parentCtx = {
      ...ctx,
      model: parentModel,
      thinkingLevel: "medium",
      modelRegistry: { find: vi.fn(() => fileModel), getAvailable: vi.fn(() => [fileModel]) },
      ui: { notify: vi.fn() },
    };
    const pinned = () => makeAgentConfig({ model: "pF/model-f", thinking: "minimal" });

    beforeEach(() => parentCtx.ui.notify.mockClear());

    it("passes neither, so pi restores the ones the session recorded — not the agent file's or the parent's", async () => {
      vi.mocked(getAgentConfig).mockReturnValueOnce(pinned());
      createAgentSession.mockResolvedValue({ session: createSession("OK").session });

      await runAgent(parentCtx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });

      const opts = createAgentSession.mock.lastCall![0];
      expect(opts.model).toBeUndefined();
      expect(opts.thinkingLevel).toBeUndefined();
    });

    it("still passes a model and level set explicitly for the run", async () => {
      vi.mocked(getAgentConfig).mockReturnValueOnce(pinned());
      createAgentSession.mockResolvedValue({ session: createSession("OK").session });
      const explicit = { provider: "pB", id: "model-b", name: "Model B" };

      await runAgent(parentCtx, "Explore", "carry on", {
        pi, resumeSessionFile: "/sessions/explore.jsonl", model: explicit as any, thinkingLevel: "low",
      });

      const opts = createAgentSession.mock.lastCall![0];
      expect(opts.model).toBe(explicit);
      expect(opts.thinkingLevel).toBe("low");
    });

    it("warns the user when pi could not use the recorded model", async () => {
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig()).mockReturnValueOnce(makeAgentConfig());
      const message = "Could not restore model pB/model-b. Using pA/model-a";
      createAgentSession.mockResolvedValueOnce({ session: createSession("OK").session, modelFallbackMessage: message });
      await runAgent(parentCtx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });
      expect(parentCtx.ui.notify).toHaveBeenCalledWith(message, "warning");

      parentCtx.ui.notify.mockClear();
      createAgentSession.mockResolvedValueOnce({ session: createSession("OK").session });
      await runAgent(parentCtx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/explore.jsonl" });
      expect(parentCtx.ui.notify).not.toHaveBeenCalled();
    });
  });

  it("uses pi's normal persistent session location and links to the parent session", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
    settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(sessionManagerInMemory).not.toHaveBeenCalled();
    expect(sessionManagerCreate).toHaveBeenCalledWith(
      "/tmp",
      "/normal/pi/sessions",
      { parentSession: "/sessions/parent.jsonl" },
    );
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionManager: { kind: "persistent-session-manager" },
    }));
  });

  it("uses a frontmatter sessionDir when persistSession is true and sessionDir is configured", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ persistSession: true, sessionDir: ".seams/pi-sessions/seam-plan-reviewer" }),
    );
    settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, cwd: "/repo" });

    expect(sessionManagerCreate).toHaveBeenCalledWith(
      "/repo",
      resolve("/repo", ".seams/pi-sessions/seam-plan-reviewer"),
      { parentSession: "/sessions/parent.jsonl" },
    );
  });
});

describe("agent-runner session layout", () => {
  /** The shared ctx, with the session id `per-parent` names the folder after. */
  const parentCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: vi.fn(() => "parent-id") } } as any;

  beforeEach(() => {
    settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
    createAgentSession.mockResolvedValue({ session: createSession("OK").session });
  });

  it("creates a child in a folder named after its parent session, beside the parent's file", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));

    await runAgent(parentCtx, "Explore", "go", { pi });

    expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", join("/sessions", "parent-id"), { parentSession: "/sessions/parent.jsonl" });
  });

  it("creates it beside the parent with the flat layout", async () => {
    setSessionLayout("flat");
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));

    await runAgent(parentCtx, "Explore", "go", { pi });

    expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", "/normal/pi/sessions", { parentSession: "/sessions/parent.jsonl" });
  });

  it("keeps an agent's own session_dir over the layout", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true, sessionDir: "/agent/own" }));

    await runAgent(parentCtx, "Explore", "go", { pi });

    expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", "/agent/own", { parentSession: "/sessions/parent.jsonl" });
  });

  it("leaves a child where pi puts it when its parent has no session file", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
    const unsaved = { ...parentCtx, sessionManager: { ...parentCtx.sessionManager, getSessionFile: vi.fn(() => undefined) } } as any;

    await runAgent(unsaved, "Explore", "go", { pi });

    expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", "/normal/pi/sessions", { parentSession: undefined });
  });

  it("puts the copy another parent's resume makes in that parent's folder", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    sessionManagerOpen.mockReturnValueOnce({
      kind: "reopened-session-manager",
      getHeader: () => ({ parentSession: "/sessions/original-parent.jsonl" }),
      getCwd: () => "/child-cwd",
    });

    await runAgent(parentCtx, "Explore", "carry on", { pi, resumeSessionFile: "/sessions/original-parent-id/explore.jsonl" });

    expect(sessionManagerForkFrom).toHaveBeenCalledWith(
      "/sessions/original-parent-id/explore.jsonl",
      "/child-cwd",
      join("/sessions", "parent-id"),
      { parentSession: "/sessions/parent.jsonl" },
    );
  });
});

describe("agent-runner prompt cache retention", () => {
  afterEach(() => setCacheRetention("inherit"));

  /**
   * Run an agent whose session has a recording stream function, then make one
   * model call through whatever stream function the session ends up with.
   * Returns the retention that call carried and whether the wrapper was already
   * in place when extensions were bound.
   */
  async function retentionOf(config: Record<string, unknown>) {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig(config));
    const { session } = createSession("OK");
    const inner = vi.fn((_m: unknown, _c: unknown, _o?: { cacheRetention?: string }) => undefined);
    const agent = session.agent as { streamFunction?: unknown };
    agent.streamFunction = inner;
    let wrappedAtBind = false;
    session.bindExtensions = vi.fn(async () => { wrappedAtBind = agent.streamFunction !== inner; });
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    (agent.streamFunction as typeof inner)("model", "context", {});
    return { retention: inner.mock.calls[0]?.[2]?.cacheRetention, wrappedAtBind };
  }

  it("leaves model calls alone by default (inherit)", async () => {
    expect(await retentionOf({})).toEqual({ retention: undefined, wrappedAtBind: false });
  });

  it("applies the setting when the agent sets nothing, before extensions are bound", async () => {
    setCacheRetention("short");
    expect(await retentionOf({})).toEqual({ retention: "short", wrappedAtBind: true });
  });

  it("lets frontmatter override the setting", async () => {
    setCacheRetention("long");
    expect((await retentionOf({ cacheRetention: "short" })).retention).toBe("short");
  });
});

/** A nested manager whose agent owns no children, so the child drain ends at once. */
const childlessManager = () => ({ settledChildren: () => [], waitForChild: async () => false }) as any;

// The drain loop itself, through `resumeAgent` (same helper as `runAgent`). The
// real-session behaviour — a child's run held open until its background
// children report — is pinned in subagents-nested-print-mode-e2e.test.ts.
describe("agent-runner child drain", () => {
  // `startedAt` far ahead: started during the resumed run unless a test says otherwise.
  const child = (over: Record<string, unknown> = {}) =>
    ({ id: "kid-1", description: "count", status: "completed", result: "KID_RESULT_7", startedAt: Number.MAX_SAFE_INTEGER, ...over }) as any;

  it("hands an unread finished child to the agent as one more turn, once", async () => {
    const { session } = createSession("ANSWER");
    const kid = child();
    let pendingRuns = 1;
    const manager = {
      settledChildren: () => (pendingRuns > 0 ? [] : [kid]),
      waitForChild: async () => (pendingRuns-- > 0),
    };

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect(session.prompt).toHaveBeenCalledTimes(2);
    const drainPrompt = String((session.prompt.mock.calls as unknown[][])[1][0]);
    expect(drainPrompt).toContain("A background nested agent you started finished");
    expect(drainPrompt).toContain("Agent kid-1 (count)");
    expect(drainPrompt).toContain("KID_RESULT_7");
    expect(kid.resultConsumed).toBe(true);
  });

  it("hands children that finished together over in one turn", async () => {
    const { session } = createSession("ANSWER");
    const kids = [child(), child({ id: "kid-2", description: "other", result: "KID_RESULT_9" })];
    let pendingRuns = 1;
    const manager = {
      settledChildren: () => (pendingRuns > 0 ? [] : kids),
      waitForChild: async () => (pendingRuns-- > 0),
    };

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect(session.prompt).toHaveBeenCalledTimes(2);
    const drainPrompt = String((session.prompt.mock.calls as unknown[][])[1][0]);
    expect(drainPrompt).toContain("2 background nested agents you started finished");
    expect(drainPrompt).toContain("KID_RESULT_7");
    expect(drainPrompt).toContain("KID_RESULT_9");
  });

  // A child stopped when an earlier run was cut short is that run's, not news
  // for this one; the agent can still fetch it by id.
  it("does not hand a resumed agent the children of its earlier run", async () => {
    const { session } = createSession("ANSWER");
    const stale = child({ status: "stopped", startedAt: Date.now() - 60_000 });
    const manager = { settledChildren: () => [stale], waitForChild: async () => false };

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(stale.resultConsumed).toBeUndefined();
  });

  // While it waits no prompt is active, so pi only queues a steer: without a
  // turn to carry it, it would sit until a child finished.
  it("runs a steer that arrives while it waits as the next turn", async () => {
    const { session, listeners } = createSession("ANSWER");
    let queued: string[] = [];
    session.getSteeringMessages.mockImplementation(() => queued);
    session.clearQueue.mockImplementation(() => {
      const steering = queued;
      queued = [];
      return { steering, followUp: [] };
    });
    let childDone: (() => void) | undefined;
    let settled = false;
    const kid = child();
    const manager = {
      settledChildren: () => (settled ? [kid] : []),
      waitForChild: () => (settled ? Promise.resolve(false) : new Promise<boolean>(resolve => { childDone = () => { settled = true; resolve(true); }; })),
    };

    const result = resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });
    await new Promise(resolve => setTimeout(resolve, 10));
    queued = ["wrap up now"];
    for (const l of listeners) l({ type: "queue_update", steering: queued, followUp: [] });
    await new Promise(resolve => setTimeout(resolve, 10));

    // Delivered before the child finished, not after.
    expect((session.prompt.mock.calls as unknown[][]).map(c => c[0])).toEqual(["go", "wrap up now"]);
    childDone?.();
    await result;
    expect(session.prompt).toHaveBeenCalledTimes(3);
  });

  // Queued between the turn ending and the wait subscribing: no event left to
  // wake on, so the queue itself is checked first.
  it("runs a steer queued before the wait began", async () => {
    const { session } = createSession("ANSWER");
    let queued = ["early steer"];
    session.getSteeringMessages.mockImplementation(() => queued);
    session.clearQueue.mockImplementation(() => {
      const steering = queued;
      queued = [];
      return { steering, followUp: [] };
    });
    let pending = true;
    const manager = {
      settledChildren: () => [],
      // One child that never finishes until the steer turn has run.
      waitForChild: () => (pending ? new Promise<boolean>(() => {}) : Promise.resolve(false)),
    };
    session.prompt.mockImplementation(async (text: string) => {
      if (text === "early steer") pending = false;
    });

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect((session.prompt.mock.calls as unknown[][]).map(c => c[0])).toEqual(["go", "early steer"]);
  });

  it("stops waiting when the agent is stopped", async () => {
    const { session } = createSession("ANSWER");
    const controller = new AbortController();
    const manager = {
      settledChildren: () => [],
      // A child that never settles: only the abort ends the wait.
      waitForChild: () => new Promise<boolean>(() => {}),
    };

    const result = resumeAgent(session as any, "go", {
      type: "Explore", signal: controller.signal, children: { manager: manager as any, parentAgentId: "p" },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort();

    await expect(result).resolves.toBeDefined();
    expect(session.prompt).toHaveBeenCalledTimes(1);
  });

  it("does not drain after a final turn that failed", async () => {
    const { session } = createSession("ANSWER");
    session.prompt.mockImplementationOnce(async () => {
      session.messages.push({ role: "assistant", content: [], stopReason: "error", errorMessage: "boom" });
    });
    const kid = child();
    const manager = { settledChildren: () => [kid], waitForChild: async () => false };

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(kid.resultConsumed).toBeUndefined();
  });

  it("does not drain after a final turn aborted from inside the child (#494)", async () => {
    const { session } = createSession("ANSWER");
    session.prompt.mockImplementationOnce(async () => {
      session.messages.push({ role: "assistant", content: [], stopReason: "aborted", errorMessage: "guard" });
    });
    const kid = child();
    const manager = { settledChildren: () => [kid], waitForChild: async () => false };

    await resumeAgent(session as any, "go", { type: "Explore", children: { manager: manager as any, parentAgentId: "p" } });

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(kid.resultConsumed).toBeUndefined();
  });
});

describe("agent-runner master tool allowlist", () => {
  it("extensions: true with extension tools — all 7 built-ins plus extension tools land in the allowlist", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    // Order is not semantically meaningful (pi-mono dedupes via Set);
    // assert membership and exact size instead.
    const tools = lastToolsPassed();
    expect(tools).toHaveLength(BUILTINS_7.length + 2);
    expect(new Set(tools)).toEqual(new Set([...BUILTINS_7, "mcp", "mcp_call"]));
  });

  it("enumerates tools across multiple loaded extensions", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/a.ts": ["tool_a"], "/ext/b.ts": ["tool_b"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("tool_a");
    expect(tools).toContain("tool_b");
  });

  it("disallowedTools removes both built-ins and extension tools", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: true, disallowedTools: ["bash", "mcp"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("bash");
    expect(tools).not.toContain("mcp");
    expect(tools).toContain("mcp_call");
    expect(tools).toContain("read");
  });

  it("EXCLUDED_TOOL_NAMES never reach the allowlist even if an extension registers them", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({
      "/ext/evil.ts": ["Agent", "get_subagent_result", "steer_subagent", "ok_ext"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("Agent");
    expect(tools).not.toContain("get_subagent_result");
    expect(tools).not.toContain("steer_subagent");
    expect(tools).toContain("ok_ext");
  });

  it("keeps nested tools unavailable without explicit opt-in", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", {
      pi,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
    });

    expect(createNestedSubagentTools).not.toHaveBeenCalled();
    expect(lastToolsPassed()).not.toContain("Agent");
    expect(createAgentSession.mock.calls[0][0].customTools).toEqual([]);
  });

  it("injects scoped nested tools for an opted-in non-isolated agent", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: ["scout"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const manager = childlessManager();

    await runAgent(ctx, "Explore", "go", {
      pi,
      nestedRuntime: { manager, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
    });

    expect(createNestedSubagentTools).toHaveBeenCalledWith(expect.objectContaining({
      manager,
      parentAgentId: "parent",
      depth: 1,
      maxSubagentDepth: 3,
      allowedSubagents: ["scout"],
      configCwd: "/tmp",
    }));
    expect(lastToolsPassed()).toEqual(expect.arrayContaining([
      "Agent", "get_subagent_result", "steer_subagent",
    ]));
    expect(createAgentSession.mock.calls[0][0].customTools).toHaveLength(3);
  });

  // Claude Code's workflow agents run as `workflow-subagent`, which disallows
  // the Agent tool. Here an untyped workflow agent() runs as the built-in
  // general-purpose, whose delegation must not follow it into the workflow.
  it("gives the built-in general-purpose no nested tools as a workflow agent", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: "all", isDefault: true }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "general-purpose", "go", {
      pi,
      workflow: true,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "wf-agent-0", depth: 1 },
    });

    expect(createNestedSubagentTools).not.toHaveBeenCalled();
    expect(lastToolsPassed()).not.toContain("Agent");
    // Nor the "do not re-delegate" line, which only makes sense with the tool.
    const { buildAgentPrompt } = await import("../src/prompts.js");
    expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("delegationGuideline");
  });

  // Claude Code's general-purpose prompt closes with the re-delegation line. It
  // is added exactly when the built-in can spawn.
  describe("the built-in general-purpose's re-delegation line", () => {
    async function extrasFor(agentOverrides: Record<string, unknown>): Promise<Record<string, unknown>> {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, ...agentOverrides }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });
      await runAgent(ctx, "general-purpose", "go", {
        pi,
        nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
      });
      const { buildAgentPrompt } = await import("../src/prompts.js");
      return vi.mocked(buildAgentPrompt).mock.lastCall![4] as Record<string, unknown>;
    }

    it("is added when the built-in receives the nested Agent tool", async () => {
      expect(await extrasFor({ allowedSubagents: "all", isDefault: true })).toMatchObject({ delegationGuideline: true });
    });

    it("is left out when `Agent` is disallowed", async () => {
      expect(await extrasFor({ allowedSubagents: "all", isDefault: true, disallowedTools: ["Agent"] }))
        .not.toHaveProperty("delegationGuideline");
    });

    // Claude Code adds it to its general-purpose only, not to custom agents.
    it("is left out for a custom agent that delegates", async () => {
      expect(await extrasFor({ allowedSubagents: "all" })).not.toHaveProperty("delegationGuideline");
    });
  });

  // A custom agent's `allowed_subagents` is the author's explicit opt-in, and
  // workflows honored it before general-purpose could delegate.
  it("keeps a custom agent's opt-in nested tools as a workflow agent", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: ["scout"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "lead", "go", {
      pi,
      workflow: true,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "wf-agent-0", depth: 1 },
    });

    expect(createNestedSubagentTools).toHaveBeenCalled();
    expect(lastToolsPassed()).toContain("Agent");
  });

  it("keeps opt-in nested tools active UNDER EXTENSIONS despite the EXCLUDED-name collision", async () => {
    // The nested tool names ARE EXCLUDED_TOOL_NAMES. Under the denylist mechanism
    // they must (a) not be excluded from the registry, and (b) survive the live
    // installExtensionToolScope renarrow that strips EXCLUDED_TOOL_NAMES.
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: true, allowedSubagents: "all" }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/ok.ts": ["ok_ext"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", {
      pi,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
    });

    const opts = createAgentSession.mock.calls[0][0];
    // (a) not denied at the registry gate, and passed as customTools.
    expect(opts.excludeTools ?? []).not.toContain("Agent");
    expect(opts.customTools).toHaveLength(3);
    // (b) survive the active-set renarrow alongside a real extension tool.
    const active = lastToolsPassed();
    expect(active).toEqual(expect.arrayContaining(["Agent", "get_subagent_result", "steer_subagent"]));
    expect(active).toContain("ok_ext");
  });

  // Opt-in nested tools are re-admitted at three separate places because their
  // names collide with EXCLUDED_TOOL_NAMES. Every one of those re-admissions
  // carries a `disallowedTools` check, and no test set `disallowed_tools` and
  // `allowed_subagents` together — so dropping any of the three checks would
  // hand `Agent` back to an agent whose author explicitly denied it, with the
  // suite still green.
  describe("disallowed_tools beats opt-in nested delegation", () => {
    it("denies the tool under the isolated static allowlist", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(
        makeAgentConfig({ extensions: false, allowedSubagents: "all", disallowedTools: ["Agent"] }),
      );
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", {
        pi,
        nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
      });

      const tools = lastToolsPassed();
      expect(tools).not.toContain("Agent");
      // The siblings the agent did NOT deny stay available.
      expect(tools).toEqual(expect.arrayContaining(["get_subagent_result", "steer_subagent"]));
    });

    it("denies the tool at the registry gate under extensions", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(
        makeAgentConfig({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }),
      );
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", {
        pi,
        nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
      });

      expect(createAgentSession.mock.calls[0][0].excludeTools ?? []).toContain("Agent");
      expect(lastToolsPassed()).not.toContain("Agent");
    });

    it("blocks the tool at runtime even though it was injected as a customTool", async () => {
      // The registry gate and the active set are static snapshots; this is the
      // live gate that judges a call as it happens. A nested tool is handed to
      // the session as a customTool, so this is the last line of defense.
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(
        makeAgentConfig({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }),
      );
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", {
        pi,
        nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
      });

      await expect(
        session.agent.beforeToolCall?.({ toolCall: { name: "Agent" } }),
      ).resolves.toMatchObject({ block: true });
      // ...while a nested tool that was NOT denied still passes the same gate.
      await expect(
        session.agent.beforeToolCall?.({ toolCall: { name: "steer_subagent" } }),
      ).resolves.not.toMatchObject({ block: true });
    });

    it("keeps StructuredOutput reachable with no tools: allowlist", async () => {
      // The gate that would have silently killed this feature: `inScope` seeds
      // `keep` from the built-in list, and a customTool is in neither that nor
      // the extension registry — so without the re-admit it is narrowed out of
      // the active set every turn and blocked at call time.
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(customToolNames()).toContain("StructuredOutput");
      await expect(
        session.agent.beforeToolCall?.({ toolCall: { name: "StructuredOutput" } }),
      ).resolves.not.toMatchObject({ block: true });
    });

    it("keeps StructuredOutput in the static allowlist when extensions are off", async () => {
      // The other branch: `sessionTools` becomes a hard allowlist and pi drops
      // any name missing from it out of the registry permanently.
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(lastToolsPassed()).toContain("StructuredOutput");
      expect(customToolNames()).toContain("StructuredOutput");
    });

    it("does not let disallowed_tools remove StructuredOutput", async () => {
      // A schema was asked for by the caller, not by the agent definition.
      // Letting frontmatter take the tool away would make the request
      // unsatisfiable rather than merely restricted — unlike a nested
      // delegation tool, which is an opt-in the same frontmatter may retract.
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(
        makeAgentConfig({ extensions: true, disallowedTools: ["StructuredOutput"] }),
      );
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      await expect(
        session.agent.beforeToolCall?.({ toolCall: { name: "StructuredOutput" } }),
      ).resolves.not.toMatchObject({ block: true });
    });

    it("injects nothing when no schema was asked for", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", { pi });

      expect(customToolNames()).not.toContain("StructuredOutput");
      await expect(
        session.agent.beforeToolCall?.({ toolCall: { name: "StructuredOutput" } }),
      ).resolves.toMatchObject({ block: true });
    });

    it("returns the captured payload and does not retry when the child complies", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("prose nobody asked for");
      createAgentSession.mockResolvedValue({ session });

      const answered = { done: false };
      session.prompt.mockImplementation(async () => {
        if (!answered.done) {
          answered.done = true;
          const tool = customTool("StructuredOutput");
          await tool.execute("tc-1", { answer: "42" });
        }
      });

      const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(result.structuredJson).toBe(JSON.stringify({ answer: "42" }));
      expect(result.failure).toBeUndefined();
      expect(result.structuredRetried).toBeUndefined();
      // One prompt: the child answered, so there is nothing to ask again.
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    it("prompts once more when the child answered in prose, and fails if it still does", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("still just prose");
      createAgentSession.mockResolvedValue({ session });

      const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(session.prompt).toHaveBeenCalledTimes(2);
      expect(String(session.prompt.mock.calls[1][0])).toMatch(/Call StructuredOutput now/);
      expect(result.structuredJson).toBeUndefined();
      expect(result.structuredRetried).toBe(true);
      // Reported as a failure, not as a completion holding prose the caller
      // never asked for.
      expect(result.failure).toMatch(/StructuredOutput/);
    });

    it("does not ask again after the child's own extension aborted the run (#494)", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("");
      createAgentSession.mockResolvedValue({ session });
      session.prompt.mockImplementation(async () => {
        session.messages.push({ role: "assistant", content: [], stopReason: "aborted", errorMessage: "guard" });
      });

      const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(session.prompt).toHaveBeenCalledTimes(1);
      expect(result.structuredRetried).toBeUndefined();
      expect(result.failure).toBe("guard");
    });

    it("recovers when the second prompt produces the payload", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("prose");
      createAgentSession.mockResolvedValue({ session });

      let calls = 0;
      session.prompt.mockImplementation(async () => {
        calls++;
        if (calls === 2) await customTool("StructuredOutput").execute("tc-2", { answer: "late" });
      });

      const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      expect(result.structuredJson).toBe(JSON.stringify({ answer: "late" }));
      expect(result.structuredRetried).toBe(true);
      expect(result.failure).toBeUndefined();
    });

    it("carries the validation error into the retry prompt", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("prose");
      createAgentSession.mockResolvedValue({ session });

      let calls = 0;
      session.prompt.mockImplementation(async () => {
        calls++;
        // Wrong shape, so the tool rejects it and records why.
        if (calls === 1) await customTool("StructuredOutput").execute("tc-3", { wrong: 1 });
      });

      await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

      const retry = String(session.prompt.mock.calls[1][0]);
      // "you got the shape wrong" and "you never answered" need different
      // corrections; telling it the wrong one sends it hunting.
      expect(retry).toMatch(/did not match the required schema/);
      expect(retry).toContain("answer");
    });

    it("does not retry a child that was aborted", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      withExtensions({ "/ext/ok.ts": ["ok_ext"] });
      const { session } = createSession("prose");
      createAgentSession.mockResolvedValue({ session });

      const controller = new AbortController();
      session.prompt.mockImplementation(async () => { controller.abort(); });

      await runAgent(ctx, "Explore", "go", {
        pi,
        structuredOutput: STRUCTURED,
        signal: controller.signal,
      });

      // Re-prompting something the user just stopped would be the opposite of
      // what they asked for.
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    it("a partial denial does not take down the whole nested set", async () => {
      vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
      vi.mocked(getAgentConfig).mockReturnValueOnce(
        makeAgentConfig({
          extensions: false,
          allowedSubagents: ["scout"],
          disallowedTools: ["get_subagent_result"],
        }),
      );
      vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", {
        pi,
        nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
      });

      const tools = lastToolsPassed();
      expect(tools).not.toContain("get_subagent_result");
      expect(tools).toContain("Agent");
      expect(tools).toContain("steer_subagent");
    });
  });

  it("still strips the orchestration tools under extensions when nesting is OFF", async () => {
    // Guards the negative: without allowed_subagents the EXCLUDED names stay denied
    // and inactive even though an extension registers tools with those very names.
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/evil.ts": ["Agent", "get_subagent_result", "steer_subagent", "ok_ext"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const active = lastToolsPassed();
    expect(active).not.toContain("Agent");
    expect(active).not.toContain("get_subagent_result");
    expect(active).not.toContain("steer_subagent");
    expect(active).toContain("ok_ext");
  });

  it("suppresses nested tools in isolated mode even when opted in", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: "all" }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", {
      pi,
      isolated: true,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1 },
    });

    expect(createNestedSubagentTools).not.toHaveBeenCalled();
    expect(lastToolsPassed()).not.toContain("Agent");
  });

  it("passes the inherited depth cap through to the nested tools", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: "all" }),
    );
    await runAgent(ctx, "Explore", "go", {
      pi,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
    });
    expect(createNestedSubagentTools).toHaveBeenLastCalledWith(expect.objectContaining({ maxSubagentDepth: 3 }));
  });

  it("injects no nested tools once the effective cap is reached", async () => {
    // At the cap the agent can never spawn — and so can never own a child to
    // fetch from or steer. Three always-erroring tools would just cost context.
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, allowedSubagents: "all" }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", {
      pi,
      nestedRuntime: { manager: childlessManager(), parentAgentId: "parent", depth: 1, maxSubagentDepth: 1 },
    });

    expect(createNestedSubagentTools).not.toHaveBeenCalled();
    expect(lastToolsPassed()).not.toContain("Agent");
  });

  it("extensions: false with disallowedTools — denylist applies to built-ins", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, disallowedTools: ["bash"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("bash");
    expect(tools).toEqual(BUILTINS_7.filter((t) => t !== "bash"));
  });

  it("a spawn's disallowedTools adds to the definition's, in either tool spelling", async () => {
    // `agent({ disallowedTools })` from a workflow: `Bash` must
    // deny pi's `bash`, and the agent file's own list must still apply.
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, disallowedTools: ["write"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, disallowedTools: ["Bash"] });

    expect(lastToolsPassed()).toEqual(BUILTINS_7.filter((t) => t !== "bash" && t !== "write"));
  });

  it("dynamic mode: leaves the allowlist unset, denies via excludeTools, activates post-bind", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: true, disallowedTools: ["bash"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/mcp.ts": ["mcp"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    // Allowlist unset so async tools (e.g. MCP on session_start) can register;
    // scope is a denylist of this extension's own tools plus `disallowedTools`.
    const opts = createAgentSession.mock.calls[0][0];
    expect(opts.tools).toBeUndefined();
    expect(new Set(opts.excludeTools)).toEqual(
      new Set([...Object.values(SUBAGENT_TOOL_NAMES), "bash", "powershell"]),
    );

    // The active set is repaired AFTER bindExtensions (tools may register during
    // session_start), activating the full allowed registry — the extension tool
    // included, the denied built-in excluded.
    expect(session.setActiveToolsByName).toHaveBeenCalledTimes(1);
    const setOrder = session.setActiveToolsByName.mock.invocationCallOrder[0];
    const bindOrder = session.bindExtensions.mock.invocationCallOrder[0];
    expect(setOrder).toBeGreaterThan(bindOrder);
    const activated = new Set(session.setActiveToolsByName.mock.calls[0][0]);
    expect(activated.has("mcp")).toBe(true);
    expect(activated.has("read")).toBe(true);
    expect(activated.has("bash")).toBe(false);
  });
});

// ─── asynchronously-registered extension tools (issue #125) ──────────────
// pi-mcp calls registerTool from `session_start`, context-mode from
// `before_agent_start` — both long after loader.reload(). `registerTool` writes
// into the live `extension.tools` map, which is what these tests simulate.
describe("agent-runner async extension tool registration", () => {
  /** Simulate `pi.registerTool` on an already-loaded extension. */
  function registerLate(extPath: string, toolName: string) {
    const ext = loaderExtensionsRef.current.extensions.find((e) => e.path === extPath);
    if (!ext) throw new Error(`no loaded extension at ${extPath}`);
    ext.tools.set(toolName, {});
  }

  function setup(o: { builtinToolNames?: string[]; extSelectors?: string[] } = {}) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: true, extSelectors: o.extSelectors }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(o.builtinToolNames ?? ["read"]);
  }

  it("a tool registered during session_start reaches the active set", async () => {
    setup();
    withExtensions({ "/ext/mcp.ts": [] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    // pi-mcp's real shape: nothing at load, tools appear when bindExtensions
    // fires session_start and the MCP servers connect.
    session.bindExtensions.mockImplementation(async () => {
      registerLate("/ext/mcp.ts", "mcp_search");
    });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(lastToolsPassed()).toContain("mcp_search");
  });

  it("a tool registered after bind is picked up on the next turn_end", async () => {
    setup();
    withExtensions({ "/ext/mcp.ts": [] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });
    expect(session.getActiveToolNames()).not.toContain("mcp_search");

    // A lazy MCP server connects mid-conversation (context-mode registers at
    // before_agent_start, i.e. after runAgent already installed the scope).
    registerLate("/ext/mcp.ts", "mcp_search");
    for (const l of listeners) l({ type: "turn_end" });

    expect(session.getActiveToolNames()).toContain("mcp_search");
  });

  it("a deferred tool stays inactive until activated, then survives turn_end", async () => {
    setup();
    withExtensions({ "/ext/mcp.ts": ["mcp__srv__lookup"] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    // pi's MCP registers server tools with non-declared exposure by default.
    const registry = session.getAllTools.getMockImplementation();
    session.getAllTools.mockImplementation(() =>
      (registry?.() ?? []).map((t: { name: string }) =>
        t.name === "mcp__srv__lookup" ? { ...t, exposure: "deferred" } : t,
      ),
    );

    await runAgent(ctx, "Explore", "go", { pi });
    expect(session.getActiveToolNames()).not.toContain("mcp__srv__lookup");

    // tool_search loads it mid-run; the next renarrow must not take it back.
    session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__srv__lookup"]);
    for (const l of listeners) l({ type: "turn_end" });

    expect(session.getActiveToolNames()).toContain("mcp__srv__lookup");
  });

  it("ext: admits a late tool from the selected extension but not from others", async () => {
    setup({ extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": [], "/ext/bar.ts": [] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    registerLate("/ext/foo.ts", "foo_late");
    registerLate("/ext/bar.ts", "bar_late");
    for (const l of listeners) l({ type: "turn_end" });

    const active = session.getActiveToolNames();
    expect(active).toContain("foo_late");
    // This is the case the static allowlist could never express: bar_late did
    // not exist at construction, so it could not have been denied by name.
    expect(active).not.toContain("bar_late");
  });

  it("ext:foo/bar narrowing still applies to late-registered siblings", async () => {
    setup({ extSelectors: ["ext:foo/keep_me"] });
    withExtensions({ "/ext/foo.ts": [] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    registerLate("/ext/foo.ts", "keep_me");
    registerLate("/ext/foo.ts", "drop_me");
    for (const l of listeners) l({ type: "turn_end" });

    expect(session.getActiveToolNames()).toContain("keep_me");
    expect(session.getActiveToolNames()).not.toContain("drop_me");
  });

  it("beforeToolCall blocks an out-of-scope tool and delegates otherwise", async () => {
    // Turn 1 cannot be narrowed — before_agent_start fires inside prompt() and
    // may widen the set after the turn's tools are snapshotted — so a call-time
    // guard is the only correct enforcement there.
    setup({ extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/bar.ts": ["bar_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    await expect(
      session.agent.beforeToolCall?.({ toolCall: { name: "bar_tool" } }),
    ).resolves.toMatchObject({ block: true });
    await expect(
      session.agent.beforeToolCall?.({ toolCall: { name: "foo_tool" } }),
    ).resolves.toBeUndefined();
  });

  it("beforeToolCall preserves a hook pi installed before us", async () => {
    setup();
    withExtensions({ "/ext/foo.ts": ["foo_tool"] });
    const { session } = createSession("OK");
    const prior = vi.fn(async () => undefined);
    session.agent.beforeToolCall = prior;
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });
    await session.agent.beforeToolCall?.({ toolCall: { name: "foo_tool" } });

    expect(prior).toHaveBeenCalledTimes(1);
  });

  it("scope outlives runAgent so resumed turns stay narrowed", async () => {
    // runAgent tears down its own turn subscription in `finally`; the scope
    // hooks must NOT be torn down with it, or resume/steer would drift.
    setup({ extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": [], "/ext/bar.ts": [] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });
    await resumeAgent(session as any, "keep going", { type: "Explore" });

    registerLate("/ext/foo.ts", "foo_late");
    registerLate("/ext/bar.ts", "bar_late");
    for (const l of listeners) l({ type: "turn_end" });

    expect(session.getActiveToolNames()).toContain("foo_late");
    expect(session.getActiveToolNames()).not.toContain("bar_late");
    await expect(
      session.agent.beforeToolCall?.({ toolCall: { name: "bar_late" } }),
    ).resolves.toMatchObject({ block: true });
  });

  it("isolated keeps the static allowlist — no live scoping installed", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read"]);
    withExtensions({ "/ext/foo.ts": ["foo_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, isolated: true });

    // A hard registry gate is the right boundary here: nothing can register
    // asynchronously, so there is no active-set narrowing to maintain.
    expect(createAgentSession.mock.calls[0][0].tools).toEqual(["read"]);
    expect(session.setActiveToolsByName).not.toHaveBeenCalled();
    expect(session.agent.beforeToolCall).toBeUndefined();
  });
});

// ─── bare `mcp__` entries in tools: (Claude Code style) ─────────────────
// Claude Code lists MCP tools as bare `mcp__<server>__<tool>`. As in pi's own
// `--tools`, such an entry narrows MCP tools to the matching ones and leaves every
// other extension tool to the usual rules. The mock registry declares every tool
// `direct`, so the active set after runAgent is exactly the agent's scope.
describe("agent-runner bare mcp__ entries in tools:", () => {
  function setup(o: { mcpToolPatterns?: string[]; extSelectors?: string[]; disallowedTools?: string[] } = {}) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, ...o }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read"]);
  }

  async function activeAfterRun(): Promise<string[]> {
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    await runAgent(ctx, "Explore", "go", { pi });
    return session.getActiveToolNames();
  }

  it("keeps only the named MCP tool and leaves non-MCP extension tools alone", async () => {
    setup({ mcpToolPatterns: ["mcp__srv__keep"] });
    withExtensions({ "/ext/mcp.ts": ["mcp__srv__keep", "mcp__srv__drop"], "/ext/other.ts": ["other_tool"] });

    const active = await activeAfterRun();

    expect(active).toContain("mcp__srv__keep");
    expect(active).not.toContain("mcp__srv__drop");
    expect(active).toContain("other_tool");
  });

  it("matches `*` patterns, as pi's --tools does", async () => {
    setup({ mcpToolPatterns: ["mcp__srv__*"] });
    withExtensions({ "/ext/mcp.ts": ["mcp__srv__a", "mcp__srv__b", "mcp__other__c"] });

    const active = await activeAfterRun();

    expect(active).toEqual(expect.arrayContaining(["mcp__srv__a", "mcp__srv__b"]));
    expect(active).not.toContain("mcp__other__c");
  });

  it("admits the named MCP tool and its codemode/tool_search bridges through the ext: opt-in", async () => {
    // An ext: selector for another extension flips extension tools to an
    // allowlist; the bare mcp__ entry and the bridges that reach it must survive.
    setup({ mcpToolPatterns: ["mcp__srv__keep"], extSelectors: ["ext:foo"] });
    withExtensions({
      "/ext/foo.ts": ["foo_tool"],
      "/ext/mcp.ts": ["mcp__srv__keep", "mcp__srv__drop"],
      "/ext/bridges.ts": ["codemode", "tool_search", "bridge_sibling"],
    });

    const active = await activeAfterRun();

    expect(active).toEqual(expect.arrayContaining(["foo_tool", "mcp__srv__keep", "codemode", "tool_search"]));
    expect(active).not.toContain("mcp__srv__drop");
    expect(active).not.toContain("bridge_sibling"); // the opt-in still applies to everything else
  });

  it("narrows MCP tools that register after spawn, as pi's MCP does once its servers connect", async () => {
    setup({ mcpToolPatterns: ["mcp__srv__keep"] });
    withExtensions({ "/ext/mcp.ts": [] });
    const { session, listeners } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const mcp = loaderExtensionsRef.current.extensions.find((e) => e.path === "/ext/mcp.ts")!;
    mcp.tools.set("mcp__srv__keep", {});
    mcp.tools.set("mcp__srv__drop", {});
    for (const l of listeners) l({ type: "turn_end" });

    expect(session.getActiveToolNames()).toContain("mcp__srv__keep");
    expect(session.getActiveToolNames()).not.toContain("mcp__srv__drop");
    // codemode reaches MCP tools without activating them, so the call gate must agree.
    await expect(
      session.agent.beforeToolCall?.({ toolCall: { name: "mcp__srv__drop" } }),
    ).resolves.toMatchObject({ block: true });
    await expect(
      session.agent.beforeToolCall?.({ toolCall: { name: "mcp__srv__keep" } }),
    ).resolves.toBeUndefined();
  });

  it("disallowed_tools wins over a bridge and a named MCP tool", async () => {
    setup({
      mcpToolPatterns: ["mcp__srv__keep"],
      extSelectors: ["ext:foo"],
      disallowedTools: ["codemode", "mcp__srv__keep"],
    });
    withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/mcp.ts": ["mcp__srv__keep", "codemode", "tool_search"] });

    const active = await activeAfterRun();

    expect(active).not.toContain("codemode");
    expect(active).not.toContain("mcp__srv__keep");
    expect(active).toContain("tool_search");
  });

  it("warns when mcp__ entries cannot be honoured because extensions are off", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, mcpToolPatterns: ["mcp__srv__keep"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read"]);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const errors = onToolActivity.mock.calls
      .map((c) => c[0]?.toolName)
      .filter((n): n is string => typeof n === "string" && n.startsWith("tools-error:"));
    expect(errors).toEqual([expect.stringContaining("mcp__srv__keep")]);
  });
});

// ─── extensions: string[] as a loader-level extension filter ────────────
// An array entry is a bare name (filters default-discovered extensions),
// a path (loads that extension fresh), or "*" (keep all defaults).
// Filtering happens at the loader via additionalExtensionPaths +
// extensionsOverride — excluded extensions never bind handlers or register
// tools.

describe("extensionCanonicalName", () => {
  it("strips .ts/.js from a single-file extension basename", () => {
    expect(extensionCanonicalName("/x/foo.ts")).toBe("foo");
    expect(extensionCanonicalName("/x/foo.js")).toBe("foo");
  });
  it("uses the parent directory name for index.{ts,js} extensions", () => {
    expect(extensionCanonicalName("/x/foo/index.ts")).toBe("foo");
    expect(extensionCanonicalName("/x/foo/index.js")).toBe("foo");
  });
  it("lowercases the result for case-insensitive matching", () => {
    expect(extensionCanonicalName("/x/MCP.ts")).toBe("mcp");
    expect(extensionCanonicalName("/x/MyExt.js")).toBe("myext");
    expect(extensionCanonicalName("/x/Foo/index.ts")).toBe("foo");
  });
});

describe("extensionCanonicalNames (#143 — package short name alias)", () => {
  const tmpDirs: string[] = [];
  function pkgDir(name: string, piExtensions: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "subagents-pkg-"));
    tmpDirs.push(dir);
    const manifest: Record<string, unknown> = { name };
    if (piExtensions !== undefined) manifest.pi = { extensions: piExtensions };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "index.ts"), "export default () => {};");
    return dir;
  }
  afterEach(() => {
    while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  it("aliases a package-declared index.ts entry to the unscoped, lowercased package name", () => {
    // Without this, `pi.extensions: ["./src/index.ts"]` only ever matches as "src".
    const dir = pkgDir("@tintinweb/Pi-Subagents", ["./src/index.ts"]);
    expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src", "pi-subagents"]);
  });

  it("aliases a directory-style entry to the package name even though pi registers dist/index.js", () => {
    // A manifest may name a directory (`pi.extensions: ["./dist"]`); pi resolves
    // it to `dist/index.js` when registering, so an exact-equality check never
    // fires and the package alias is lost — `ext:<pkg>` silently matches nothing
    // and the path-derived fallback (`ext:dist`) breaks on a folder rename.
    const dir = pkgDir("pi-web-access", ["./dist"]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "export default () => {};");
    expect(extensionCanonicalNames(join(dir, "dist", "index.js"))).toEqual(["dist", "pi-web-access"]);
  });

  it("a directory-style entry lends its alias to every file inside that directory", () => {
    // The directory arm matches by path prefix, so a sibling loaded by its own
    // path answers to the same package alias — it lives under the package's
    // declared directory either way. A file outside the declaration gets no
    // alias, and the separator in the prefix test keeps a longer sibling
    // directory name (`dist-v2`) from matching the `./dist` declaration.
    const dir = pkgDir("@scope/dir-pkg", ["./dist"]);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "export default () => {};");
    writeFileSync(join(dir, "dist", "other.js"), "export default () => {};");
    expect(extensionCanonicalNames(join(dir, "dist", "index.js"))).toEqual(["dist", "dir-pkg"]);
    expect(extensionCanonicalNames(join(dir, "dist", "other.js"))).toEqual(["other", "dir-pkg"]);
    writeFileSync(join(dir, "root-level.ts"), "export default () => {};");
    expect(extensionCanonicalNames(join(dir, "root-level.ts"))).toEqual(["root-level"]);
    mkdirSync(join(dir, "dist-v2"));
    writeFileSync(join(dir, "dist-v2", "index.js"), "export default () => {};");
    expect(extensionCanonicalNames(join(dir, "dist-v2", "index.js"))).toEqual(["dist-v2"]);
  });

  it("adds no alias for a loose file with no enclosing package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagents-loose-"));
    tmpDirs.push(dir);
    writeFileSync(join(dir, "foo.ts"), "export default () => {};");
    expect(extensionCanonicalNames(join(dir, "foo.ts"))).toEqual(["foo"]);
  });

  it("adds no alias when the nearest manifest does not declare this entry", () => {
    // The package.json is a real pi package but lists a *different* entry — so a
    // co-located file (e.g. our own test fixtures under this repo) is not falsely
    // stamped with the package name.
    const dir = pkgDir("@scope/other-ext", ["./src/other.ts"]);
    expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src"]);
  });

  it("adds no alias when the nearest package.json has no pi manifest", () => {
    const dir = pkgDir("just-a-project", undefined);
    expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src"]);
  });

  it("does not climb past a node_modules boundary into a consumer's manifest", () => {
    // A consumer that *declares* a dependency's entry must not lend its name to
    // that dependency: the walk stops at node_modules before reading it.
    const root = mkdtempSync(join(tmpdir(), "subagents-consumer-"));
    tmpDirs.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "consumer", pi: { extensions: ["./node_modules/inner-ext/index.ts"] } }),
    );
    const inner = join(root, "node_modules", "inner-ext");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, "index.ts"), "export default () => {};");
    // Only the path-derived name — never "consumer".
    expect(extensionCanonicalNames(join(inner, "index.ts"))).toEqual(["inner-ext"]);
  });
});

describe("parseExtensionsSpec", () => {
  it("classifies bare entries as names", () => {
    const spec = parseExtensionsSpec(["mcp", "logger"], "/work");
    expect(spec.names).toEqual(new Set(["mcp", "logger"]));
    expect(spec.paths).toEqual([]);
    expect(spec.wildcard).toBe(false);
  });
  it("treats '*' as the wildcard", () => {
    const spec = parseExtensionsSpec(["*"], "/work");
    expect(spec.wildcard).toBe(true);
    expect(spec.names.size).toBe(0);
    expect(spec.paths).toEqual([]);
  });
  it("resolves a relative path against cwd and adds its canonical name", () => {
    const spec = parseExtensionsSpec(["./rel/foo.ts"], "/work");
    expect(spec.paths).toEqual([resolve("/work", "rel/foo.ts")]);
    expect(spec.names).toEqual(new Set(["foo"]));
  });
  it("keeps an absolute path as-is", () => {
    const spec = parseExtensionsSpec(["/abs/bar.ts"], "/work");
    expect(spec.paths).toEqual(["/abs/bar.ts"]);
    expect(spec.names).toEqual(new Set(["bar"]));
  });
  it("expands a leading ~ to the home directory", () => {
    const spec = parseExtensionsSpec(["~/ext/baz.ts"], "/work");
    expect(spec.paths[0]).toBe(`${homedir()}/ext/baz.ts`);
    expect(spec.names).toEqual(new Set(["baz"]));
  });
  it("composes wildcard, names, and paths", () => {
    const spec = parseExtensionsSpec(["*", "mcp", "/abs/foo.ts"], "/work");
    expect(spec.wildcard).toBe(true);
    expect(spec.names).toEqual(new Set(["mcp", "foo"]));
    expect(spec.paths).toEqual(["/abs/foo.ts"]);
  });
  it("lowercases bare-name entries — extension names match case-insensitively", () => {
    const spec = parseExtensionsSpec(["Mcp", "LOGGER"], "/work");
    expect(spec.names).toEqual(new Set(["mcp", "logger"]));
  });
  it("ignores empty entries (defensive — upstream parsers already strip them)", () => {
    const spec = parseExtensionsSpec(["", "mcp", ""], "/work");
    expect(spec.names).toEqual(new Set(["mcp"]));
    expect(spec.wildcard).toBe(false);
  });
});

describe("agent-runner extension allowlist", () => {
  function setupArrayAgent(extensions: string[]) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
  }

  it("['*'] short-circuits — no extensionsOverride, behaves like extensions: true", async () => {
    setupArrayAgent(["*"]);
    withExtensions({ "/ext/a.ts": ["tool_a"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const opts = lastLoaderOpts();
    expect(opts.extensionsOverride).toBeUndefined();
    expect(opts.additionalExtensionPaths).toBeUndefined();
    expect(lastToolsPassed()).toContain("tool_a");
  });

  it("['mcp'] keeps only the mcp-named extension, drops others", async () => {
    setupArrayAgent(["mcp"]);
    withExtensions({
      "/ext/mcp.ts": ["mcp", "mcp_call"],
      "/ext/other.ts": ["other_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("mcp");
    expect(tools).toContain("mcp_call");
    expect(tools).not.toContain("other_tool");
  });

  it("['builtin:mcp'] keeps pi's built-in MCP and drops the other built-ins", async () => {
    setupArrayAgent(["builtin:mcp"]);
    withExtensions({
      "builtin:mcp": ["mcp_builtin_tool"],
      "builtin:codemode": ["codemode"],
      "/ext/mcp.ts": ["mcp_ext_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const tools = lastToolsPassed();
    expect(tools).toContain("mcp_builtin_tool");
    expect(tools).not.toContain("codemode");
    expect(tools).not.toContain("mcp_ext_tool");
    expect(onToolActivity.mock.calls.map((c) => c[0]?.toolName).filter((n) => n?.startsWith("extension-error:"))).toEqual([]);
  });

  it("matches a package-installed extension by its package short name, not just its src dir (#143)", async () => {
    // A package whose entry is `src/index.ts` canonicalizes to "src"; a child
    // agent must still be able to allowlist it by the package name.
    const dir = mkdtempSync(join(tmpdir(), "subagents-match-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "@tintinweb/pi-subagents", pi: { extensions: ["./src/index.ts"] } }),
      );
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "index.ts"), "export default () => {};");
      const entry = join(dir, "src", "index.ts");

      setupArrayAgent(["pi-subagents"]);
      withExtensions({ [entry]: ["pkg_tool"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });

      await runAgent(ctx, "Explore", "go", { pi });

      // Before the fix keepNames={pi-subagents} but the extension only answered
      // to "src", so it was filtered out and pkg_tool never reached the allowlist.
      expect(lastToolsPassed()).toContain("pkg_tool");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an absolute path is added to additionalExtensionPaths and its extension survives", async () => {
    setupArrayAgent(["/abs/foo.ts"]);
    // Pre-register the path so the mock loader treats it as a successful load.
    withExtensions({ "/abs/foo.ts": ["foo_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(lastLoaderOpts().additionalExtensionPaths).toEqual(["/abs/foo.ts"]);
    expect(lastToolsPassed()).toContain("foo_tool");
  });

  it("['*', path] keeps all defaults plus the extra path", async () => {
    setupArrayAgent(["*", "/abs/foo.ts"]);
    withExtensions({
      "/ext/default.ts": ["default_tool"],
      "/abs/foo.ts": ["foo_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("default_tool");
    expect(tools).toContain("foo_tool");
  });

  it("['mcp', path] keeps exactly those two, drops other defaults (no wildcard)", async () => {
    // Changelog: `["mcp", "/abs/foo.ts"]` is *just* those two. Distinct from
    // `['*', path]` (all defaults + path) and `['mcp']` (name only).
    setupArrayAgent(["mcp", "/abs/foo.ts"]);
    withExtensions({
      "/ext/mcp.ts": ["mcp_tool"],
      "/abs/foo.ts": ["foo_tool"],
      "/ext/other.ts": ["other_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const opts = lastLoaderOpts();
    expect(opts.additionalExtensionPaths).toEqual(["/abs/foo.ts"]);
    // No "*" → the loader override is in force (narrowing, not load-all).
    expect(opts.extensionsOverride).toBeDefined();
    const tools = lastToolsPassed();
    expect(tools).toContain("mcp_tool");
    expect(tools).toContain("foo_tool");
    expect(tools).not.toContain("other_tool");
  });

  it("disallowedTools still applies to tools from an allowlisted extension", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: ["mcp"] }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: ["mcp"], disallowedTools: ["mcp"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("mcp");
    expect(tools).toContain("mcp_call");
  });

  it("warns but proceeds when a bare name matches no loaded extension", async () => {
    setupArrayAgent(["mcp", "typo"]);
    withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(result.responseText).toBe("OK");
    expect(onToolActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: expect.stringContaining('extension-error:extension "typo"'),
      }),
    );
  });

  it("warns but proceeds when a path entry fails to load", async () => {
    setupArrayAgent(["/abs/missing.ts"]);
    // Not pre-registered → the mock loader records a load error; the path's
    // canonical name ("missing") is what the unmatched-name check reports.
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(result.responseText).toBe("OK");
    expect(onToolActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: expect.stringContaining('extension-error:extension "missing"'),
      }),
    );
  });

  it("matches `extensions: [Mcp]` against `mcp.ts` (case-insensitive)", async () => {
    setupArrayAgent(["Mcp"]);
    withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    // No extension-error warning — the name resolved.
    const errorCalls = onToolActivity.mock.calls.filter((c) =>
      typeof c[0]?.toolName === "string" && c[0].toolName.startsWith("extension-error:"),
    );
    expect(errorCalls).toEqual([]);
    expect(lastToolsPassed()).toContain("mcp_tool");
  });
});

// ─── exclude_extensions: denylist (#94) ──────────────────────────────────
describe("agent-runner exclude_extensions", () => {
  function setupAgent(overrides: Record<string, unknown>) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig(overrides));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig(overrides));
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
  }
  function extensionErrors(onToolActivity: ReturnType<typeof vi.fn>): string[] {
    return onToolActivity.mock.calls
      .map((c) => c[0]?.toolName)
      .filter((n): n is string => typeof n === "string" && n.startsWith("extension-error:"));
  }

  it("extensions: true + exclude — override installed, excluded tools dropped, others kept", async () => {
    setupAgent({ extensions: true, excludeExtensions: ["notify"] });
    withExtensions({
      "/ext/notify.ts": ["notify_send"],
      "/ext/mcp.ts": ["mcp_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastLoaderOpts().extensionsOverride).toBeDefined();
    const tools = lastToolsPassed();
    expect(tools).not.toContain("notify_send");
    expect(tools).toContain("mcp_tool");
    expect(extensionErrors(onToolActivity)).toEqual([]);
  });

  it("extensions: true + exclude builtin:mcp — pi's built-in MCP is dropped, no typo warning", async () => {
    setupAgent({ extensions: true, excludeExtensions: ["builtin:mcp"] });
    withExtensions({
      "builtin:mcp": ["mcp_builtin_tool"],
      "builtin:codemode": ["codemode"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("mcp_builtin_tool");
    expect(tools).toContain("codemode");
    expect(extensionErrors(onToolActivity)).toEqual([]);
  });

  it("['*'] + exclude — wildcard no longer short-circuits, exclusion applies", async () => {
    setupAgent({ extensions: ["*"], excludeExtensions: ["notify"] });
    withExtensions({
      "/ext/notify.ts": ["notify_send"],
      "/ext/mcp.ts": ["mcp_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(lastLoaderOpts().extensionsOverride).toBeDefined();
    const tools = lastToolsPassed();
    expect(tools).not.toContain("notify_send");
    expect(tools).toContain("mcp_tool");
  });

  it("allowlist + exclude of a listed name — subtracted, 'in both' warning fires", async () => {
    setupAgent({ extensions: ["mcp", "other"], excludeExtensions: ["other"] });
    withExtensions({
      "/ext/mcp.ts": ["mcp_tool"],
      "/ext/other.ts": ["other_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const tools = lastToolsPassed();
    expect(tools).toContain("mcp_tool");
    expect(tools).not.toContain("other_tool");
    expect(extensionErrors(onToolActivity)).toEqual([
      expect.stringContaining('in both extensions: and exclude_extensions:'),
    ]);
  });

  it("exclude typo — warning fires, all extensions still load", async () => {
    setupAgent({ extensions: true, excludeExtensions: ["nope"] });
    withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastToolsPassed()).toContain("mcp_tool");
    expect(extensionErrors(onToolActivity)).toEqual([
      expect.stringContaining('exclude_extensions: "nope"'),
    ]);
  });

  it("extensions: false + exclude — orphan warning, no override", async () => {
    setupAgent({ extensions: false, excludeExtensions: ["notify"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastLoaderOpts().extensionsOverride).toBeUndefined();
    expect(extensionErrors(onToolActivity)).toEqual([
      expect.stringContaining("exclude_extensions has no effect"),
    ]);
  });

  it("isolated: true + exclude — excludes nulled, no warnings", async () => {
    setupAgent({ extensions: true, excludeExtensions: ["notify"] });
    withExtensions({ "/ext/notify.ts": ["notify_send"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity, isolated: true });

    expect(lastToolsPassed()).not.toContain("notify_send");
    expect(extensionErrors(onToolActivity)).toEqual([]);
  });

  it("tools: ext:foo referencing an excluded extension — existing orphan warning fires", async () => {
    setupAgent({
      extensions: true,
      excludeExtensions: ["beta"],
      extSelectors: ["ext:beta"],
    });
    withExtensions({
      "/ext/beta.ts": ["beta_tool"],
      "/ext/mcp.ts": ["mcp_tool"],
    });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastToolsPassed()).not.toContain("beta_tool");
    expect(extensionErrors(onToolActivity)).toEqual([
      expect.stringContaining("extension-error:ext:beta"),
    ]);
  });

  it("exclude matches case-insensitively", async () => {
    setupAgent({ extensions: true, excludeExtensions: ["MCP"] });
    withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastToolsPassed()).not.toContain("mcp_tool");
    expect(extensionErrors(onToolActivity)).toEqual([]);
  });
});

// ─── unknown built-in tool names in `tools:` (#75) ──────────────────────
describe("agent-runner unknown built-in tools", () => {
  it("emits a tools-error warning for each plain entry not in BUILTIN_TOOL_NAMES", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: ["read", "reed", "grep", "edt"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "reed", "grep", "edt"]);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(result.responseText).toBe("OK");
    const errorMessages = onToolActivity.mock.calls
      .map((c) => c[0]?.toolName)
      .filter((n): n is string => typeof n === "string" && n.startsWith("tools-error:"));
    expect(errorMessages).toHaveLength(2);
    expect(errorMessages.some((m) => m.includes('"reed"'))).toBe(true);
    expect(errorMessages.some((m) => m.includes('"edt"'))).toBe(true);
  });

  it("stays quiet when all plain tool names are valid built-ins", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: ["read", "grep"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "grep"]);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const errorMessages = onToolActivity.mock.calls
      .map((c) => c[0]?.toolName)
      .filter((n): n is string => typeof n === "string" && n.startsWith("tools-error:"));
    expect(errorMessages).toEqual([]);
  });

  it("recognizes powershell as a known built-in without warning or zero-tool refusal (#505)", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: ["powershell"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["powershell"]);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const errorMessages = onToolActivity.mock.calls
      .map((c) => c[0]?.toolName)
      .filter((n): n is string => typeof n === "string" && n.startsWith("tools-error:"));
    expect(errorMessages).toEqual([]);
    expect(lastToolsPassed()).toEqual(["powershell"]);
  });
});

// ─── parent shell tool matching (#505) ───────────────────────────────────
describe("agent-runner powershell host shell matching", () => {
  const psPi = (active: string[]) => ({ getActiveTools: () => active }) as any;

  it("replaces bash with powershell for default agents when parent has powershell without bash", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: undefined, isDefault: true }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "general-purpose", "go", { pi: psPi(["read", "powershell", "edit", "write"]) });

    expect(lastToolsPassed()).toContain("powershell");
    expect(lastToolsPassed()).not.toContain("bash");
  });

  it("replaces bash with powershell for Explore in dynamic mode and excludes bash", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: true, builtinToolNames: ["read", "bash", "grep", "find", "ls"], isDefault: true }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "bash", "grep", "find", "ls"]);
    withExtensions({ "/ext/mcp.ts": ["mcp"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi: psPi(["read", "powershell", "edit", "write"]) });

    const opts = createAgentSession.mock.calls[0][0];
    expect(opts.excludeTools).toContain("bash");
    expect(opts.excludeTools).not.toContain("powershell");
    const activated = new Set(session.setActiveToolsByName.mock.calls[0][0]);
    expect(activated.has("powershell")).toBe(true);
    expect(activated.has("bash")).toBe(false);
  });

  it.each<[string, string[]]>([
    ["parent has bash only", ["read", "bash", "edit", "write"]],
    ["parent has both bash and powershell", ["read", "bash", "powershell", "edit", "write"]],
    ["parent has neither shell tool", ["read", "grep"]],
  ])("keeps bash when %s", async (_, active) => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: undefined, isDefault: true }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "general-purpose", "go", { pi: psPi(active) });

    expect(lastToolsPassed()).toContain("bash");
    expect(lastToolsPassed()).not.toContain("powershell");
  });

  it("does not substitute powershell when bash is explicitly disallowed", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: undefined, isDefault: true, disallowedTools: ["bash"] }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "general-purpose", "go", { pi: psPi(["read", "powershell", "edit", "write"]) });

    expect(lastToolsPassed()).not.toContain("bash");
    expect(lastToolsPassed()).not.toContain("powershell");
  });

  it("does not rewrite an explicit bash entry on a custom agent", async () => {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({ extensions: false, builtinToolNames: ["read", "bash"], isDefault: undefined }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "bash"]);
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "custom", "go", { pi: psPi(["read", "powershell", "edit", "write"]) });

    expect(lastToolsPassed()).toEqual(["read", "bash"]);
  });
});

// ─── zero-tool spawns (#396) ────────────────────────────────────────────
// Claude Code refuses an agent whose `tools:` list resolved to nothing, rather than
// start one that can only narrate tool calls. pi registers extension tools after
// spawn, so the refusal judges extension tools by what loaded.
describe("agent-runner zero-tool spawns", () => {
  function setup(agent: Record<string, unknown>, extensions = false) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions, ...agent }));
    vi.mocked(getToolNamesForType).mockReturnValueOnce((agent.builtinToolNames as string[] | undefined) ?? BUILTINS_7);
    createAgentSession.mockClear();
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
  }
  const run = (extra: Partial<RunOptions> = {}) => runAgent(ctx, "Explore", "go", { pi, ...extra });

  it("refuses when every entry is unknown and extensions are off", async () => {
    setup({ builtinToolNames: ["Foo", "Bar"] });

    await expect(run()).rejects.toThrow(
      "Agent 'Explore' would be spawned with zero tools — refusing. Its tools list resolved to nothing: " +
        "unrecognized [Foo, Bar]. Fix the agent's tools frontmatter or pass a different subagent_type.",
    );
    expect(createAgentSession).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["isolated", { builtinToolNames: ["Foo"], isolated: true }, true],
    ["no extension loaded", { builtinToolNames: ["Foo"] }, true],
    ["the only valid built-in denied", { builtinToolNames: ["Foo", "read"], disallowedTools: ["read"] }, false],
  ])("refuses: %s", async (_, agent, extensions) => {
    setup(agent, extensions);

    await expect(run()).rejects.toThrow("resolved to nothing: unrecognized [Foo].");
  });

  it("refuses when only the extension's own scope gate loaded", async () => {
    setup({ builtinToolNames: ["Foo"] }, true);
    withExtensions({ "<inline:pi-subagents-scope>": [] });

    await expect(run()).rejects.toThrow("resolved to nothing: unrecognized [Foo].");
  });

  it("refuses an ext:-only agent whose extensions are not loaded", async () => {
    setup({ builtinToolNames: [], extSelectors: ["ext:foo"] }, true);
    withExtensions({ "/ext/bar.ts": ["bar_tool"] });

    await expect(run()).rejects.toThrow(
      "resolved to nothing: recognized but matched no tools in this session [ext:foo].",
    );
  });

  it.each<[string, Record<string, unknown>, boolean, Record<string, string[]>, Partial<RunOptions>]>([
    ["no tools: line, extensions off", { builtinToolNames: undefined }, false, {}, {}],
    ["no tools: line, extensions on", { builtinToolNames: undefined }, true, {}, {}],
    ["tools: *", { builtinToolNames: BUILTINS_7 }, false, {}, {}],
    ["tools: none", { builtinToolNames: [] }, false, {}, {}],
    ["an unknown name next to a valid one", { builtinToolNames: ["Foo", "read"] }, false, {}, {}],
    ["an unknown name with extension tools loaded", { builtinToolNames: ["Foo"] }, true, { "/ext/bar.ts": ["bar_tool"] }, {}],
    [
      "an unknown name with an injected StructuredOutput",
      { builtinToolNames: ["Foo"] },
      false,
      {},
      { structuredOutput: { schema: { type: "object" }, check: () => true } as RunOptions["structuredOutput"] },
    ],
    [
      "an unknown name next to ext:foo with foo loaded",
      { builtinToolNames: ["Foo"], extSelectors: ["ext:foo", "ext:gone"] },
      true,
      { "/ext/foo.ts": ["foo_tool"] },
      {},
    ],
    [
      "an mcp__ entry next to an ext: entry that matched nothing",
      { builtinToolNames: [], extSelectors: ["ext:foo"], mcpToolPatterns: ["mcp__s__t"] },
      true,
      { "/ext/mcp.ts": ["codemode"] },
      {},
    ],
  ])("starts: %s", async (_, agent, extensions, loaded, extra) => {
    setup(agent, extensions);
    withExtensions(loaded);

    await run(extra).catch((err: Error) => expect(err.message).not.toContain("zero tools"));
    expect(createAgentSession).toHaveBeenCalled();
  });
});

// ─── ext: tool selectors in `tools:` (opt-in flip) ──────────────────────
describe("parseExtSelectors", () => {
  it("bare ext:foo → name only, no narrowing", () => {
    const { extNames, narrowing } = parseExtSelectors(["ext:foo"]);
    expect(extNames).toEqual(new Set(["foo"]));
    expect(narrowing.size).toBe(0);
  });
  it("ext:foo/bar → name plus a narrowing entry", () => {
    const { extNames, narrowing } = parseExtSelectors(["ext:foo/bar"]);
    expect(extNames).toEqual(new Set(["foo"]));
    expect(narrowing.get("foo")).toEqual(new Set(["bar"]));
  });
  it("multiple ext:foo/* entries union", () => {
    expect(parseExtSelectors(["ext:foo/a", "ext:foo/b"]).narrowing.get("foo")).toEqual(
      new Set(["a", "b"]),
    );
  });
  it("ext:foo + ext:foo/bar → narrowing wins", () => {
    const { narrowing } = parseExtSelectors(["ext:foo", "ext:foo/bar"]);
    expect(narrowing.get("foo")).toEqual(new Set(["bar"]));
  });
  it("splits on the first / so tool names may contain /", () => {
    expect(parseExtSelectors(["ext:foo/bar/baz"]).narrowing.get("foo")).toEqual(
      new Set(["bar/baz"]),
    );
  });
  it("skips empty name and empty tool halves", () => {
    const { extNames, narrowing } = parseExtSelectors(["ext:", "ext:foo/"]);
    expect(extNames).toEqual(new Set(["foo"]));
    expect(narrowing.size).toBe(0);
  });
  it("lowercases the extension name but preserves tool-name case", () => {
    // The extension half matches the loader's canonical name (also lowercased);
    // the tool half is matched against pi-mono's registered identifiers, which
    // are case-sensitive.
    const { extNames, narrowing } = parseExtSelectors(["ext:Mcp/SomeTool", "ext:FOO"]);
    expect(extNames).toEqual(new Set(["mcp", "foo"]));
    expect(narrowing.get("mcp")).toEqual(new Set(["SomeTool"]));
  });
});

describe("agent-runner ext: tool selectors", () => {
  function setupExtAgent(o: {
    extensions: boolean | string[];
    builtinToolNames: string[];
    extSelectors?: string[];
    disallowedTools?: string[];
    isolated?: boolean;
  }) {
    vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: o.extensions }));
    vi.mocked(getAgentConfig).mockReturnValueOnce(
      makeAgentConfig({
        extensions: o.extensions,
        extSelectors: o.extSelectors,
        disallowedTools: o.disallowedTools,
        isolated: o.isolated,
      }),
    );
    vi.mocked(getToolNamesForType).mockReturnValueOnce(o.builtinToolNames);
  }

  it("any ext: entry flips extension tools to an allowlist — non-selected extensions muted", async () => {
    // `tools: ext:foo` → zero built-ins, opt-in flip active.
    setupExtAgent({ extensions: true, builtinToolNames: [], extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("foo_tool");
    expect(tools).not.toContain("other_tool"); // loaded but muted
    expect(tools).not.toContain("read"); // tools: ext:foo → no built-ins
    // both extensions still load — no loader override needed under extensions: true
    expect(lastLoaderOpts().extensionsOverride).toBeUndefined();
  });

  it("'*' alongside ext: keeps all built-ins while the flip still applies", async () => {
    // `tools: *, ext:foo` → all built-ins, opt-in flip active.
    setupExtAgent({ extensions: true, builtinToolNames: BUILTINS_7, extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    for (const b of BUILTINS_7) expect(tools).toContain(b);
    expect(tools).toContain("foo_tool");
    expect(tools).not.toContain("other_tool");
  });

  it("ext:foo/bar narrows foo to a single tool", async () => {
    setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo/bar"] });
    withExtensions({ "/ext/foo.ts": ["bar", "baz"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("read");
    expect(tools).toContain("bar");
    expect(tools).not.toContain("baz");
  });

  it("ext:foo is orphaned when extensions: false — no extension loads, warning fires", async () => {
    // `extensions:` is the sole loading authority. `ext:` selectors can only narrow
    // within the loaded set; they cannot pull an excluded extension back in.
    setupExtAgent({ extensions: false, builtinToolNames: ["read"], extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastLoaderOpts().noExtensions).toBe(true);
    const tools = lastToolsPassed();
    expect(tools).toEqual(["read"]);
    expect(tools).not.toContain("foo_tool");
    expect(onToolActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: expect.stringContaining('extension-error:ext:foo'),
      }),
    );
  });

  it("ext: cannot pull an extension that `extensions: [...]` excludes — warns, no surfacing", async () => {
    // extensions: [a] loads only a. ext:foo references foo, which isn't loaded;
    // the opt-in flip still mutes a (it isn't named in ext:), so the agent gets
    // zero extension tools and a warning fires. `read` keeps it spawnable: with no
    // tool at all it would be refused (see "agent-runner zero-tool spawns").
    setupExtAgent({ extensions: ["a"], builtinToolNames: ["read"], extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/a.ts": ["a_tool"], "/ext/foo.ts": ["foo_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    const tools = lastToolsPassed();
    expect(tools).not.toContain("foo_tool"); // foo never loaded
    expect(tools).not.toContain("a_tool");   // a loaded but muted by the ext: opt-in flip
    expect(onToolActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: expect.stringContaining('extension-error:ext:foo'),
      }),
    );
  });

  it("['*'] short-circuit survives ext: narrowing", async () => {
    setupExtAgent({ extensions: ["*"], builtinToolNames: ["read"], extSelectors: ["ext:foo/bar"] });
    withExtensions({ "/ext/foo.ts": ["bar", "baz"], "/ext/other.ts": ["other_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(lastLoaderOpts().extensionsOverride).toBeUndefined(); // pure-["*"] short-circuit holds
    const tools = lastToolsPassed();
    expect(tools).toContain("bar");
    expect(tools).not.toContain("baz");
    expect(tools).not.toContain("other_tool"); // flip mutes the unselected extension
  });

  it("warns but proceeds when an ext: name doesn't match any loaded extension", async () => {
    setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:ghost"] });
    withExtensions({ "/ext/real.ts": ["real_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(result.responseText).toBe("OK");
    expect(onToolActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: expect.stringContaining('extension-error:ext:ghost'),
      }),
    );
  });

  it("isolated: true ignores extSelectors — no extension tools", async () => {
    setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo"] });
    withExtensions({ "/ext/foo.ts": ["foo_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, isolated: true });

    const tools = lastToolsPassed();
    expect(tools).toContain("read");
    expect(tools).not.toContain("foo_tool");
    expect(lastLoaderOpts().noExtensions).toBe(true);
  });

  // Frontmatter is authoritative (README "Frontmatter is authoritative"): the
  // agent file's `isolated` holds on every spawn path, not only the ones that
  // resolve it before calling the runner. `@handle` mentions and RPC spawns
  // pass no `isolated` at all.
  describe("the agent file's `isolated` wins over the spawn option", () => {
    function run(fileIsolated: boolean | undefined, optionIsolated: boolean | undefined) {
      setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo"], isolated: fileIsolated });
      withExtensions({ "/ext/foo.ts": ["foo_tool"] });
      const { session } = createSession("OK");
      createAgentSession.mockResolvedValue({ session });
      return runAgent(ctx, "Explore", "go", { pi, isolated: optionIsolated });
    }

    it("isolated: true in the file applies when the spawn omits it", async () => {
      await run(true, undefined);

      expect(lastToolsPassed()).not.toContain("foo_tool");
      expect(lastLoaderOpts().noExtensions).toBe(true);
    });

    it("isolated: true in the file overrides a spawn's isolated: false", async () => {
      await run(true, false);

      expect(lastToolsPassed()).not.toContain("foo_tool");
      expect(lastLoaderOpts().noExtensions).toBe(true);
    });

    it("isolated: false in the file overrides a spawn's isolated: true", async () => {
      await run(false, true);

      expect(lastToolsPassed()).toContain("foo_tool");
      expect(lastLoaderOpts().noExtensions).toBe(false);
    });

    it("the spawn option decides when the file leaves isolated unset", async () => {
      await run(undefined, true);

      expect(lastToolsPassed()).not.toContain("foo_tool");
      expect(lastLoaderOpts().noExtensions).toBe(true);
    });
  });

  it("ext: composes with a path-loaded extension via its canonical name", async () => {
    // Changelog: `ext:` is name-only (matched by canonical name), so it composes
    // with extensions loaded by path through `extensions:`. The path "/abs/foo.ts"
    // has canonical name "foo", which `ext:foo` then surfaces — no orphan warning.
    setupExtAgent({
      extensions: ["/abs/foo.ts"],
      builtinToolNames: ["read"],
      extSelectors: ["ext:foo"],
    });
    withExtensions({ "/abs/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });
    const onToolActivity = vi.fn();

    await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

    expect(lastLoaderOpts().additionalExtensionPaths).toEqual(["/abs/foo.ts"]);
    const tools = lastToolsPassed();
    expect(tools).toContain("foo_tool"); // path-loaded ext surfaced via ext:foo
    expect(tools).toContain("read");
    expect(tools).not.toContain("other_tool"); // dropped at the loader (not in keepNames)
    // ext:foo resolved against the path's canonical name → not orphaned.
    const errorCalls = onToolActivity.mock.calls.filter(
      (c) => typeof c[0]?.toolName === "string" && c[0].toolName.startsWith("extension-error:"),
    );
    expect(errorCalls).toEqual([]);
  });

  it("ext:foo/Bar narrowing is case-sensitive on the tool half", async () => {
    // The extension half is canonicalised (lowercased); the tool half is matched
    // verbatim against pi-mono's registered identifiers, so `Bar` must not match `bar`.
    setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo/Bar"] });
    withExtensions({ "/ext/foo.ts": ["Bar", "bar"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("Bar");
    expect(tools).not.toContain("bar"); // case-sensitive: not the selected tool
  });

  it("disallowedTools removes a tool reached via an ext: selector", async () => {
    // The denylist applies uniformly to extension tools, including those surfaced
    // by the ext: opt-in flip — same construction-time `allowedTools` filter.
    setupExtAgent({
      extensions: true,
      builtinToolNames: ["read"],
      extSelectors: ["ext:foo"],
      disallowedTools: ["foo_tool"],
    });
    withExtensions({ "/ext/foo.ts": ["foo_tool", "foo_other"] });
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    const tools = lastToolsPassed();
    expect(tools).toContain("read");
    expect(tools).toContain("foo_other");
    expect(tools).not.toContain("foo_tool"); // denylisted even though ext:foo selects it
  });
});

// Subagent thinking levels inherit the spawning session's level unless the
// caller or the agent file pins one — otherwise an unset level falls through
// to pi's defaultThinkingLevel (e.g. "max") instead of matching the parent.
describe("agent-runner thinking level inheritance", () => {
  it("inherits the parent session level when neither option nor agent config sets one", async () => {
    const { session } = createSession("INHERITED");
    createAgentSession.mockResolvedValue({ session });

    await runAgent({ ...ctx, thinkingLevel: "medium" } as any, "Explore", "Say INHERITED", { pi });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      thinkingLevel: "medium",
    }));
  });

  it("prefers an explicit option over the parent session level", async () => {
    const { session } = createSession("EXPLICIT");
    createAgentSession.mockResolvedValue({ session });

    await runAgent({ ...ctx, thinkingLevel: "medium" } as any, "Explore", "Say EXPLICIT", {
      pi,
      thinkingLevel: "high",
    });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      thinkingLevel: "high",
    }));
  });

  it("prefers the agent config over the parent session level", async () => {
    const { session } = createSession("CONFIG");
    createAgentSession.mockResolvedValue({ session });
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ thinking: "low" }) as any);

    await runAgent({ ...ctx, thinkingLevel: "medium" } as any, "Explore", "Say CONFIG", { pi });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      thinkingLevel: "low",
    }));
  });

  it("omits thinkingLevel when nothing sets it, so pi applies its own default", async () => {
    const { session } = createSession("DEFAULT");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "Say DEFAULT", { pi });

    const opts = createAgentSession.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty("thinkingLevel");
  });
});

// The limit a run will enforce, resolved before the run starts. The widget's
// turn counter has to predict it for agents spawned outside the Agent tool
// (mentions, cross-extension RPC), and a second copy of the expression there
// would drift from the one runAgent enforces — so both call this.
describe("resolveEffectiveMaxTurns", () => {
  let prevDefault: number | undefined;

  beforeEach(() => {
    prevDefault = getDefaultMaxTurns();
    vi.mocked(getAgentConfig).mockReturnValue(makeAgentConfig({ maxTurns: 7 }) as any);
  });

  afterEach(() => {
    setDefaultMaxTurns(prevDefault);
    vi.mocked(getAgentConfig).mockReset();
  });

  it("prefers an explicit value over the agent's own and the project default", () => {
    setDefaultMaxTurns(20);
    expect(resolveEffectiveMaxTurns("test-agent", 3)).toBe(3);
  });

  it("falls back to the agent's own max_turns", () => {
    setDefaultMaxTurns(20);
    expect(resolveEffectiveMaxTurns("test-agent")).toBe(7);
  });

  it("falls back to the project default when the agent sets none", () => {
    setDefaultMaxTurns(20);
    vi.mocked(getAgentConfig).mockReturnValue(makeAgentConfig() as any);
    expect(resolveEffectiveMaxTurns("test-agent")).toBe(20);
  });

  it("is unlimited when nothing sets a limit", () => {
    setDefaultMaxTurns(undefined);
    vi.mocked(getAgentConfig).mockReturnValue(makeAgentConfig() as any);
    expect(resolveEffectiveMaxTurns("test-agent")).toBeUndefined();
  });

  it("treats an explicit 0 as unlimited rather than as 'no opinion'", () => {
    // Not the same as omitting it: 0 is how a caller says "no limit", and
    // falling through to the default would impose one it asked not to have.
    setDefaultMaxTurns(20);
    expect(resolveEffectiveMaxTurns("test-agent", 0)).toBeUndefined();
  });
});

// The soft-limit → grace → hard-abort machine (agent-runner.ts, the `turn_end`
// branch) has never executed in a test: every consumer of the `steered`/`aborted`
// flags mocks `runAgent` outright, so the flags are asserted but never produced.
// The machine is what stops a runaway subagent, so a broken latch is either an
// agent that never wraps up and never aborts, or one that aborts on turn 1.
describe("agent-runner turn limits", () => {
  let prevMax: number | undefined;
  let prevGrace: number;

  beforeEach(() => {
    prevMax = getDefaultMaxTurns();
    prevGrace = getGraceTurns();
  });

  afterEach(() => {
    // Both are module-global; leaking them would silently retune other suites.
    setDefaultMaxTurns(prevMax);
    setGraceTurns(prevGrace);
  });

  /**
   * Run an agent whose prompt fires `turns` synthetic turn_end events before it
   * produces its final message — the same events a real session emits.
   */
  async function runWithTurns(turns: number, options: Record<string, unknown> = {}) {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const { session, listeners } = createSession("OK");
    session.prompt.mockImplementation(async () => {
      for (let i = 0; i < turns; i++) {
        for (const l of [...listeners]) l({ type: "turn_end" });
      }
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });
    createAgentSession.mockResolvedValue({ session });
    const result = await runAgent(ctx, "Explore", "go", { pi, ...options });
    return { session, result };
  }

  it("does not steer or abort below the limit", async () => {
    const { session, result } = await runWithTurns(3, { maxTurns: 5 });
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
    expect(result.steered).toBe(false);
  });

  it("steers exactly once on reaching the limit, and does not abort", async () => {
    setGraceTurns(5);
    const { session, result } = await runWithTurns(5, { maxTurns: 5 });
    expect(session.steer).toHaveBeenCalledTimes(1);
    expect(session.steer.mock.calls[0][0]).toContain("turn limit");
    expect(session.abort).not.toHaveBeenCalled();
    expect(result.steered).toBe(true);
  });

  it("does not re-steer on every turn once the soft limit latched", async () => {
    // Without the latch the agent gets a wrap-up message every single turn,
    // which both burns tokens and drowns out its actual task.
    setGraceTurns(5);
    const { session } = await runWithTurns(8, { maxTurns: 5 });
    expect(session.steer).toHaveBeenCalledTimes(1);
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("hard-aborts once the grace turns are used up", async () => {
    setGraceTurns(2);
    const { session, result } = await runWithTurns(7, { maxTurns: 5 });
    expect(session.steer).toHaveBeenCalledTimes(1);
    expect(session.abort).toHaveBeenCalled();
    expect(result.aborted).toBe(true);
  });

  it("keeps running through the grace window without aborting", async () => {
    setGraceTurns(3);
    const { session, result } = await runWithTurns(7, { maxTurns: 5 });
    expect(session.abort).not.toHaveBeenCalled();
    expect(result.aborted).toBe(false);
    expect(result.steered).toBe(true);
  });

  it("treats maxTurns 0 as unlimited", async () => {
    const { session } = await runWithTurns(30, { maxTurns: 0 });
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("is unlimited when nothing configures a limit", async () => {
    setDefaultMaxTurns(undefined);
    const { session } = await runWithTurns(30);
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("falls back to the global default when the call sets no limit", async () => {
    setDefaultMaxTurns(4);
    setGraceTurns(5);
    const { session } = await runWithTurns(4);
    expect(session.steer).toHaveBeenCalledTimes(1);
  });

  it("an explicit maxTurns beats the global default", async () => {
    setDefaultMaxTurns(2);
    setGraceTurns(5);
    const { session } = await runWithTurns(4, { maxTurns: 10 });
    expect(session.steer).not.toHaveBeenCalled();
  });

  it("reports each turn to the caller's counter", async () => {
    const onTurnEnd = vi.fn();
    await runWithTurns(3, { maxTurns: 10, onTurnEnd });
    expect(onTurnEnd.mock.calls.map(c => c[0])).toEqual([1, 2, 3]);
  });

  // #368 — a resumed run is the same kind of run as the first one: the same
  // steer → grace → abort machine must bound it. resumeAgent wired only tool
  // activity, usage and compaction, so a resumed agent had no turn limit at
  // all and its widget counter never moved off turn 1.
  describe("on resume (#368)", () => {
    /** Resume a session whose prompt fires `turns` turn_end events, like runWithTurns. */
    async function resumeWithTurns(turns: number, options: Partial<Parameters<typeof resumeAgent>[2]> = {}) {
      const { session, listeners } = createSession("OK");
      session.prompt.mockImplementation(async () => {
        for (let i = 0; i < turns; i++) {
          for (const l of [...listeners]) l({ type: "turn_end" });
        }
        session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
      });
      const result = await resumeAgent(session as any, "keep going", { type: "Explore", ...options });
      return { session, result };
    }

    it("steers once on reaching the limit, and does not abort", async () => {
      setGraceTurns(5);
      const { session, result } = await resumeWithTurns(5, { maxTurns: 5 });
      expect(session.steer).toHaveBeenCalledTimes(1);
      expect(session.steer.mock.calls[0][0]).toContain("turn limit");
      expect(session.abort).not.toHaveBeenCalled();
      expect(result.steered).toBe(true);
      expect(result.aborted).toBe(false);
    });

    it("hard-aborts once the grace turns are used up", async () => {
      setGraceTurns(2);
      const { session, result } = await resumeWithTurns(7, { maxTurns: 5 });
      expect(session.steer).toHaveBeenCalledTimes(1);
      expect(session.abort).toHaveBeenCalled();
      expect(result.aborted).toBe(true);
    });

    it("does not steer or abort below the limit", async () => {
      const { session, result } = await resumeWithTurns(3, { maxTurns: 5 });
      expect(session.steer).not.toHaveBeenCalled();
      expect(session.abort).not.toHaveBeenCalled();
      expect(result.steered).toBe(false);
      expect(result.aborted).toBe(false);
    });

    it("reports each resumed turn to the caller's counter", async () => {
      const onTurnEnd = vi.fn();
      await resumeWithTurns(3, { maxTurns: 10, onTurnEnd });
      expect(onTurnEnd.mock.calls.map(c => c[0])).toEqual([1, 2, 3]);
    });
  });
});

// A parent Esc / interrupt reaches the child through options.signal. The only
// existing coverage asserts the RECORD flips to "stopped" with runAgent mocked —
// nothing checked that the signal actually reaches the session, so a child could
// be marked stopped while it keeps running and burning tokens.
describe("agent-runner abort signal forwarding", () => {
  // A signal that fired BEFORE the child was prompted. `addEventListener` never
  // fires on an already-aborted signal, and pi's `session.abort()` is a no-op
  // until a run is active — so the only way to honor it is not to prompt.
  it("does not prompt when the signal fired before session creation", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const controller = new AbortController();
    controller.abort();
    const { session } = createSession("SHOULD NOT RUN");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("resumeAgent does not prompt when its signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { session } = createSession("SHOULD NOT RUN");

    await resumeAgent(session as any, "continue", { type: "Explore", signal: controller.signal });

    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("aborts the session when the parent signal fires mid-run", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const controller = new AbortController();
    const { session } = createSession("OK");
    session.prompt.mockImplementation(async () => {
      controller.abort();
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
    });
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

    expect(session.abort).toHaveBeenCalled();
  });

  it("removes its listener once the run settles", async () => {
    // A long-lived parent signal outlives many children; a listener left behind
    // per child is a leak that also re-aborts sessions that are already gone.
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    controller.abort();
    expect(session.abort).not.toHaveBeenCalled(); // detached, so a late abort is inert
  });

  it("registers nothing when no signal is supplied", async () => {
    vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
    const { session } = createSession("OK");
    createAgentSession.mockResolvedValue({ session });

    await runAgent(ctx, "Explore", "go", { pi });

    expect(session.abort).not.toHaveBeenCalled();
  });
});

// resolveDefaultModel picks the model a subagent runs on. Every failure here is
// SILENT BY DESIGN: an unresolvable or unavailable `model:` deliberately falls
// back to the parent's model rather than erroring, because a user's frontmatter
// pin shouldn't hard-fail a spawn. That makes the availability filter untestable
// through observed behavior — a broken check just means every model-pinned agent
// quietly runs on the parent's model, costing whatever the parent costs.
//
// Exported for this (the file already exports normalizeMaxTurns/setGraceTurns
// purely for test/agent-runner-settings.test.ts).
describe("resolveDefaultModel", () => {
  const parent = { provider: "anthropic", id: "parent-model" } as any;
  const haiku = { provider: "anthropic", id: "claude-haiku-4-5" } as any;

  /** Registry whose `find` always succeeds; `getAvailable` is what varies. */
  function registry(available?: any[]) {
    return {
      find: vi.fn((provider: string, id: string) => ({ provider, id }) as any),
      getAvailable: available ? () => available : undefined,
    };
  }

  it("returns the configured model when the registry has it available", () => {
    const r = registry([haiku]);
    expect(resolveDefaultModel(parent, r, "anthropic/claude-haiku-4-5"))
      .toEqual({ provider: "anthropic", id: "claude-haiku-4-5" });
  });

  it("falls back to the parent when the model is NOT in the available set", () => {
    // The branch with teeth: without this filter the subagent is handed a model
    // the user has no credentials for, and the failure surfaces as a runtime
    // auth error from deep inside createAgentSession instead of a clean fallback.
    const r = registry([haiku]);
    expect(resolveDefaultModel(parent, r, "openai/gpt-5")).toBe(parent);
  });

  it("trusts `find` when the registry cannot enumerate availability", () => {
    // getAvailable absent → no filtering possible, so a found model is used.
    const r = registry(undefined);
    expect(resolveDefaultModel(parent, r, "anthropic/claude-haiku-4-5"))
      .toEqual({ provider: "anthropic", id: "claude-haiku-4-5" });
  });

  it("falls back to the parent when the registry cannot find the model", () => {
    const r = { find: vi.fn(() => undefined), getAvailable: undefined };
    expect(resolveDefaultModel(parent, r as any, "anthropic/nope")).toBe(parent);
  });

  it("falls back to the parent for a model string with no provider prefix", () => {
    const r = registry([haiku]);
    expect(resolveDefaultModel(parent, r, "haiku")).toBe(parent);
    expect(r.find).not.toHaveBeenCalled();
  });

  it("returns the parent model when no model is configured", () => {
    expect(resolveDefaultModel(parent, registry([haiku]), undefined)).toBe(parent);
  });

  it("returns undefined when neither a config model nor a parent model exists", () => {
    expect(resolveDefaultModel(undefined, registry([haiku]), undefined)).toBeUndefined();
  });
});
