/**
 * workflow-stop.test.ts — `subagents:rpc:workflow_stop` against the real
 * extension, manager and workflow runtime.
 *
 * `settled: true` promises that the run has ended, that none of its host calls
 * is in flight, and that no agent of the run or below it can make another tool
 * call. Each test holds one of those open and checks that the reply says so.
 * Only the two functions that would open a model session are mocked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { NOTIFICATION_HOLD_MS } from "../src/completion-outbox.js";
import subagentsExtension from "../src/index.js";
import { WORKFLOW_RUN_ENTRY_TYPE } from "../src/workflow/entry.js";
import { workflowConcurrency } from "../src/workflow/runtime.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const SETTLED = { success: true, data: { settled: true } };
const NOT_SETTLED = { success: true, data: { settled: false } };
const NOT_RUNNING = { success: false, error: "Workflow is not running" };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise the test opens by hand. */
function hold() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** What `runAgent` resolves with: cut short, or finished. */
const outcome = (aborted: boolean) =>
  ({ responseText: "done", session: { dispose: vi.fn() }, aborted, steered: false }) as any;

describe("subagents:rpc:workflow_stop", () => {
  let hermetic: Hermetic;
  let booted: BootedPi;
  let context: any;
  let requests = 0;
  /** Opened in teardown whatever the test did, so no run outlives it. */
  let releases: (() => void)[];

  beforeEach(() => {
    hermetic = hermeticDir({ settings: { schedulingEnabled: false, workflowsEnabled: true } });
    booted = makePi();
    context = ctx({ cwd: hermetic.dir });
    releases = [];
    vi.mocked(runAgent).mockReset();
    vi.mocked(resumeAgent).mockReset();
    subagentsExtension(booted.pi);
  });

  afterEach(() => {
    hermetic.restore();
    vi.restoreAllMocks();
  });

  const heldUntilTeardown = () => {
    const gate = hold();
    releases.push(gate.release);
    return gate;
  };

  /** Run `body` in a started session, then release everything and shut down. */
  async function inSession(body: () => Promise<void>) {
    await booted.lifecycle.get("session_start")({}, context);
    try {
      await body();
    } finally {
      for (const release of releases) release();
      await booted.lifecycle.get("session_shutdown")({ reason: "quit" }, context);
    }
  }

  async function start(body: string): Promise<string> {
    const script = `export const meta = { name: "stoppable", description: "a run to stop" };\n${body}\n`;
    const result = await booted.tools.get("SubagentWorkflow").execute("tc", { script }, undefined, undefined, context);
    return /Task ID: (\S+)/.exec(textOf(result))![1];
  }

  /** Call the handler as the bus would, and return the reply envelope. */
  async function rpc(channel: string, params: Record<string, unknown>): Promise<any> {
    const requestId = `req-${++requests}`;
    const handler = booted.pi.events.on.mock.calls.find(([c]: [string]) => c === `subagents:rpc:${channel}`)?.[1];
    expect(handler, `${channel} is registered`).toBeTypeOf("function");
    await handler({ requestId, ...params });
    return booted.pi.events.emit.mock.calls.find(([c]: [string]) => c === `subagents:rpc:${channel}:reply:${requestId}`)?.[1];
  }
  // Under vitest's own 5 s test timeout, so a stop that never settles fails on
  // the reply instead of timing out and tearing down inside the next test.
  const stop = (workflowId: string, settleTimeoutMs = 2_000) => rpc("workflow_stop", { workflowId, settleTimeoutMs });
  const statusOf = async (workflowId: string) => (await rpc("workflow_get", { workflowId })).data.workflow.status;

  /** `settled: false` while `release` is held, then true, then nothing left to stop. */
  async function expectWaitsFor(runId: string, release: () => void) {
    expect(await stop(runId, 20)).toEqual(NOT_SETTLED);
    expect(await stop(runId, 20), "a repeat stop waits again").toEqual(NOT_SETTLED);
    release();
    expect(await stop(runId)).toEqual(SETTLED);
    expect(await stop(runId)).toEqual(NOT_RUNNING);
  }

  it("stops the run and its running agent", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      signal = opts.signal;
      await untilAborted(opts.signal);
      return outcome(true);
    });
    await inSession(async () => {
      const runId = await start('await agent("work");');
      await vi.waitFor(() => expect(signal).toBeDefined());

      expect(await stop(runId)).toEqual(SETTLED);
      expect(signal!.aborted).toBe(true);
      expect(await statusOf(runId)).toBe("killed");
    });
  });

  it("stops a run from inside a workflow_started listener", async () => {
    vi.mocked(runAgent).mockImplementation(async () => outcome(false));
    let reply: Promise<any> | undefined;
    booted.pi.events.emit.mockImplementation((event: string, data: any) => {
      if (event === "subagents:workflow_started") reply = stop(data.id);
    });
    await inSession(async () => {
      const runId = await start('await agent("work");');
      await vi.waitFor(() => expect(reply).toBeDefined());

      expect(await reply).toEqual(SETTLED);
      expect(await statusOf(runId)).toBe("killed");
      expect(runAgent).not.toHaveBeenCalled();
    });
  });

  it("never starts an agent that was still queued", async () => {
    const limit = workflowConcurrency();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      await untilAborted(opts.signal);
      return outcome(true);
    });
    await inSession(async () => {
      const runId = await start(
        `await parallel(Array.from({ length: ${limit + 1} }, (_, i) => () => agent("work " + i)));`,
      );
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(limit));

      expect(await stop(runId)).toEqual(SETTLED);
      await sleep(50);
      expect(runAgent).toHaveBeenCalledTimes(limit);
    });
  });

  it("replies settled false while an agent ignores the abort, then true on a second stop", async () => {
    const { held, release } = heldUntilTeardown();
    vi.mocked(runAgent).mockImplementation(async () => {
      await held;
      return outcome(true);
    });
    await inSession(async () => {
      const runId = await start('await agent("work");');
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());

      await expectWaitsFor(runId, release);
    });
  });

  it("waits for a resumed agent", async () => {
    const { held, release } = heldUntilTeardown();
    vi.mocked(runAgent).mockImplementation(async () => outcome(false));
    vi.mocked(resumeAgent).mockImplementation(async () => {
      await held;
      return { text: "resumed", aborted: true, steered: false } as any;
    });
    await inSession(async () => {
      const runId = await start('await agent("work", { label: "worker" });\nawait agent("more", { resume: "worker" });');
      await vi.waitFor(() => expect(resumeAgent).toHaveBeenCalled());

      await expectWaitsFor(runId, release);
    });
  });

  it("waits for a running gate", async () => {
    const { held, release } = heldUntilTeardown();
    vi.mocked(runAgent).mockImplementation(async () => outcome(false));
    const gateRuns = () => booted.pi.exec.mock.calls.filter(([, args]: [string, string[]]) => args.includes("npm test"));
    booted.pi.exec.mockImplementation(async (_command: string, args: string[]) => {
      if (args.includes("npm test")) await held;
      return { stdout: "", stderr: "", code: 0, killed: false };
    });
    await inSession(async () => {
      const runId = await start('await agent("work", { gate: "npm test" });');
      await vi.waitFor(() => expect(gateRuns()).toHaveLength(1));

      await expectWaitsFor(runId, release);
    });
  });

  it("waits for a background agent started by a workflow agent", async () => {
    const { held, release } = heldUntilTeardown();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts: any) => {
      if (prompt === "dig") await held;
      else await untilAborted(opts.signal);
      return outcome(true);
    });
    await inSession(async () => {
      const runId = await start('await agent("work");');
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(1));
      // Spawned the way the workflow agent's own scoped Agent tool does it.
      const { manager, parentAgentId } = (vi.mocked(runAgent).mock.lastCall![3] as any).nestedRuntime;
      manager.spawn(booted.pi, context, "general-purpose", "dig", {
        description: "nested dig", isBackground: true, parentAgentId, depth: 2, maxSubagentDepth: 2,
      });
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(2));

      await expectWaitsFor(runId, release);
    });
  });

  it("says Workflow is not running once the run has finished", async () => {
    await inSession(async () => {
      const runId = await start('return "done";');
      await vi.waitFor(async () => expect(await statusOf(runId)).toBe("completed"));
      // The status is set just before the run hands its result over.
      await sleep(20);

      expect(await stop(runId)).toEqual(NOT_RUNNING);
      expect(await statusOf(runId)).toBe("completed");
    });
  });

  it("says Workflow is not running for a run known only from its saved record", async () => {
    context.sessionManager.getBranch.mockReturnValue([{
      type: "custom",
      customType: WORKFLOW_RUN_ENTRY_TYPE,
      data: { runId: "wf_saved01", name: "earlier", status: "completed", startTime: 1, endTime: 2 },
    }]);
    await inSession(async () => {
      expect(await statusOf("wf_saved01")).toBe("completed");
      expect(await stop("wf_saved01")).toEqual(NOT_RUNNING);
      expect(await stop("wf_unknown")).toEqual({ success: false, error: "Workflow not found" });
    });
  });

  it("notifies the parent once", async () => {
    const { held, release } = heldUntilTeardown();
    vi.mocked(runAgent).mockImplementation(async () => {
      await held;
      return outcome(true);
    });
    await inSession(async () => {
      const runId = await start('await agent("work");');
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());
      const notifications = () =>
        booted.pi.sendMessage.mock.calls.filter(([message]: [any]) => String(message?.content).includes(runId));

      expect(await stop(runId, 20)).toEqual(NOT_SETTLED);
      release();
      expect(await stop(runId)).toEqual(SETTLED);

      await vi.waitFor(() => expect(notifications()).toHaveLength(1));
      await sleep(NOTIFICATION_HOLD_MS * 2);
      expect(notifications()).toHaveLength(1);
    });
  });
});
