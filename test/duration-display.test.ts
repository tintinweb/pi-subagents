/**
 * duration-display.test.ts — how long an agent ran, on every surface that says so.
 *
 * Screens a person reads use one format: `4.2s`, `12m 43s`, `3h 37m 17s`. Text the
 * model reads keeps `763.0s`: it is unambiguous to a model, and changing it
 * would change a prompt for nothing. Every case runs for 763 s or longer, so
 * the two formats can never coincide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { AgentWidget } from "../src/ui/agent-widget.js";
import { ConversationViewer } from "../src/ui/conversation-viewer.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const RAN_MS = 763_000; // 12m 43s
const RAN_LONG_MS = 13_037_000; // 3h 37m 17s

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;

let hermetic: Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

function boot(settings: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings } });
  const b = makePi();
  subagentsExtension(b.pi);
  lifecycle = b.lifecycle;
  return b;
}

/** A foreground run that takes exactly RAN_MS on the clock the extension reads. */
function runTaking(ms: number) {
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, _opts: any) => {
    vi.setSystemTime(Date.now() + ms);
    return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
  });
}

const spawnForeground = (tools: Map<string, any>) =>
  tools.get("Agent").execute(
    "tc-1",
    { prompt: "go", description: "long job", subagent_type: "general-purpose", run_in_background: false },
    undefined, undefined, ctx(),
  );

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
});

afterEach(async () => {
  await lifecycle?.get("session_shutdown")?.();
  lifecycle = undefined;
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  registerAgents(new Map());
  hermetic?.restore();
  hermetic = undefined;
  vi.useRealTimers();
});

describe("screens a person reads", () => {
  it("the completion notification card", () => {
    const { pi } = boot();
    const [, renderer] = pi.registerMessageRenderer.mock.calls[0];
    const details = {
      id: "a1", description: "long job", status: "completed", toolUses: 1, turnCount: 1,
      totalTokens: 1000, durationMs: RAN_MS, resultPreview: "done",
    };

    const out = renderer({ details }, { expanded: false }, theme).render(200).join("\n");

    expect(out).toContain("12m 43s");
    expect(out).not.toContain("763.0s");
  });

  it.each(["completed", "steered"])("the Agent tool result card, %s", (status) => {
    const { tools } = boot();
    const details = { status, durationMs: RAN_MS, toolUses: 1, tokens: "1.0k token", agentId: "a1" };

    const out = tools.get("Agent").renderResult(
      { content: [{ type: "text", text: "done" }], details },
      { expanded: false, isPartial: false }, theme, { isError: false },
    ).render(200).join("\n");

    expect(out).toContain("12m 43s");
    expect(out).not.toContain("763.0s");
  });

  it("the Agent tool result card leaves out a run under a second", () => {
    const { tools } = boot();
    const details = { status: "completed", durationMs: 999, toolUses: 1, tokens: "1.0k token", agentId: "a1" };

    const out = tools.get("Agent").renderResult(
      { content: [{ type: "text", text: "done" }], details },
      { expanded: false, isPartial: false }, theme, { isError: false },
    ).render(200).join("\n");

    expect(out).toContain("1.0k token");
    expect(out).not.toMatch(/· 0s/);
  });

  describe("the agent widget", () => {
    function render(record: Record<string, unknown>): string {
      const widget = new AgentWidget({ listAgents: () => [record] } as any, new Map(), () => "all");
      let factory: any;
      widget.setUICtx({ setStatus: () => {}, setWidget: (_k: string, c: unknown) => { factory = c; } } as any);
      widget.update();
      return factory({ terminal: { columns: 200 }, requestRender: () => {} }, theme).render().join("\n");
    }

    const base = {
      id: "a1", type: "general-purpose", description: "long job", toolUses: 1,
      lifetimeUsage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, compactionCount: 0,
    };

    it("finished line", () => {
      const now = Date.now();
      const out = render({ ...base, status: "completed", startedAt: now - RAN_MS, completedAt: now });

      expect(out).toContain("12m 43s");
      expect(out).not.toContain("763.0s");
    });

    it("running line", () => {
      const out = render({ ...base, status: "running", startedAt: Date.now() - RAN_LONG_MS });

      expect(out).toContain("3h 37m 17s");
      expect(out).not.toContain("13037.0s");
    });
  });

  describe("the conversation viewer header", () => {
    function header(overrides: Partial<AgentRecord>): string {
      const record = {
        id: "a1", type: "general-purpose", description: "long job", toolUses: 1, ...overrides,
      } as AgentRecord;
      const session = {
        messages: [], subscribe: vi.fn(() => vi.fn()), dispose: vi.fn(),
        getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } }),
      } as any;
      const viewer = new ConversationViewer(
        { terminal: { rows: 30, columns: 200 }, requestRender: vi.fn() } as any,
        session, record, undefined, theme, vi.fn(),
      );
      return viewer.render(200).find(l => l.includes("long job")) ?? "";
    }

    it("running, with the running mark the icon alone would not spell out", () => {
      const out = header({ status: "running", startedAt: Date.now() - RAN_MS });

      expect(out).toContain("12m 43s (running)");
    });

    it("finished", () => {
      const now = Date.now();
      const out = header({ status: "completed", startedAt: now - RAN_MS, completedAt: now });

      expect(out).toContain("12m 43s");
      expect(out).not.toContain("(running)");
      expect(out).not.toContain("763.0s");
    });
  });

  it("the /agents running list, which already names the status", async () => {
    const { tools, commands } = boot({ defaultJoinMode: "async" });
    vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) =>
      new Promise<any>(() => {
        opts.onSessionCreated?.({
          dispose: vi.fn(), subscribe: vi.fn(() => () => {}), messages: [], getActiveToolNames: vi.fn(() => []),
        });
      }) as any,
    );
    await tools.get("Agent").execute(
      "tc-1",
      { prompt: "go", description: "long job", subagent_type: "general-purpose", run_in_background: true },
      new AbortController().signal, undefined, ctx(),
    );
    await flush();
    vi.setSystemTime(Date.now() + RAN_MS);

    let list: string[] = [];
    const picks = [
      (o: string[]) => o.find(x => x.startsWith("Running agents (")),
      (o: string[]) => { list = o; return undefined; },
    ];
    const ui = {
      setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(), addAutocompleteProvider: vi.fn(),
      select: vi.fn(async (_title: string, options: string[]) => picks.shift()?.(options)),
    };
    await commands.get("agents").handler("", ctx({ hasUI: true, ui }));

    const row = list.find(x => x.includes("long job")) ?? "";
    expect(row).toContain("running · 12m 43s");
    expect(row).not.toContain("(running)");
    expect(row).not.toContain("763.0s");
  });
});

describe("text the model reads keeps seconds with a decimal", () => {
  it("the foreground Agent result", async () => {
    const { tools } = boot();
    runTaking(RAN_MS);

    expect(textOf(await spawnForeground(tools))).toContain("Agent completed in 763.0s");
  });

  it("get_subagent_result's Duration field", async () => {
    const { tools } = boot();
    runTaking(RAN_MS);
    await spawnForeground(tools);
    await flush();

    const text = textOf(await tools.get("get_subagent_result").execute(
      "tc-2", { agent_id: "general-purpose" }, undefined, undefined, ctx(),
    ));

    expect(text).toContain("Duration: 763.0s");
  });
});
