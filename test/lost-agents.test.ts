/**
 * lost-agents.test.ts — telling the model about background agents a previous
 * session lost.
 *
 * A top-level background agent writes a `queued` record while it waits for a
 * slot and a `running` record once its session exists. If the process dies
 * before the agent settles, or the session shuts
 * down while it runs, the next session finds that record (or the shutdown's
 * `stopped` + `session_end` one) and reports the agent once, as a `stopped`
 * task notification delivered with the next user turn — what Claude Code does
 * on a plain local resume. Nothing is resumed automatically; the notice says
 * how, and `Agent({ resume })` reopens the saved session under the same id.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager } from "../src/agent-manager.js";
import { AGENT_RECORD_ENTRY_TYPE, findLostAgentEntries } from "../src/agent-record-entry.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

/** A working `pi.events`, recording what was emitted, so the RPC handlers answer. */
function eventBus() {
  const listeners = new Map<string, Set<(data: any) => void>>();
  const emitted: [string, any][] = [];
  return {
    emitted,
    on: (channel: string, handler: (data: any) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(handler);
      return () => listeners.get(channel)?.delete(handler);
    },
    emit: (channel: string, data: any) => {
      emitted.push([channel, data]);
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  };
}

/** One request/reply round trip on `channel`. */
async function rpc(bus: ReturnType<typeof eventBus>, channel: string, params: Record<string, unknown>) {
  let reply: any;
  bus.on(`${channel}:reply:r1`, (data) => { reply = data; });
  bus.emit(channel, { requestId: "r1", ...params });
  await vi.waitFor(() => expect(reply).toBeDefined());
  return reply;
}

let hermetic: Hermetic | undefined;
/** The most recently booted extension, so teardown runs even when a test throws. */
let booted: Map<string, any> | undefined;
let sessionDir: string;
/** The child's saved pi session — a real file, since a reopen checks it exists. */
let sessionFile: string;

beforeEach(() => {
  hermetic = hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: false } });
  sessionDir = mkdtempSync(join(tmpdir(), "pi-lost-agents-"));
  sessionFile = join(sessionDir, "child.jsonl");
  writeFileSync(sessionFile, "");
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
});

afterEach(async () => {
  await booted?.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  rmSync(sessionDir, { recursive: true, force: true });
});

function stubSession(file: string | undefined) {
  return { dispose: vi.fn(), messages: [], subscribe: vi.fn(() => () => {}), sessionManager: { getSessionFile: () => file } } as any;
}

/**
 * A run that creates its session and then works until it is aborted. The
 * session arrives a microtask later, as a real run's does, after the Agent tool
 * has set the transcript path on the record.
 */
function runUntilAborted(file: string | undefined) {
  vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, options: any) => {
    const session = stubSession(file);
    queueMicrotask(() => options.onSessionCreated?.(session));
    return new Promise((resolve) => {
      options.signal?.addEventListener("abort", () => resolve({ responseText: "", session, aborted: true, steered: false }));
    });
  });
}

/** A run that finishes at once. */
function settleWith(text: string, file: string | undefined) {
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
    const session = stubSession(file);
    options.onSessionCreated?.(session);
    return { responseText: text, session, aborted: false, steered: false };
  });
}

/** Boot the extension with `appendEntry` landing on `branch`, as pi's session does. */
function boot(branch: any[]) {
  const { pi, tools, lifecycle } = makePi();
  pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
  const bus = eventBus();
  pi.events = bus;
  subagentsExtension(pi);
  booted = lifecycle;
  const context = ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
  const agent = (params: Record<string, unknown>) =>
    tools.get("Agent").execute("tc", { description: "Audit the parser", subagent_type: "Explore", ...params }, undefined, undefined, context);
  const start = () => lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, context);
  // A user prompt: what `before_agent_start` adds goes out with it and lands on
  // the branch, as pi saves it at `message_end`.
  const prompt = async () => {
    const message = (await lifecycle.get("before_agent_start")?.({ type: "before_agent_start", prompt: "next", systemPromptOptions: { contextFiles: [] } }, context))?.message;
    if (message) branch.push({ type: "custom_message", ...message });
    return message;
  };
  return { pi, bus, tools, lifecycle, context, agent, start, prompt };
}

