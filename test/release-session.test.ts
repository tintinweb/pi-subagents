import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { conversationSource, savedSession } from "../src/saved-conversation.js";
import { loadSettings } from "../src/settings.js";
import { FleetList } from "../src/ui/fleet-list.js";

it("reads the opt-in and refuses an unflushed session", () => {
  const cwd = mkdtempSync(join(tmpdir(), "release-settings-"));
  try {
    const config = join(cwd, ".pi", "subagents.json");
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(config, JSON.stringify({ releaseSessionOnComplete: true }));
    expect(loadSettings(cwd).releaseSessionOnComplete).toBe(true);
    writeFileSync(config, JSON.stringify({ releaseSessionOnComplete: false }));
    expect(loadSettings(cwd).releaseSessionOnComplete).toBe(false);
    const sm = SessionManager.create(cwd, cwd);
    const leafId = sm.appendCustomEntry("release-settings", loadSettings(cwd));
    const checkpoint = { sessionId: sm.getSessionId(), leafId };
    // A new session has a filename before its first assistant turn flushes.
    expect(savedSession(sm.getSessionFile(), checkpoint)).toBeUndefined();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const live = process.env.PI_E2E_LIVE === "1" && process.env.PI_PROVIDER && process.env.PI_MODEL;

it.runIf(live)("keeps completed Fleet rows and nested ownership across a parent reopen", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "release-agent-"));
  const manager = new AgentManager();
  const fleet = new FleetList(manager, new Map());
  const agentDir = getAgentDir();
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
  const model = modelRuntime.getModel(process.env.PI_PROVIDER!, process.env.PI_MODEL!);
  expect(model).toBeDefined();
  let api!: ExtensionAPI;
  let context!: ExtensionContext;
  const loader = new DefaultResourceLoader({
    cwd, agentDir, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [pi => {
      api = pi;
      pi.on("session_start", (_, ctx) => { context = ctx; });
    }],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model, resourceLoader: loader, sessionManager: SessionManager.create(cwd, cwd),
  });
  try {
    await session.bindExtensions({});
    const agents = join(cwd, ".pi", "agents");
    mkdirSync(agents, { recursive: true });
    for (const name of ["owner", "child", "persisted"]) {
      writeFileSync(join(agents, name + ".md"), [
        "---", "name: " + name, "description: Review a source file", "tools: none", "extensions: none",
        "persist_session: " + (name !== "child"),
        ...(name === "owner" ? ["allowed_subagents: child, persisted"] : []),
        "---", "Follow instructions literally. Never call tools autonomously.",
      ].join("\n"));
    }
    registerAgents(loadCustomAgents(cwd));
    const prompt = "Remember agent-manager.ts. Reply only OK.";
    const options = { description: "Review source", name: "review" };
    const { record: parent } = await manager.spawnAndWait(api, context, "owner", prompt, options);
    await nextTurn();
    expect(parent.session).toBeDefined();
    manager.releaseSessionOnComplete = true;
    const { record: child } = await manager.spawnAndWait(api, context, "child", prompt, {
      description: "Review child", parentAgentId: parent.id, depth: 2,
    });
    const followUp = "What was the filename?";
    const nested = parent.session!.agent.state.tools.find(tool => tool.name === "Agent")!;
    const args = { prompt, description: "Check nested history", subagent_type: "persisted" };
    await nested.execute("first", args);
    await nextTurn();
    const saved = manager.settledChildren(parent.id).find(row => row.type === "persisted")!;
    expect(saved.released).toBeDefined();
    expect(saved.session).toBeUndefined();
    expect(() => manager.spawn(api, context, saved.type, followUp, {
      description: saved.description, parentAgentId: child.id, depth: 2,
      resumeSessionFile: saved.sessionFile, reclaim: { id: saved.id },
    })).toThrow("cannot be reopened");
    await nested.execute("continue", { ...args, prompt: followUp, resume: saved.id });
    await nextTurn();
    const continued = manager.getRecord(saved.id)!;
    expect(continued.parentAgentId).toBe(parent.id);
    expect(continued.released).toBeDefined();
    expect(conversationSource(continued)!.messages.filter(m => m.role === "user")).toHaveLength(2);
    const fetch = parent.session!.agent.state.tools.find(tool => tool.name === "get_subagent_result")!;
    for (const target of [saved, child]) {
      await nested.execute("background-" + target.id, {
        ...args, prompt: followUp, resume: target.id, run_in_background: true,
      });
      await manager.waitForAll();
      await nextTurn();
      const result = manager.getRecord(target.id)!;
      expect(result.isBackground).toBe(true);
      expect(result.resultConsumed).toBeFalsy();
      expect(result.status).toBe("completed");
      expect(!!result.released).toBe(target === saved);
      await fetch.execute("read-" + target.id, { agent_id: target.id });
      expect(result.resultConsumed).toBe(true);
    }
    await manager.resume(parent.id, followUp);
    await nextTurn();
    expect(parent.session).toBeUndefined();
    expect(parent.released).toBeDefined();
    expect(child.session).toBeDefined();
    // Pin the conversation as it is in the viewer. On a slow provider the
    // four-second linger of the earlier children may already have expired.
    // biome-ignore lint/complexity/useLiteralKeys: Fleet's viewer state is private
    fleet["viewingAgentId"] = saved.id;
    // biome-ignore lint/complexity/useLiteralKeys: inspect the private roster without opening a terminal
    expect(fleet["agentEntries"]().map(row => row.record.id)).toEqual(expect.arrayContaining([parent.id, saved.id]));
    const history = conversationSource(parent)!.messages;
    expect(history.some(m => m.role === "user" && JSON.stringify(m.content).includes(followUp))).toBe(true);
    expect(savedSession(parent.sessionFile, { ...parent.released!, leafId: parent.id })).toBeUndefined();
    expect(savedSession(parent.sessionFile, continued.released)).toBeUndefined();
    const id = manager.spawn(api, context, parent.type, followUp, {
      ...options, isBackground: true, resumeSessionFile: parent.sessionFile,
      reclaim: { id: parent.id, handle: parent.handle, alias: parent.alias },
    });
    await manager.awaitStartup(id);
    expect(() => manager.spawn(api, context, parent.type, followUp, {
      ...options, resumeSessionFile: parent.sessionFile, reclaim: { id: parent.id },
    })).toThrow("cannot be reopened");
    await manager.waitForAll();
    await nextTurn();
    const reopened = manager.getRecord(id)!;
    expect(reopened.status).toBe("completed");
    expect(reopened.session).toBeUndefined();
    expect(reopened.resultConsumed).toBeFalsy();
    expect(reopened.result).toBeTruthy();
    expect(reopened.alias).toBe(parent.alias);
    expect(reopened.handle).toBe(parent.handle);
    expect(conversationSource(reopened)!.messages.slice(0, history.length)).toEqual(history);
    expect(manager.settledChildren(id)).toContain(child);
    expect((await manager.resume(child.id, followUp))?.status).toBe("completed");
    expect(child.session).toBeDefined();
  } finally {
    fleet.dispose();
    await manager.waitForAll();
    await manager.dispose();
    await session.dispose();
    registerAgents(new Map());
    rmSync(cwd, { recursive: true, force: true });
  }
}, 120_000);
