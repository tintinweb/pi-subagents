import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agent-manager.js";
import { runAgent } from "../../src/agent-runner.js";
import { registerAgents } from "../../src/agent-types.js";
import type { AgentConfig } from "../../src/types.js";
import { makePi } from "../helpers/boot-extension.js";

const fixture = fileURLToPath(new URL("../fixtures/e2e-session-provider.mjs", import.meta.url));
const { pi } = makePi();
const agent: AgentConfig = {
  name: "probe", description: "probe", systemPrompt: "probe", promptMode: "replace",
  extensions: [fixture], skills: false, persistSession: false,
};
let cwd: string;
let parent: AgentSession;
let first: AgentManager;
let second: AgentManager;

beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), "child-model-runtime-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("OPENAI_API_KEY", undefined);
  registerAgents(new Map([[agent.name, agent]]));
  first = new AgentManager();
  second = new AgentManager();
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, additionalExtensionPaths: [fixture] });
  await resourceLoader.reload();
  ({ session: parent } = await createAgentSession({
    cwd, agentDir: cwd, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
  }));
  await parent.bindExtensions({});
  await parent.modelRuntime.setRuntimeApiKey("openai", "offline-only");
  await parent.setModel(parent.modelRuntime.getModel("echo", "owner")!);
}, 30_000);

afterEach(async () => {
  await Promise.all([first.dispose(), second.dispose()]);
  parent?.dispose();
  const runtime = parent?.modelRuntime;
  if (runtime && "dispose" in runtime && typeof runtime.dispose === "function") await runtime.dispose();
  registerAgents(new Map());
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function spawn(manager: AgentManager, isolated = false) {
  const { record } = await manager.spawnAndWait(pi, parent.extensionRunner.createContext(), "probe", "go", {
    description: "probe", isolated,
  });
  if (record.error) throw new Error(record.error);
  return record.session!;
}

async function echo(session: AgentSession) {
  const result = await session.modelRuntime.streamSimple(session.model!, { messages: [] }).result();
  if (result.errorMessage) throw new Error(result.errorMessage);
  return result.content;
}

async function route(session: AgentSession) {
  const runtime = session.modelRuntime;
  const model = runtime.getModel("router", "auto")!;
  return (await runtime.resolveModel(model, [], { reason: "direct", thinkingLevel: "off" })).state;
}

// Exercise the newer SDK's teardown contract even at the 1.1.0 floor.
function trackDisposal(session: AgentSession) {
  const runtime = session.modelRuntime as AgentSession["modelRuntime"] & { dispose(): Promise<void> };
  runtime.dispose ??= async () => {};
  return vi.spyOn(runtime, "dispose");
}

it("keeps session_start providers local while two children live and after one is evicted", async () => {
  const a = await spawn(first);
  const b = await spawn(second);
  for (const session of [parent, a, b]) {
    expect.soft(await echo(session)).toEqual([{ type: "text", text: session.sessionId }]);
  }
  const retire = trackDisposal(b);
  second.clearCompleted();
  await second.dispose();
  expect(retire).toHaveBeenCalledOnce();
  for (const session of [parent, a]) {
    expect(await echo(session)).toEqual([{ type: "text", text: session.sessionId }]);
  }
}, 30_000);

it("keeps factory-time virtual routes live after child teardown (#513)", async () => {
  const a = await spawn(first);
  await spawn(second);
  await second.dispose();
  expect(await route(parent)).toBe(parent.sessionId);
  expect(await route(a)).toBe(a.sessionId);
}, 30_000);

it("reopens with a parent-only backend even when the child's loader doesn't supply it", async () => {
  registerAgents(new Map([[agent.name, { ...agent, persistSession: true }]]));
  const original = await spawn(first);
  const resumeSessionFile = original.sessionFile;
  await first.dispose();
  parent.modelRuntime.registerProvider("openai", { baseUrl: "https://example.invalid/v1" });
  registerAgents(new Map([[agent.name, { ...agent, extensions: true }]]));
  const { record } = await second.spawnAndWait(pi, parent.extensionRunner.createContext(), "probe", "resume", {
    description: "resume", resumeSessionFile, signal: AbortSignal.abort(),
  });
  // The pre-aborted signal stops before the first prompt, not before model restoration.
  const reopened = record.session!;
  expect(reopened.model?.provider).toBe("echo");
  expect(reopened.modelRuntime.getRegisteredProviderConfig("openai")?.baseUrl).toBe("https://example.invalid/v1");
  expect(await route(reopened)).toBe(parent.sessionId);
}, 30_000);

it("still lends an isolated child the parent's providers without retiring them (#151)", async () => {
  const child = await spawn(first, true);
  expect(child.modelRuntime).toBe(parent.modelRuntime);
  const retire = trackDisposal(parent);
  await first.dispose();
  expect(retire).not.toHaveBeenCalled();
  expect(await echo(parent)).toEqual([{ type: "text", text: parent.sessionId }]);
}, 30_000);

it("retires the runtime if setup throws before the manager can take ownership", async () => {
  let retire: ReturnType<typeof trackDisposal> | undefined;
  await expect(runAgent(parent.extensionRunner.createContext(), "probe", "go", {
    pi,
    onBeforeBind: session => {
      retire = trackDisposal(session);
      throw new Error("setup failed");
    },
  })).rejects.toThrow("setup failed");
  expect(retire).toHaveBeenCalledOnce();
}, 30_000);
