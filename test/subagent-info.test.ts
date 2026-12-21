/**
 * subagent-info.test.ts — pins the public agent shape every `subagents:*`
 * lifecycle event carries. A change to the key set here is a change to the
 * contract other extensions read (docs/rpc.md), and must be deliberate.
 */
import { describe, expect, it } from "vitest";
import { savedSubagentInfo, toSubagentInfo } from "../src/subagent-info.js";
import type { AgentRecord } from "../src/types.js";

function record(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    type: "Explore",
    description: "audit the RPC path",
    status: "running",
    toolUses: 0,
    startedAt: 1000,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    ownUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    ...over,
  } as AgentRecord;
}

describe("toSubagentInfo", () => {
  it("exposes exactly the documented fields of a finished, owned record", () => {
    const info = toSubagentInfo(record({
      status: "completed",
      depth: 2,
      parentAgentId: "p1",
      workflowId: "w1",
      completedAt: 4000,
      toolUses: 3,
      result: "done",
      error: "late warning",
      structuredJson: '{"verdict":"FAIL"}',
      sessionFile: "/sessions/a1.jsonl",
      stopReason: "session_end",
      // `modelId` and `requestedModel` are public; the rest of `invocation` is not.
      invocation: {
        modelId: "anthropic/claude-opus-4-6",
        modelName: "opus 4.6",
        requestedModel: "opencode-go/glm-5.3",
        thinking: "high",
        isolated: true,
      },
      lifetimeUsage: { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.01 },
      ownUsage: { input: 40, output: 20, cacheWrite: 0, cacheRead: 300, cost: 0.004 },
      // Internal fields that must never reach a listener.
      outputFile: "/tmp/a1.output",
      resultConsumed: true,
      toolCallId: "tc-1",
    }));

    expect(Object.keys(info).sort()).toEqual([
      "completedAt", "depth", "description", "durationMs", "error", "id", "model", "ownUsage", "parentAgentId",
      "requestedModel", "result", "sessionFile", "startedAt", "status", "stopReason", "structuredJson", "tokens",
      "toolUses", "type", "usage", "workflowId",
    ]);
    expect(info).toMatchObject({
      model: "anthropic/claude-opus-4-6",
      requestedModel: "opencode-go/glm-5.3",
      depth: 2,
      parentAgentId: "p1",
      workflowId: "w1",
      durationMs: 3000,
      structuredJson: '{"verdict":"FAIL"}',
      sessionFile: "/sessions/a1.jsonl",
      tokens: { input: 100, output: 50, total: 160 },
    });
    expect(info.usage?.totalTokens).toBe(1060);
    // Its own turns only: what a listener sums across a tree without counting
    // a child's spend twice.
    expect(info.ownUsage).toMatchObject({ input: 40, output: 20, totalTokens: 360, cost: { total: 0.004 } });
  });

  it("omits every unknown value rather than carrying it as undefined", () => {
    // A listener tests `"sessionFile" in payload` as readily as `!== undefined`.
    const info = toSubagentInfo(record(), 1500);

    expect(Object.keys(info).sort()).toEqual([
      "depth", "description", "durationMs", "id", "startedAt", "status", "toolUses", "type",
    ]);
    expect(info.depth).toBe(1);
    expect(info.durationMs).toBe(500);
  });
});

describe("savedSubagentInfo", () => {
  const entry = { id: "a1", type: "Explore", description: "audit", startedAt: 1000, sessionFile: "/s/a1.jsonl", outputFile: "/tmp/a1.output", handle: "explore" };

  it("reads a lost running record as stopped by the session ending", () => {
    const info = savedSubagentInfo({ ...entry, status: "running" });

    expect(info).toEqual({
      id: "a1", type: "Explore", description: "audit", status: "stopped", depth: 1,
      startedAt: 1000, durationMs: 0, toolUses: 0, sessionFile: "/s/a1.jsonl",
      stopReason: "session_end", saved: true,
    });
  });

  it("keeps a settled record's status, result and times", () => {
    const info = savedSubagentInfo({ ...entry, status: "completed", completedAt: 4000, result: "done" });

    expect(info).toMatchObject({ status: "completed", result: "done", completedAt: 4000, durationMs: 3000, saved: true });
    expect("stopReason" in info).toBe(false);
  });
});