/** The process dies: no shutdown, no settle. */
function crash() {
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
}

const records = (branch: any[]) => branch.filter((e) => e.customType === AGENT_RECORD_ENTRY_TYPE).map((e) => e.data);
/** Start a background agent in a first activation and return its id. */
async function startBackground(branch: any[], file: string | undefined = sessionFile) {
  runUntilAborted(file);
  const first = boot(branch);
  const res = await first.agent({ prompt: "Audit the parser.", run_in_background: true });
  return { id: (res as any).details.agentId as string, first };
}

describe("a background agent the previous session lost", () => {
  it("leaves a running record once its session exists", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);

    expect(records(branch)).toEqual([expect.objectContaining({ id, status: "running", sessionFile })]);
  });

  it("is reported after a crash, once, with the next user turn", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    crash();

    const second = boot(branch);
    await second.start();

    const message = await second.prompt();
    expect(message).toBeDefined();
    expect(message.content).toContain(`<task-id>${id}</task-id>`);
    expect(message.content).toContain("<status>Stopped</status>");
    expect(message.content).toContain(`Background agent "Audit the parser" didn't finish before the previous session ended`);
    expect(message.content).toContain("Resume it by calling the Agent tool with `resume` set to its id");
    expect(message.details).toMatchObject({ id, status: "stopped" });
    // The row's collapsed preview is its first line: whether it can be resumed.
    expect(message.details.resultPreview.split("\n")[0]).toBe("lost when the previous session ended — resume with Agent({ resume })");
    // Not repeated once in the session, and no marker entry: the notice is the record.
    expect(await second.prompt()).toBeUndefined();
    expect(records(branch).at(-1)).toMatchObject({ id, status: "running" });
  });

  it("is reported after the session shut down while it ran", async () => {
    const branch: any[] = [];
    const { id, first } = await startBackground(branch);
    await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" });
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    // The stop reached the session here; it must still read as lost, not as the user's.
    expect(records(branch).at(-1)).toMatchObject({ id, status: "stopped", stopReason: "session_end" });

    const second = boot(branch);
    await second.start();

    expect((await second.prompt())?.content).toContain(`<task-id>${id}</task-id>`);
  });

  it("tells RPC listeners the session ended it, and answers get from its saved record", async () => {
    const branch: any[] = [];
    const { id, first } = await startBackground(branch);
    await first.start();
    await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, first.context);
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    // The shutdown's own stop, as listeners see it: not a user's.
    const failed = first.bus.emitted.find(([channel, data]) => channel === "subagents:failed" && data.id === id);
    expect(failed?.[1]).toMatchObject({ status: "stopped", stopReason: "session_end" });

    // The next session no longer holds the agent; `get` answers from the record.
    const second = boot(branch);
    await second.start();
    const reply = await rpc(second.bus, "subagents:rpc:get", { agentId: id });
    expect(reply).toMatchObject({ success: true, data: { agent: { id, status: "stopped", stopReason: "session_end", saved: true } } });
  });

  it("is not reported again when the session is reopened a second time", async () => {
    const branch: any[] = [];
    await startBackground(branch);
    crash();
    const second = boot(branch);
    await second.start();
    expect(await second.prompt()).toBeDefined();
    crash();

    const third = boot(branch);
    await third.start();

    expect(await third.prompt()).toBeUndefined();
  });

  it("says it cannot be resumed when its session file is gone", async () => {
    const branch: any[] = [];
    await startBackground(branch);
    crash();
    rmSync(sessionFile);

    const second = boot(branch);
    await second.start();

    const message = await second.prompt();
    expect(message.content).toContain("It cannot be resumed — its session is gone.");
    expect(message.content).not.toContain("Resume it by calling");
    expect(message.details.resultPreview.split("\n")[0]).toBe("lost when the previous session ended — cannot be resumed: its session is gone");
  });

  it("can be reopened with Agent({ resume }) under the same id", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    crash();
    const second = boot(branch);
    await second.start();

    settleWith("PICKED UP WHERE IT STOPPED", sessionFile);
    const res = await second.agent({ prompt: "Status report, then continue.", resume: id, run_in_background: false });

    const options = vi.mocked(runAgent).mock.lastCall![3];
    expect(options.resumeSessionFile).toBe(sessionFile);
    expect(options.agentId).toBe(id);
    expect(textOf(res)).toContain("PICKED UP WHERE IT STOPPED");
  });

  it("reads as stopped by the session ending in get_subagent_result, not as running", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    crash();

    const second = boot(branch);
    const out = textOf(
      await second.tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, second.context),
    );

    expect(out).toContain("Status: stopped (stopped when the previous session ended");
    expect(out).not.toContain("STOPPED BY THE USER");
    expect(out).not.toContain("(running)");
  });

  it("is summed up in one notice when more than 20 were lost", async () => {
    const branch: any[] = Array.from({ length: 21 }, (_, i) => ({
      type: "custom",
      customType: AGENT_RECORD_ENTRY_TYPE,
      data: { id: `agent-${i}`, type: "Explore", description: `task ${i}`, status: "running", startedAt: 0, background: true },
    }));

    const session = boot(branch);
    await session.start();

    const message = await session.prompt();
    expect(message.content).toContain("21 background agents didn't finish before the previous session ended");
    expect(message.content).toContain("<status>Stopped</status>");
    expect(message.content).toContain("agent-20: task 20");
    expect(message.content).not.toContain("<task-id>");
    // The summary still names every id in its details, so none is reported twice.
    crash();
    expect(await boot(branch).prompt()).toBeUndefined();
  });

  it("does not carry a resumed agent's previous run into its running record", async () => {
    const branch: any[] = [];
    settleWith("FIRST ANSWER", sessionFile);
    const first = boot(branch);
    const res = await first.agent({ prompt: "Audit the parser.", run_in_background: false });
    const id = (res as any).details.agentId as string;
    vi.mocked(resumeAgent).mockImplementation((_session, _prompt, options: any) =>
      new Promise((resolve) => {
        options.signal?.addEventListener("abort", () => resolve({ text: "", aborted: true, steered: false }));
      }),
    );

    await first.agent({ prompt: "Continue.", resume: id, run_in_background: true });

    const running = records(branch).at(-1);
    expect(running).toMatchObject({ id, status: "running" });
    expect(running.result).toBeUndefined();
    expect(running.completedAt).toBeUndefined();
  });

  it("points at the agent's transcript while it is still on disk", async () => {
    writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: true }));
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    const outputFile = records(branch)[0].outputFile as string;
    expect(outputFile).toMatch(new RegExp(`${id}\\.output$`));
    expect(existsSync(outputFile)).toBe(true);
    crash();

    const second = boot(branch);
    await second.start();

    const message = await second.prompt();
    expect(message.content).toContain(`<task-id>${id}</task-id>\n<output-file>${outputFile}</output-file>\n<status>`);
    expect(message.content).toContain("or check its output file for partial work, before assuming the task landed.");
    expect(message.details.outputFile).toBe(outputFile);
  });

  it("leaves the transcript out once it is gone", async () => {
    writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: true }));
    const branch: any[] = [];
    await startBackground(branch);
    rmSync(records(branch)[0].outputFile);
    crash();

    const second = boot(branch);
    await second.start();

    const message = await second.prompt();
    expect(message.content).not.toContain("<output-file>");
    expect(message.content).not.toContain("output file");
    expect(message.details.outputFile).toBeUndefined();
  });

  it("offers the transcript for partial work when the agent cannot be resumed", async () => {
    writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: true }));
    const branch: any[] = [];
    await startBackground(branch);
    crash();
    rmSync(sessionFile);

    const second = boot(branch);
    await second.start();

    const message = await second.prompt();
    expect(message.content).toContain("It cannot be resumed — its session is gone. Check its output file for partial work.");
  });

  it("is reported again when the session ended before the notice reached the model", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    crash();
    // Opened and quit without a user prompt: the notice never went out.
    const second = boot(branch);
    await second.start();
    await second.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, second.context);
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;

    const third = boot(branch);
    await third.start();

    expect((await third.prompt())?.content).toContain(`<task-id>${id}</task-id>`);
  });

  it("is not reported when it was resumed before the first prompt", async () => {
    const branch: any[] = [];
    const { id } = await startBackground(branch);
    crash();
    const second = boot(branch);
    await second.start();

    runUntilAborted(sessionFile);
    await second.agent({ prompt: "Continue.", resume: id, run_in_background: true });

    expect(await second.prompt()).toBeUndefined();
  });

  it("is reported when its earlier completion notice reached the session after a background resume", async () => {
    const branch: any[] = [];
    settleWith("FIRST ANSWER", sessionFile);
    const first = boot(branch);
    // pi saves a delivered notice in the session.
    first.pi.sendMessage.mockImplementation((message: any) => branch.push({ type: "custom_message", ...message }));
    const res = await first.agent({ prompt: "Audit the parser.", run_in_background: true });
    const id = (res as any).details.agentId as string;
    await vi.waitFor(() => expect(records(branch).at(-1)).toMatchObject({ id, status: "completed" }));
    // Resumed in the background while its completion notice is still held.
    vi.mocked(resumeAgent).mockImplementation((_session, _prompt, options: any) =>
      new Promise((resolve) => {
        options.signal?.addEventListener("abort", () => resolve({ text: "", aborted: true, steered: false }));
      }),
    );
    await first.agent({ prompt: "Continue.", resume: id, run_in_background: true });
    expect(records(branch).at(-1)).toMatchObject({ id, status: "running" });
    await vi.waitFor(() => expect(branch.at(-1)).toMatchObject({ type: "custom_message", details: { id } }));
    crash();

    const second = boot(branch);
    await second.start();

    expect((await second.prompt())?.content).toContain(`<task-id>${id}</task-id>`);
  });

  it("does not report a background agent's foreground resume the session shutdown stopped", async () => {
    const branch: any[] = [];
    settleWith("FIRST ANSWER", sessionFile);
    const first = boot(branch);
    const res = await first.agent({ prompt: "Audit the parser.", run_in_background: true });
    const id = (res as any).details.agentId as string;
    await vi.waitFor(() => expect(records(branch).at(-1)).toMatchObject({ id, status: "completed" }));
    vi.mocked(resumeAgent).mockImplementation((_session, _prompt, options: any) =>
      new Promise((resolve) => {
        options.signal?.addEventListener("abort", () => resolve({ text: "", aborted: true, steered: false }));
      }),
    );
    const resumed = first.agent({ prompt: "Continue.", resume: id, run_in_background: false });
    await vi.waitFor(() => expect(vi.mocked(resumeAgent)).toHaveBeenCalled());
    await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, first.context);
    await resumed;
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    // The shutdown's stop of the foreground resume reached the session.
    expect(records(branch).at(-1)).toMatchObject({ id, status: "stopped", stopReason: "session_end" });

    const second = boot(branch);
    await second.start();

    expect(await second.prompt()).toBeUndefined();
  });

  describe("while queued for a slot", () => {
    beforeEach(() => {
      writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, outputTranscript: false, maxConcurrent: 1 }));
    });

    /** One background agent holding the only slot, and a second one queued behind it. */
    async function queueBehindOne(branch: any[]) {
      runUntilAborted(sessionFile);
      const first = boot(branch);
      const running = await first.agent({ prompt: "Audit the parser.", run_in_background: true });
      const queued = await first.agent({ prompt: "Audit the lexer.", description: "Audit the lexer", run_in_background: true });
      expect(textOf(queued)).toMatch(/queued/i);
      return { first, runningId: (running as any).details.agentId as string, queuedId: (queued as any).details.agentId as string };
    }

    it("is reported after a crash, as never started, to be spawned again", async () => {
      const branch: any[] = [];
      const { queuedId } = await queueBehindOne(branch);
      expect(records(branch).at(-1)).toMatchObject({ id: queuedId, status: "queued", background: true });
      crash();

      const second = boot(branch);
      await second.start();

      const message = await second.prompt();
      expect(message.content).toContain(`<task-id>${queuedId}</task-id>`);
      expect(message.content).toContain("It was still queued for a slot when the previous session ended and never started, so there is nothing to resume. Spawn it again with the Agent tool if it is still needed.");
      const row = message.details.others.find((d: any) => d.id === queuedId);
      expect(row.resultPreview.split("\n")[0]).toBe("queued when the previous session ended, never started — spawn it again");
      expect(row.resultPreview).not.toContain("Resume it by calling");
    });

    it("is not reported once stopped before it started", async () => {
      const branch: any[] = [];
      const { first, queuedId } = await queueBehindOne(branch);
      await first.start();
      expect(await rpc(first.bus, "subagents:rpc:stop", { agentId: queuedId })).toMatchObject({ success: true });
      expect(records(branch).at(-1)).toMatchObject({ id: queuedId, status: "stopped" });
      crash();

      const second = boot(branch);
      await second.start();

      expect((await second.prompt())?.content).not.toContain(queuedId);
    });

    it("is reported as resumable once it started and then was lost", async () => {
      const branch: any[] = [];
      const { first, runningId, queuedId } = await queueBehindOne(branch);
      await first.start();
      await rpc(first.bus, "subagents:rpc:stop", { agentId: runningId });
      await vi.waitFor(() => expect(records(branch).at(-1)).toMatchObject({ id: queuedId, status: "running", sessionFile }));
      crash();

      const second = boot(branch);
      await second.start();

      const message = await second.prompt();
      expect(message.content).toContain(`<task-id>${queuedId}</task-id>`);
      expect(message.content).not.toContain(`<task-id>${runningId}</task-id>`);
      expect(message.content).toContain("Resume it by calling the Agent tool with `resume` set to its id");
    });

    it("reports a background resume still queued as resumable", async () => {
      const branch: any[] = [];
      settleWith("FIRST ANSWER", sessionFile);
      const first = boot(branch);
      const done = await first.agent({ prompt: "Audit the parser.", run_in_background: true });
      const id = (done as any).details.agentId as string;
      await vi.waitFor(() => expect(records(branch).at(-1)).toMatchObject({ id, status: "completed" }));
      runUntilAborted(sessionFile);
      await first.agent({ prompt: "Audit the lexer.", description: "Audit the lexer", run_in_background: true });
      await first.agent({ prompt: "Continue.", resume: id, run_in_background: true });
      expect(records(branch).at(-1)).toMatchObject({ id, status: "queued", sessionFile });
      crash();

      const second = boot(branch);
      await second.start();

      const message = await second.prompt();
      expect(message.content).toContain(`<task-id>${id}</task-id>`);
      expect(message.content).not.toContain("never started");
    });

    it("reads as stopped by the session ending in get_subagent_result", async () => {
      const branch: any[] = [];
      const { queuedId } = await queueBehindOne(branch);
      crash();

      const second = boot(branch);
      const out = textOf(
        await second.tools.get("get_subagent_result").execute("tc-read", { agent_id: queuedId }, undefined, undefined, second.context),
      );

      expect(out).toContain("Status: stopped (stopped when the previous session ended");
      expect(out).not.toContain("queued");
      await second.start();
      const reply = await rpc(second.bus, "subagents:rpc:get", { agentId: queuedId });
      expect(reply).toMatchObject({ success: true, data: { agent: { id: queuedId, status: "stopped", stopReason: "session_end", saved: true } } });
    });
  });

  it("does not report a foreground agent the session shutdown stopped as a lost background agent", async () => {
    const branch: any[] = [];
    runUntilAborted(sessionFile);
    const first = boot(branch);
    void first.agent({ prompt: "Audit the parser.", run_in_background: false });
    await vi.waitFor(() => expect(vi.mocked(runAgent)).toHaveBeenCalled());
    await first.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, first.context);
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    // The shutdown's stop of the foreground run reached the session.
    expect(records(branch).at(-1)).toMatchObject({ status: "stopped", stopReason: "session_end" });

    const second = boot(branch);
    await second.start();

    expect(await second.prompt()).toBeUndefined();
  });

  it("writes no running record for a foreground agent", async () => {
    const branch: any[] = [];
    settleWith("DONE", sessionFile);
    const session = boot(branch);

    await session.agent({ prompt: "Audit the parser.", run_in_background: false });

    expect(records(branch).map((r) => r.status)).toEqual(["completed"]);
  });
});

