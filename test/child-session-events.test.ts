/**
 * child-session-events.test.ts — the `subagents:child:*` announcements (#332).
 *
 * Permission extensions register a child from `session-created`, which must land
 * synchronously before the child's extensions bind, and drop it on `disposed`, which
 * must come once, when the session is actually gone. A finished agent keeps its
 * session for resume, so `disposed` belongs to removal and quit, not to the run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

type Log = string[];

/** A run whose session binds, reaches the record, and finishes. */
function runBinding(log: Log, session: any) {
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
    opts.onBeforeBind?.(session);
    log.push("bindExtensions");
    await Promise.resolve();
    opts.onSessionCreated?.(session);
    return { responseText: "done", session, aborted: false, steered: false };
  });
}

const childSession = (log: Log, sessionId: string | undefined = "child-1") =>
  ({ sessionId, subscribe: vi.fn(() => () => {}), dispose: vi.fn(() => { log.push("dispose"); }) }) as any;

const spawnCtx = (sessionId = "root-1") => ({ cwd: "/tmp", sessionManager: { getSessionId: () => sessionId } }) as any;

describe("AgentManager child-session lifecycle (#332)", () => {
  let manager: AgentManager;
  let log: Log;
  let calls: Array<[string, any]>;

  beforeEach(() => {
    vi.mocked(runAgent).mockReset();
    log = [];
    calls = [];
    manager = new AgentManager(undefined, 4, undefined, undefined, undefined, undefined, undefined,
      (event, record, ids) => { log.push(event); calls.push([event, { id: record.id, ...ids }]); });
  });

  afterEach(async () => { await manager.dispose(); });

  async function spawnAndSettle(c = spawnCtx()) {
    const id = manager.spawn({} as any, c, "general-purpose", "go", { description: "d" });
    await manager.getRecord(id)!.promise;
    return id;
  }

  it("announces before bind and after it, and holds disposed for the session's removal", async () => {
    runBinding(log, childSession(log));
    const id = await spawnAndSettle();

    expect(log).toEqual(["session-created", "bindExtensions", "bound"]);
    expect(calls[0]).toEqual(["session-created", { id, sessionId: "child-1", parentSessionId: "root-1" }]);
    expect(manager.getRecord(id)!.childSession).toEqual({ sessionId: "child-1", parentSessionId: "root-1" });
  });

  it("names the spawning context's session as the parent", async () => {
    // A nested spawn passes its parent agent's own context, so the parent is that
    // agent's session, not the main one.
    runBinding(log, childSession(log, "grandchild"));
    await spawnAndSettle(spawnCtx("child-1"));

    expect(calls[0][1]).toMatchObject({ sessionId: "grandchild", parentSessionId: "child-1" });
  });

  it("omits parentSessionId when the spawning context reports no session id", async () => {
    runBinding(log, childSession(log));
    await spawnAndSettle({ cwd: "/tmp" } as any);

    expect(calls[0][1]).toEqual({ id: expect.any(String), sessionId: "child-1" });
    expect("parentSessionId" in calls[0][1]).toBe(false);
  });

  it("emits disposed once, after the session is disposed, when the record is removed", async () => {
    runBinding(log, childSession(log));
    const id = await spawnAndSettle();

    manager.clearCompleted();
    await flush();
    manager.clearCompleted();
    await flush();

    expect(log).toEqual(["session-created", "bindExtensions", "bound", "dispose", "disposed"]);
    expect(calls.at(-1)).toEqual(["disposed", { id, sessionId: "child-1", parentSessionId: "root-1" }]);
  });

  it("emits disposed for every child before dispose() resolves", async () => {
    runBinding(log, childSession(log));
    await spawnAndSettle();

    await manager.dispose();
    log.push("dispose() resolved");

    expect(log.slice(-3)).toEqual(["dispose", "disposed", "dispose() resolved"]);
  });

  it("closes the announcement and skips bound when the bind throws", async () => {
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
      opts.onBeforeBind?.(childSession(log));
      throw new Error("bind failed");
    });
    const id = await spawnAndSettle();

    expect(log).toEqual(["session-created", "disposed"]);
    expect(manager.getRecord(id)!.childSession).toBeUndefined();
    await manager.dispose();
    expect(log).toEqual(["session-created", "disposed"]);
  });

  it("keeps the announcement when the run fails after the session reached the record", async () => {
    const session = childSession(log);
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
      opts.onBeforeBind?.(session);
      opts.onSessionCreated?.(session);
      throw new Error("prompt failed");
    });
    await spawnAndSettle();

    // The session is still on the record, so removal is what closes it.
    expect(log).toEqual(["session-created", "bound"]);
    await manager.dispose();
    expect(log).toEqual(["session-created", "bound", "dispose", "disposed"]);
  });

  /** A session whose `session_shutdown` handlers run until `release()`. */
  function slowShutdown(sessionId = "child-1") {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const session = childSession(log, sessionId);
    session.extensionRunner = { hasHandlers: () => true, emit: () => gate };
    return { session, release };
  }

  it("sends the old disposed before a reopened session's session-created", async () => {
    const old = slowShutdown();
    runBinding(log, old.session);
    const first = await spawnAndSettle();
    manager.clearCompleted();

    // Reopened while the first session is still shutting down: same session file,
    // so the same session id.
    runBinding(log, childSession(log));
    const second = await spawnAndSettle();
    old.release();
    await flush();

    expect(calls.map(([e, p]) => `${e}:${p.id}`)).toEqual([
      `session-created:${first}`, `bound:${first}`,
      `disposed:${first}`,
      `session-created:${second}`, `bound:${second}`,
    ]);
  });

  it("waits at quit for a child still shutting down after its removal", async () => {
    const old = slowShutdown();
    runBinding(log, old.session);
    await spawnAndSettle();
    manager.clearCompleted();

    let resolved = false;
    const quit = manager.dispose().then(() => { resolved = true; });
    await flush();
    expect(resolved).toBe(false);
    old.release();
    await quit;

    expect(log.slice(-2)).toEqual(["dispose", "disposed"]);
  });

  it("announces nothing for a session created after the manager shut down", async () => {
    let release!: () => void;
    const created = new Promise<void>((r) => { release = r; });
    const session = childSession(log);
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, opts: any) => {
      await created; // still creating its session when the quit lands
      opts.onBeforeBind?.(session);
      opts.onSessionCreated?.(session);
      return { responseText: "", session, aborted: true, steered: false };
    });
    const id = manager.spawn({} as any, spawnCtx(), "general-purpose", "go", { description: "d" });
    const run = manager.getRecord(id)!.promise;

    await manager.dispose();
    release();
    await run;

    expect(calls).toEqual([]);
  });

  it("emits bound even when a caller's onSessionCreated throws", async () => {
    runBinding(log, childSession(log));
    const id = manager.spawn({} as any, spawnCtx(), "general-purpose", "go", {
      description: "d",
      onSessionCreated: () => { throw new Error("hook failed"); },
    });
    await manager.getRecord(id)!.promise;

    expect(log).toEqual(["session-created", "bindExtensions", "bound"]);
  });

  it("announces nothing for a session without an id", async () => {
    runBinding(log, childSession(log, ""));
    await spawnAndSettle();
    await manager.dispose();

    expect(calls).toEqual([]);
  });
});

describe("subagents:child:* on pi.events (#332)", () => {
  let hermetic: Hermetic;

  afterEach(() => {
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    registerAgents(new Map());
    hermetic?.restore();
  });

  it("carries the convention's ids beside the agent fields, and precedes subagents:disposed on quit", async () => {
    hermetic = hermeticDir({ settings: {} });
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const log: Log = [];
    runBinding(log, childSession(log));

    await tools.get("Agent").execute(
      "tc-1",
      { prompt: "go", description: "child", subagent_type: "general-purpose", run_in_background: false },
      undefined, undefined, ctx(),
    );
    await lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx());

    const emits = vi.mocked(pi.events.emit).mock.calls as Array<[string, any]>;
    const created = emits.find(([c]) => c === "subagents:child:session-created")![1];
    expect(created).toMatchObject({ sessionId: "child-1", parentSessionId: "s1", type: "general-purpose", description: "child" });
    expect(created.id).toEqual(expect.any(String));
    const channels = emits.map(([c]) => c).filter((c) => c.startsWith("subagents:child:") || c === "subagents:disposed");
    expect(channels).toEqual([
      "subagents:child:session-created",
      "subagents:child:bound",
      "subagents:child:disposed",
      "subagents:disposed",
    ]);
  });
});
