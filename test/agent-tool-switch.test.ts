/**
 * The Agent tool switch (#235): `agentToolExposure: "off"` and
 * `/agents tool on|off` take `Agent` away from the main model, leave
 * `SubagentWorkflow` alone, and give back only what they took.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_ENTRY_TYPE, latestAgentToolEntry, planAgentToolSurface } from "../src/agent-tool-switch.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const entry = (data: unknown) => ({ type: "custom", customType: AGENT_TOOL_ENTRY_TYPE, data });

describe("planAgentToolSurface", () => {
  const all = ["read", "Agent", "SubagentWorkflow", "get_subagent_result", "steer_subagent"];

  it("off takes the Agent tool and nothing else", () => {
    expect(planAgentToolSurface({ active: all, disabled: true, withheld: false, registered: true })).toEqual({
      active: ["read", "SubagentWorkflow", "get_subagent_result", "steer_subagent"],
      withheld: true,
    });
  });

  it("off keeps what an earlier turn withheld", () => {
    expect(planAgentToolSurface({ active: ["read"], disabled: true, withheld: true, registered: true }))
      .toEqual({ active: ["read"], withheld: true });
  });

  it("on gives the tool back only if the switch took it and it is still registered", () => {
    expect(planAgentToolSurface({ active: ["read"], disabled: false, withheld: true, registered: true }))
      .toEqual({ active: ["read", "Agent"], withheld: false });
    expect(planAgentToolSurface({ active: ["read"], disabled: false, withheld: true, registered: false }))
      .toEqual({ active: ["read"], withheld: false });
    expect(planAgentToolSurface({ active: ["read"], disabled: false, withheld: false, registered: true }))
      .toEqual({ active: ["read"], withheld: false });
  });
});

describe("latestAgentToolEntry", () => {
  it("returns the last well-formed entry", () => {
    const latest = latestAgentToolEntry([
      entry({ disabled: true, withheld: true }),
      entry({ withheld: false }),
      entry({ withheld: ["Agent"] }),
      { type: "custom", customType: "other", data: { withheld: true } },
    ]);
    expect(latest).toEqual({ withheld: false });
  });
});

describe("Agent tool switch wiring", () => {
  let hermetic: Hermetic;

  // The Settings page reads pi's theme.
  beforeAll(() => initTheme(undefined, false));

  afterEach(async () => {
    await flush();
    hermetic.restore();
    vi.restoreAllMocks();
  });

  /** Boot with a session branch that `appendEntry` writes to, as pi's does. */
  const boot = (settings: Record<string, unknown> = {}, branch: any[] = []) => {
    hermetic = hermeticDir({ settings: { workflowsEnabled: true, ...settings } });
    const booted = makePi();
    subagentsExtension(booted.pi);
    booted.pi.getAllTools.mockImplementation(() => [...booted.tools.keys()].map((name) => ({ name })));
    booted.pi.appendEntry.mockImplementation((customType: string, data: unknown) => {
      branch.push({ type: "custom", customType, data });
    });
    const context = ctx({
      hasUI: true,
      cwd: hermetic.dir,
      sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) },
      ui: {
        setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn(),
        addAutocompleteProvider: vi.fn(), onTerminalInput: vi.fn(() => vi.fn()),
      },
    });
    const start = () => booted.lifecycle.get("session_start")?.({ reason: "startup" }, context);
    const command = (args: string) => booted.commands.get("agents").handler(args, context);
    const active = (): string[] => booted.pi.getActiveTools();
    const notices = () => context.ui.notify.mock.calls.map((c: any[]) => `${c[1]}: ${c[0]}`);
    return { booted, branch, context, start, command, active, notices };
  };

  it("leaves the tools alone by default and records nothing", async () => {
    const { booted, start, active } = boot();
    await start();
    expect(active()).toEqual(expect.arrayContaining(["Agent", "SubagentWorkflow"]));
    expect(booted.pi.appendEntry).not.toHaveBeenCalledWith(AGENT_TOOL_ENTRY_TYPE, expect.anything());
  });

  it("agentToolExposure off hides the Agent tool at session start; workflows and the rest stay", async () => {
    const { branch, start, active } = boot({ agentToolExposure: "off" });
    await start();
    expect(active()).not.toContain("Agent");
    expect(active()).toEqual(expect.arrayContaining(["SubagentWorkflow", "get_subagent_result", "steer_subagent"]));
    expect(latestAgentToolEntry(branch)).toEqual({ withheld: true });
  });

  it("gives the Agent tool back at session start when the switch took it and the setting is now on", async () => {
    // The tool set the session starts with lacks the tool the switch withheld.
    const { booted, start, active, branch } = boot({}, [entry({ withheld: true })]);
    booted.pi.setActiveTools(active().filter((name) => name !== "Agent"));
    await start();
    expect(active()).toContain("Agent");
    expect(latestAgentToolEntry(branch)).toEqual({ withheld: false });
  });

  it("/agents tool off and on switch this session only", async () => {
    const { branch, start, command, active, notices } = boot();
    await start();

    await command("tool off");
    expect(active()).not.toContain("Agent");
    expect(active()).toContain("SubagentWorkflow");
    expect(latestAgentToolEntry(branch)).toEqual({ disabled: true, withheld: true });
    expect(notices().at(-1)).toMatch(/^info: The model can no longer call the Agent tool; workflows/);

    await command("tool on");
    expect(active()).toContain("Agent");
    expect(latestAgentToolEntry(branch)).toEqual({ disabled: false, withheld: false });
    expect(notices().at(-1)).toMatch(/^info: The model can call the Agent tool again/);

    // The choice belongs to the session: the settings file is untouched.
    expect(JSON.parse(readFileSync(join(hermetic.dir, ".pi", "subagents.json"), "utf-8"))).toEqual({ workflowsEnabled: true });
  });

  it("the session's own choice wins over the setting when it resumes", async () => {
    const { start, active } = boot({ agentToolExposure: "on" }, [entry({ disabled: true, withheld: false })]);
    await start();
    expect(active()).not.toContain("Agent");
  });

  it("tree navigation applies the switch entry of the branch it lands on", async () => {
    const { booted, branch, context, start, active } = boot();
    await start();
    branch.push(entry({ disabled: true, withheld: false }));
    await booted.lifecycle.get("session_tree")?.({}, context);
    expect(active()).not.toContain("Agent");
  });

  it("says so when the Agent tool was left out of the session by pi", async () => {
    const { booted, start, command, active, notices } = boot();
    // `pi --exclude-tools Agent`: never active, so never the switch's to give back.
    booted.pi.setActiveTools(active().filter((name) => name !== "Agent"));
    await start();
    await command("tool on");
    expect(active()).not.toContain("Agent");
    expect(notices().at(-1)).toMatch(/^warning: The Agent tool isn't available in this session/);
  });

  /** `/agents` → Settings with `keys` typed into the real page; returns the screen it then shows. */
  const settingsPage = async (booted: ReturnType<typeof boot>, keys: string[]) => {
    const KEYS: Record<string, string> = {
      "tui.select.confirm": "\r", "tui.select.cancel": "\x1b", "tui.select.up": "\x1b[A",
      "tui.select.down": "\x1b[B", "tui.editor.deleteCharForward": "\x1b[3~", "tui.input.tab": "\t",
    };
    const kb = { matches: (data: string, id: string) => KEYS[id] === data, getKeys: () => ["enter"] };
    const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
    let screen = "";
    booted.context.ui.select = vi.fn().mockResolvedValueOnce("Settings").mockResolvedValue(undefined);
    booted.context.ui.custom = vi.fn((factory: any) => new Promise((resolve) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 200 } }, theme, kb, () => resolve(undefined));
      for (const key of keys) component.handleInput(key);
      screen = component.render(400).join("\n");
      resolve(undefined);
    }));
    await booted.command("");
    return screen;
  };
  /** Onto the Agent tool exposure row, through the filter. */
  const ROW = [..."agent tool exp", "\x1b[B"];

  it("the Settings row and Del on it change the model's tools at once", async () => {
    const booted = boot();
    await booted.start();

    await settingsPage(booted, [...ROW, "\r"]);
    expect(booted.active()).not.toContain("Agent");

    await settingsPage(booted, [...ROW, "\x1b[3~"]);
    expect(booted.active()).toContain("Agent");
  });

  it("the Settings row shows a session's own /agents tool choice", async () => {
    const booted = boot();
    await booted.start();
    await booted.command("tool off");
    expect(await settingsPage(booted, ROW)).toContain("This session: off (/agents tool)");
  });

  it("rejects an unknown subcommand", async () => {
    const { start, command, notices } = boot();
    await start();
    await command("tool maybe");
    expect(notices().at(-1)).toBe("warning: Usage: /agents, or /agents tool on|off");
  });
});
