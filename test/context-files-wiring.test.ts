/**
 * context-files-wiring.test.ts — a subagent receives the main session's context
 * files through the real lifecycle handlers and the real `Agent` tool: what pi
 * discovers from the session's cwd at `session_start`, then what the session
 * loaded, from `before_agent_start`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle };
}

function ctx(cwd = process.cwd()) {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

describe("the main session's context files reach its subagents", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-ctxfiles-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-ctxfiles-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    process.chdir(tmpDir);
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    });
  });

  afterEach(() => {
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function boot(cwd?: string) {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    await lifecycle.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx(cwd));
    const spawn = async () => {
      await tools.get("Agent").execute(
        "tc",
        { prompt: "go", description: "Check the parser", subagent_type: "general-purpose" },
        undefined,
        undefined,
        ctx(),
      );
      return vi.mocked(runAgent).mock.lastCall?.[3].contextFiles?.map((f: { content: string }) => f.content);
    };
    return { lifecycle, spawn };
  }

  it("passes pi's discovery until the first prompt, then the list from the latest prompt", async () => {
    // The session's directory, not the process's: a host such as pi-web runs
    // sessions in a directory other than its own cwd.
    const sessionDir = mkdtempSync(join(tmpdir(), "pi-ctxfiles-session-"));
    writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL");
    writeFileSync(join(sessionDir, "AGENTS.md"), "PROJECT");
    writeFileSync(join(tmpDir, "AGENTS.md"), "PROCESS CWD");
    const { lifecycle, spawn } = await boot(sessionDir);
    const files = [{ path: "/p/AGENTS.md", content: "RULE" }];

    expect(await spawn()).toEqual(["GLOBAL", "PROJECT"]);

    await lifecycle.get("before_agent_start")?.(
      { type: "before_agent_start", prompt: "next", systemPromptOptions: { contextFiles: files } },
      ctx(),
    );
    expect(await spawn()).toEqual(["RULE"]);

    // A new session drops the previous one's list and discovers again.
    await lifecycle.get("session_start")?.({ type: "session_start", reason: "resume" }, ctx(sessionDir));
    expect(await spawn()).toEqual(["GLOBAL", "PROJECT"]);

    await lifecycle.get("session_shutdown")?.({}, ctx());
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it.each(["--no-context-files", "-nc"])("discovers none when pi was started with %s", async (flag) => {
    writeFileSync(join(tmpDir, "AGENTS.md"), "PROJECT");
    process.argv.push(flag);
    try {
      const { lifecycle, spawn } = await boot();
      expect(await spawn()).toEqual([]);
      await lifecycle.get("session_shutdown")?.({}, ctx());
    } finally {
      process.argv.pop();
    }
  });
});
