/**
 * agent-tool-switch.e2e.test.ts — `agentToolExposure: "off"` and
 * `/agents tool off` against a real pi session (#235).
 *
 * The unit tests pin what the extension asks of pi (`setActiveTools`, the
 * session entry). Only a real session shows that pi then keeps `Agent` out of
 * the model's request and refuses a call to it, that a workflow still starts
 * agents, that the switch holds across what pi does to the tool set on reopen,
 * reload and tree navigation, and that the command reaches the handler through
 * pi's command path.
 *
 * Faux on purpose: the model's calls are scripted, so each assertion is about
 * what pi declared and executed, not about what a model chose to do.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { type PrintModeRun, removeSessionDir, runPrintMode, toolResultsNamed } from "../helpers/print-mode-runner.js";

const asText = (context: { messages?: unknown[] }) => JSON.stringify(context.messages ?? []);
const toolNames = (context: { messages?: unknown[] }) => getCurrentTools(context.messages as never).map(t => t.name);

let dirs: string[] = [];
let runs: PrintModeRun[] = [];

function project(settings: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "subagents-agent-tool-e2e-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeSettings(cwd, settings);
  dirs.push(cwd);
  return cwd;
}

function writeSettings(cwd: string, settings: Record<string, unknown>): void {
  writeFileSync(
    join(cwd, ".pi", "subagents.json"),
    JSON.stringify({ workflowsEnabled: true, schedulingEnabled: false, ...settings }),
  );
}

afterEach(async () => {
  for (const run of runs) await run.dispose().catch(() => {});
  for (const dir of dirs) await removeSessionDir(dir);
  runs = [];
  dirs = [];
});

describe("Agent tool switch end to end", () => {
  it("off: pi declares no Agent tool and refuses a call to it, while a workflow still starts agents", async () => {
    const script = [
      'export const meta = { name: "switch-e2e", description: "one agent" };',
      'return await agent("WF-CHILD-MARKER", { label: "one" });',
    ].join("\n");
    /** Tools declared on each parent call, in order. */
    const declared: string[][] = [];
    const childPrompts: string[] = [];

    const run = await runPrintMode({
      prompt: "start an agent",
      cwd: project({ agentToolExposure: "off" }),
      maxModelCalls: 16,
      live: false,
      respond: context => {
        const names = toolNames(context);
        if (!names.includes("SubagentWorkflow")) {
          childPrompts.push(asText(context));
          return fauxText("WF-CHILD-DONE");
        }
        declared.push(names);
        const text = asText(context);
        if (text.includes("Task ID: wf_")) return fauxText("workflow started");
        // Called anyway, as a model that remembers the tool might.
        if (!text.includes("agent-call-1")) {
          return fauxToolCall("Agent", { prompt: "x", description: "x", subagent_type: "general-purpose" }, { id: "agent-call-1" });
        }
        return fauxToolCall("SubagentWorkflow", { script }, { id: "wf-call-1" });
      },
    });
    runs.push(run);

    expect(declared[0]).not.toContain("Agent");
    expect(declared[0]).toEqual(expect.arrayContaining(["SubagentWorkflow", "get_subagent_result", "steer_subagent"]));
    // pi refused the call: no agent was started through it.
    expect(toolResultsNamed(run.parentSession, "Agent").join("\n")).not.toContain("Agent ID");
    // The workflow's own agent ran.
    await run.manager?.waitForAll();
    expect(childPrompts.some(p => p.includes("WF-CHILD-MARKER"))).toBe(true);
  }, 60_000);

  it("with the setting back on, the Agent tool survives reopening the session and navigating back to a turn it was off in", async () => {
    const cwd = project({ agentToolExposure: "off" });
    const sessionDir = mkdtempSync(join(tmpdir(), "subagents-agent-tool-e2e-sessions-"));
    dirs.push(sessionDir);
    const first = SessionManager.create(cwd, sessionDir);
    const declared: string[][] = [];
    const respond = (reply: string) => (context: { messages?: unknown[] }) => {
      declared.push(toolNames(context));
      return fauxText(reply);
    };

    const run1 = await runPrintMode({ prompt: "first", cwd, live: false, sessionManager: first, respond: respond("FIRST-REPLY") });
    runs.push(run1);
    expect(declared.at(-1)).not.toContain("Agent");
    const sessionFile = first.getSessionFile() as string;
    await run1.dispose();

    writeSettings(cwd, {});
    const run2 = await runPrintMode({
      prompt: "second",
      cwd,
      live: false,
      sessionManager: SessionManager.open(sessionFile, sessionDir),
      respond: respond("SECOND-REPLY"),
    });
    runs.push(run2);
    expect(declared.at(-1)).toContain("Agent");

    // Back to the first turn: pi restores that turn's saved tool set, which
    // lacks Agent, and nothing registers anew to bring it back (pi 1.1.0; later
    // versions keep it).
    const firstReply = run2.parentSession.sessionManager.getBranch()
      .find((e: any) => e.type === "message" && e.message.role === "assistant" && JSON.stringify(e.message.content).includes("FIRST-REPLY"));
    expect(firstReply).toBeTruthy();
    await run2.parentSession.navigateTree(firstReply!.id, { summarize: false });
    await run2.parentSession.prompt("third");
    expect(declared.at(-1)).toContain("Agent");
  }, 60_000);

  it("/reload keeps the Agent tool hidden while the setting is off, and gives it back once it is on", async () => {
    const cwd = project({ agentToolExposure: "off" });
    const errors: unknown[] = [];
    const run = await runPrintMode({
      prompt: "first",
      cwd,
      live: false,
      // Bound as pi's print mode binds, so reload() fires session_start.
      bindings: { onError: error => errors.push(error) },
      respond: () => fauxText("ok"),
    });
    runs.push(run);
    // Read from the session: reload() resets pi's API providers, faux included,
    // so no further model call can show the request. The active set is what
    // pi declares on the next one.
    const active = () => run.parentSession.getActiveToolNames();
    expect(active()).not.toContain("Agent");

    // pi re-adds the re-registered tool on reload; the switch takes it away again.
    await run.parentSession.reload();
    expect(active()).not.toContain("Agent");
    expect(active()).toContain("SubagentWorkflow");

    writeSettings(cwd, {});
    await run.parentSession.reload();
    expect(active()).toContain("Agent");
    expect(errors).toEqual([]);
  }, 60_000);

  it("/agents tool off through pi's command path hides the Agent tool from the next request", async () => {
    const declared: string[][] = [];
    const run = await runPrintMode({
      prompt: "/agents tool off",
      cwd: project({}),
      live: false,
      respond: context => {
        declared.push(toolNames(context));
        return fauxText("ok");
      },
    });
    runs.push(run);
    // A command takes no model turn.
    expect(declared).toHaveLength(0);

    await run.parentSession.prompt("anything");
    expect(declared[0]).not.toContain("Agent");
    expect(declared[0]).toContain("SubagentWorkflow");
  }, 60_000);
});
