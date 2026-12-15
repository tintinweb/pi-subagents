import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { reopenTarget } from "../src/agent-record-entry.js";
import { getAvailableTypes, registerAgents, resolveMainAgentType, resolveSpawnType, setDefaultsDisabled, setFallbackSubagent } from "../src/agent-types.js";
import { seedFork } from "../src/fork.js";

describe("fork dispatch", () => {
  afterEach(() => {
    setDefaultsDisabled(false);
    setFallbackSubagent(undefined);
    registerAgents(new Map());
  });

  it("is explicit and main-only, even when configured as the fallback", () => {
    registerAgents(new Map());
    expect(getAvailableTypes()).not.toContain("fork");
    expect(resolveSpawnType("Fork").ok).toBe(false);
    expect(resolveMainAgentType(" FORK ")).toEqual({ ok: true, type: "fork", fork: true });
    setFallbackSubagent("fork");
    expect(resolveMainAgentType("typo").ok).toBe(false);
    setDefaultsDisabled(true);
    expect(resolveMainAgentType("fork").ok).toBe(false);
  });

  it("does not reinterpret a saved fork as a custom agent or vice versa", () => {
    registerAgents(new Map([["fork", {
      name: "fork", description: "custom", extensions: false, skills: false, systemPrompt: "custom", promptMode: "replace",
    }]]));
    expect(resolveMainAgentType("fork")).toEqual({ ok: true, type: "fork" });
    expect(reopenTarget("fork", import.meta.filename, false, true).ok).toBe(false);
    registerAgents(new Map());
    expect(reopenTarget("fork", import.meta.filename).ok).toBe(false);
  });
});

it.each([false, true])("closes only unanswered calls at the captured leaf (persist: %s)", persist => {
  const cwd = mkdtempSync(join(tmpdir(), "fork-leaf-"));
  try {
    const parent = persist ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
    const done = fauxToolCall("read", { path: "file" });
    const spawn = fauxToolCall("Agent", {});
    const sibling = fauxToolCall("read", { path: "other" });
    parent.appendMessage(fauxAssistantMessage([done, spawn, sibling]));
    parent.appendMessage({
      role: "toolResult", toolName: done.name, toolCallId: done.id, isError: false, timestamp: Date.now(),
      content: [{ type: "text", text: "real result" }],
    });
    const snapshot = parent.getBranch();
    parent.appendMessage({ role: "user", content: "after enqueue", timestamp: Date.now() });
    const child = seedFork(cwd, cwd, parent.getSessionFile(), snapshot);
    const messages = child.buildSessionContext().messages;
    const results = messages.filter(m => m.role === "toolResult");
    expect(results.map(r => r.toolCallId)).toEqual([done.id, spawn.id, sibling.id]);
    expect(results[0].content).toEqual([{ type: "text", text: "real result" }]);
    expect(JSON.stringify(messages)).not.toContain("after enqueue");
    expect(parent.buildSessionContext().messages.filter(m => m.role === "toolResult")).toHaveLength(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
