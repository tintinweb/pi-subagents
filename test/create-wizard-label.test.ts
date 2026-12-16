/**
 * `/agents → Create new agent` names the generator after pi, not Claude (#491):
 * it runs on the session's own model, which is often not Claude.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.js";

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;

/** Boot the extension and return the `/agents` command handler. */
function boot(): (ctx: any) => Promise<void> {
  const commands = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn((name: string, cmd: any) => commands.set(name, cmd)),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    on: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  subagentsExtension(pi);
  return (ctx) => commands.get("agents").handler("", ctx);
}

describe("/agents → Create new agent", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), "create-wizard-label-"));
    process.chdir(cwd);
    // Keep a developer's real agent dir and settings out of the test.
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    originalHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    process.env.HOME = cwd;
  });

  afterEach(() => {
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    process.chdir(originalCwd);
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome == null) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("offers \"Generate with Pi\", not \"Generate with Claude\" (#491)", async () => {
    const agents = boot();
    const offered: Record<string, string[]> = {};
    const select = vi.fn(async (title: string, options: string[]) => {
      offered[title] = options;
      if (title === "Agents") return "Create new agent";
      if (title === "Choose location") return options[0];
      return undefined; // Leave at "Creation method": nothing is generated or written.
    });

    await agents({ hasUI: true, cwd, ui: { notify: vi.fn(), select, setStatus: vi.fn(), setWidget: vi.fn() } });

    expect(offered["Creation method"]).toEqual(["Generate with Pi (recommended)", "Manual configuration"]);
  });
});
