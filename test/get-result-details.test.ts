/**
 * get-result-details.test.ts — get_subagent_result reports the agent's id and
 * status in `details`, through the real extension.
 *
 * Reading a finished agent's result cancels its completion notification. A host
 * that tracks agents from tool results, such as Paseo, then had no sign that the
 * agent finished: the reply was text only, so the agent stayed "running" there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
});

/** Boot the extension with `appendEntry` landing on `branch`, as pi's session does. */
async function boot(branch: any[]) {
  booted = makePi();
  booted.pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
  subagentsExtension(booted.pi);
  const context = ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, context);
  return { b: booted, context };
}

const getResult = (b: BootedPi, context: any, agentId: string) =>
  b.tools.get("get_subagent_result").execute("tc-read", { agent_id: agentId, wait: true }, undefined, undefined, context);

describe("get_subagent_result details", () => {
  it("carries the agent id and final status for a live record", async () => {
    hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "THE-RESULT",
      session: { dispose: vi.fn(), messages: [] } as any,
      aborted: false,
      steered: false,
    });
    const { b, context } = await boot([]);
    const spawned = await b.tools
      .get("Agent")
      .execute(
        "tc-spawn",
        { prompt: "Map the wiring.", description: "Map the wiring", subagent_type: "Explore", run_in_background: true },
        undefined,
        undefined,
        context,
      );
    const id = /Agent ID: (\S+)/.exec(spawned.content[0].text)![1];

    const read = await getResult(b, context, id);

    expect(read.content[0].text).toContain("THE-RESULT");
    expect(read.details).toMatchObject({
      agentId: id,
      status: "completed",
      description: "Map the wiring",
      subagentType: "Explore",
    });
  });

  it("carries the agent id and final status when answering from the saved record", async () => {
    hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
    const branch: any[] = [];
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "THE-RESULT",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
      failure: "provider error",
    });
    const first = await boot(branch);
    const spawned = await first.b.tools
      .get("Agent")
      .execute(
        "tc-spawn",
        { prompt: "Map the wiring.", description: "Map the wiring", subagent_type: "Explore", run_in_background: false },
        undefined,
        undefined,
        first.context,
      );
    const id = spawned.details.agentId;
    await first.b.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];

    // A second activation over the same branch is the reload: the live record is gone.
    const second = await boot(branch);
    const read = await getResult(second.b, second.context, id);

    expect(read.content[0].text).toContain("saved record");
    expect(read.details).toMatchObject({
      agentId: id,
      status: "error",
      error: "provider error",
      description: "Map the wiring",
      subagentType: "Explore",
    });
  });

  // A saved `running` entry with no live record is an agent the previous session
  // lost before it settled. The text reports it stopped; `details` must agree,
  // or a host keeps showing it as working.
  it("reports a lost agent's saved record as stopped, not running", async () => {
    hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
    const branch: any[] = [{
      type: "custom",
      customType: "subagents:record",
      data: { id: "lost-1", type: "Explore", description: "Map the wiring", status: "running", startedAt: 1, background: true },
    }];
    const { b, context } = await boot(branch);

    const read = await getResult(b, context, "lost-1");

    expect(read.content[0].text).toContain("Status: stopped");
    expect(read.details).toMatchObject({ agentId: "lost-1", status: "stopped" });
  });
});