describe("findLostAgentEntries", () => {
  const entry = (data: Record<string, unknown>) => ({
    type: "custom",
    customType: AGENT_RECORD_ENTRY_TYPE,
    data: { type: "Explore", description: "d", startedAt: 0, background: true, ...data },
  });

  it("counts the latest entry of each id, and only a loss", () => {
    const lost = findLostAgentEntries(
      [
        entry({ id: "settled", status: "running" }),
        entry({ id: "settled", status: "completed" }),
        entry({ id: "crashed", status: "running" }),
        entry({ id: "user-stop", status: "stopped" }),
        entry({ id: "shutdown", status: "stopped", stopReason: "session_end" }),
        entry({ id: "told", status: "stopped", stopReason: "session_end" }),
        { type: "custom_message", customType: "subagent-notification", details: { id: "told", lostWork: true } },
        entry({ id: "foreground", status: "stopped", stopReason: "session_end", background: undefined }),
        entry({ id: "live", status: "running" }),
      ],
      (id) => id === "live",
    );

    expect(lost.map((e) => e.id)).toEqual(["crashed", "shutdown"]);
  });

  it("reports an agent lost again after an earlier notice about it", () => {
    const lost = findLostAgentEntries(
      [
        entry({ id: "a", status: "running" }),
        // The model was told; then a background resume the process lost too.
        { type: "custom_message", customType: "subagent-notification", details: { id: "a", lostWork: true } },
        entry({ id: "a", status: "running" }),
      ],
      () => false,
    );

    expect(lost.map((e) => e.id)).toEqual(["a"]);
  });
});

