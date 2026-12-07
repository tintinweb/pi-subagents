import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Provider } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../../src/agent-runner.js";
import { registerAgents } from "../../src/agent-types.js";
import { registerFauxProvider, streamSimple } from "../helpers/pi-ai.js";

vi.setConfig({ testTimeout: 30_000 });

const tmpDirs: string[] = [];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
  registerAgents(new Map());
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runAgent shared ModelRuntime provider preservation", () => {
  it("preserves parent stateful native providers when child extensions reload and respects excludeExtensions", async () => {
    const root = mkdtempSync(join(tmpdir(), "subagent-prov-clobber-"));
    tmpDirs.push(root);
    const cwd = join(root, "repo");
    const agentDir = join(root, "agent");
    const extDir = join(cwd, ".pi", "extensions");
    mkdirSync(extDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), "{}");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const faux = registerFauxProvider({
      models: [{ id: "faux-model", name: "Faux Model" }],
    });
    faux.setResponses([fauxAssistantMessage("SUBAGENT_DONE")]);

    const parentNativeProvider: Provider = {
      id: "acp-parent-stateful",
      name: "Parent Stateful ACP Provider",
      auth: {
        apiKey: {
          name: "Ambient",
          resolve: async () => ({ auth: { apiKey: "parent-key" }, source: "parent" }),
        },
      },
      getModels: () => [
        {
          ...faux.getModel(),
          provider: "acp-parent-stateful",
          id: "claude/opus",
          name: "Claude Opus (parent)",
        },
      ],
      stream: streamSimple,
      streamSimple,
    };

    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    });
    runtime.registerNativeProvider(parentNativeProvider);

    // Child extension 1 re-registers the same stateful provider ID (wiping state
    // if allowed onto the shared runtime) plus a brand-new child-only provider.
    writeFileSync(
      join(extDir, "acp-redef.js"),
      `export default function (pi) {
        pi.registerProvider({
          id: "acp-parent-stateful",
          name: "Fresh Empty Child ACP Provider",
          auth: { apiKey: { name: "Ambient", resolve: async () => ({ auth: {}, source: "child" }) } },
          getModels: () => [],
          stream: () => { throw new Error("child stub should not replace parent"); },
          streamSimple: () => { throw new Error("child stub should not replace parent"); },
        });
        pi.registerProvider("child-allowed", {
          baseUrl: "https://child.example/v1",
          apiKey: "child-secret",
          api: "openai-completions",
          models: [
            {
              id: "child-chat",
              name: "Child Chat",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8192,
              maxTokens: 1024,
            },
          ],
        });
      }\n`,
    );

    // Child extension 2 is excluded via excludeExtensions; its factory still runs
    // during DefaultResourceLoader.reload(), so its queued provider must not leak.
    writeFileSync(
      join(extDir, "excluded-ext.js"),
      `export default function (pi) {
        pi.registerProvider("excluded-leaked", {
          baseUrl: "https://excluded.example/v1",
          apiKey: "excluded-secret",
          api: "openai-completions",
          models: [
            {
              id: "leaked-chat",
              name: "Leaked Chat",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8192,
              maxTokens: 1024,
            },
          ],
        });
      }\n`,
    );

    const parentModel = runtime.getModel("acp-parent-stateful", "claude/opus");
    expect(parentModel).toBeDefined();

    const ctx = {
      cwd,
      model: parentModel,
      thinkingLevel: "high",
      getSystemPrompt: () => "PARENT",
      isProjectTrusted: () => true,
      sessionManager: SessionManager.inMemory(cwd),
      modelRegistry: {
        runtime,
        find: (p: string, id: string) => runtime.getModel(p, id),
        getAll: () => runtime.getAllModels(),
        getAvailable: () => runtime.getAvailableSnapshot(),
        hasConfiguredAuth: (p: string) => runtime.hasConfiguredAuth(p),
        getRegisteredProviderIds: () => runtime.getRegisteredProviderIds(),
        getModel: (p: string, id: string) => runtime.getModel(p, id),
      },
      ui: { notify: vi.fn() },
    } as unknown as ExtensionContext;

    const pi = {
      events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
    } as unknown as ExtensionAPI;

    registerAgents(
      new Map([
        [
          "worker",
          {
            name: "worker",
            description: "Test worker",
            builtinToolNames: ["read"],
            extensions: true,
            excludeExtensions: ["excluded-ext"],
            skills: false,
            promptMode: "replace",
            systemPrompt: "You are a test worker.",
            inheritContext: false,
            runInBackground: false,
            isolated: false,
          },
        ],
      ]),
    );

    const result = await runAgent(ctx, "worker", "Say SUBAGENT_DONE", {
      pi,
      model: parentModel,
    });
    try {
      expect(result.error).toBeUndefined();
      expect(result.responseText).toContain("SUBAGENT_DONE");
      // Parent native provider instance must remain intact (exact reference).
      expect(runtime.getRegisteredNativeProvider("acp-parent-stateful")).toBe(parentNativeProvider);
      // Allowed new child-only provider registered normally.
      expect(runtime.getRegisteredProviderConfig("child-allowed")).toBeDefined();
      // Excluded extension's provider must never leak onto the shared runtime.
      expect(runtime.getRegisteredProviderConfig("excluded-leaked")).toBeUndefined();
    } finally {
      await result.session.dispose();
    }
  });
});