describe("AgentManager", () => {
  it("stamps abortAll's reason, and leaves a user stop unmarked", () => {
    runUntilAborted(sessionFile);
    const manager = new AgentManager();
    const pi = makePi().pi as any;
    const context = ctx() as any;
    const userStopped = manager.spawn(pi, context, "Explore", "a", { description: "a", isBackground: true });
    const shutdown = manager.spawn(pi, context, "Explore", "b", { description: "b", isBackground: true });

    manager.abort(userStopped);
    manager.abortAll("session_end");

    expect(manager.getRecord(userStopped)?.stopReason).toBeUndefined();
    expect(manager.getRecord(shutdown)?.stopReason).toBe("session_end");
    manager.dispose();
  });

  it("restores this session's names, the newer agent keeping a shared one", () => {
    const manager = new AgentManager();
    const saved = (data: Record<string, unknown>) => ({ type: "Explore", description: "d", status: "completed", startedAt: 0, ...data }) as any;

    manager.restoreTombstones([
      saved({ id: "newer", handle: "explore", sessionFile, completedAt: 20 }),
      saved({ id: "older", handle: "explore", sessionFile, completedAt: 10 }),
      saved({ id: "lost", handle: "plan", sessionFile }),
      saved({ id: "unsaved", handle: "general" }),
      saved({ id: "nameless", sessionFile }),
    ]);

    expect(manager.listTombstones().map((t) => [t.handle, t.id])).toEqual([["explore", "newer"], ["plan", "lost"]]);
    manager.dispose();
  });

  it("reports a foreground run handed to the background as a checkpoint", async () => {
    runUntilAborted(sessionFile);
    const onCheckpoint = vi.fn();
    const manager = new AgentManager(undefined, undefined, undefined, undefined, undefined, undefined, onCheckpoint);
    void manager.spawnAndWait(makePi().pi as any, ctx() as any, "Explore", "a", { description: "a" });
    await vi.waitFor(() => expect(onCheckpoint).toHaveBeenCalledTimes(1));
    const [record] = manager.listAgents();
    expect(onCheckpoint.mock.lastCall![0].isBackground).toBeFalsy();

    expect(manager.sendToBackground(record.id)).toBe(true);

    expect(onCheckpoint).toHaveBeenCalledTimes(2);
    expect(onCheckpoint.mock.lastCall![0]).toMatchObject({ id: record.id, isBackground: true });
    manager.abortAll();
    manager.dispose();
  });
});
