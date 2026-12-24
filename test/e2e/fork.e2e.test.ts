import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { latestAgentRecordEntries } from "../../src/agent-record-entry.js";
import { setRememberAgents, setSessionLayout } from "../../src/agent-runner.js";
import subagents from "../../src/index.js";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { getModel, registerFauxProvider, streamSimple } from "../helpers/pi-ai.js";

describe("Agent fork through a real pi session", () => {
  let cwd: string;
  let faux: ReturnType<typeof registerFauxProvider>;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-fork-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
    vi.stubEnv("HOME", cwd);
    vi.stubEnv("TMPDIR", cwd);
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(cwd, "flat"));
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", reasoning: true, contextWindow: 200_000 }] });
  });
  afterEach(() => {
    faux.unregister();
    setRememberAgents(true);
    setSessionLayout("per-parent");
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function start(sessionManager: SessionManager, model = faux.getModel(), { modelRuntime } = fauxModelBackend(model)) {
    const loader = new DefaultResourceLoader({
      cwd, agentDir: join(cwd, "agent"), noExtensions: true, noSkills: true,
      extensionFactories: [subagents, pi => {
        pi.registerTool({
          name: "bash", label: "probe", description: "Host-only replacement for bash", parameters: Type.Object({}),
          async execute() { throw new Error("should never run in the parent"); },
        });
        pi.on("before_agent_start", event => { event.systemPromptOptions.sections.probe = "parent section"; });
      }],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd, model, modelRuntime, thinkingLevel: "low", resourceLoader: loader,
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
      sessionManager,
      tools: ["read", "Agent", "steer_subagent", "get_subagent_result", "bash"],
    });
    await session.bindExtensions({});
    return session;
  }

  async function close(session: Awaited<ReturnType<typeof start>>) {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }

  const fork = { prompt: "fork task", description: "verify fork", subagent_type: "fork", run_in_background: false };

  it("continues after the pending call with matching declarations but refuses delegation", async () => {
    writeFileSync(join(cwd, "AGENTS.md"), "Project rule: report the failing test.");
    writeFileSync(join(cwd, "fact.txt"), "parent-only fact");
    const session = await start(SessionManager.inMemory(cwd));
    const requests: Context[] = [];
    const levels: (string | undefined)[] = [];
    const sessionIds: (string | undefined)[] = [];
    const responses = [
      fauxAssistantMessage(fauxToolCall("read", { path: "fact.txt" })),
      fauxAssistantMessage(fauxToolCall("Agent", { ...fork, model: "invalid", thinking: "high" })),
      fauxAssistantMessage(fauxToolCall("Agent", fork)),
      fauxAssistantMessage(fauxToolCall("bash", {})),
      fauxAssistantMessage("child answer"),
      fauxAssistantMessage("parent answer"),
    ];
    faux.setResponses(responses.map(response => (context, options) => {
      requests.push(context);
      levels.push(options?.reasoning);
      sessionIds.push(options?.sessionId);
      return response;
    }));
    try {
      await session.prompt("parent task");
      expect(requests).toHaveLength(6);
      expect(levels[2]).toBe("low");
      expect(sessionIds[2]).toBeTruthy();
      expect(sessionIds[2]).not.toBe(sessionIds[1]);
      const parent = requests[1].messages;
      const child = requests[2].messages;
      expect(getCurrentSystemPrompt(child)).toBe(getCurrentSystemPrompt(parent));
      expect(getCurrentSystemPrompt(child)).toContain("parent section");
      expect(getCurrentSystemPrompt(child).match(/Project rule: report the failing test\./g)).toHaveLength(1);
      expect(JSON.stringify(getCurrentTools(child))).toBe(JSON.stringify(getCurrentTools(parent)));
      expect(JSON.stringify(parent)).toContain("parent-only fact");
      const history = parent.filter(m => m.role !== "system");
      expect(child.filter(m => m.role !== "system").slice(0, history.length)).toEqual(history);
      expect(child.at(-2)).toMatchObject({ role: "toolResult", toolName: "Agent" });
      expect(child.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "fork task" }] });
      expect(requests[3].messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "Agent", isError: true });
      expect(JSON.stringify(requests[3].messages.at(-1))).toContain("unavailable in a fork");
      expect(JSON.stringify(requests[4].messages.at(-1))).toContain("unavailable in a fork");
      expect(JSON.stringify(requests[5].messages.at(-1))).toContain("child answer");
    } finally {
      await close(session);
    }
    const [record] = latestAgentRecordEntries(session.sessionManager.getBranch());
    expect(record.sessionFile).toBeUndefined();
    const output = readFileSync(record.outputFile!, "utf8");
    expect(output).not.toContain("parent-only fact");
    expect(output).not.toContain("parent task");
    expect(output).toContain("child answer");
    expect(output.split('"role":"user"')).toHaveLength(2);
  });

  it.each(["memory", "saved", "live resume", "reopen"])("honors the parent's in-memory image block (%s)", async mode => {
    const parent = mode === "memory" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, join(cwd, "sessions"));
    const image = { type: "image" as const, mimeType: "image/png", data: "b2ZmbGluZQ==" };
    parent.appendMessage({ role: "user", content: [image], timestamp: Date.now() });
    let session = await start(parent);
    try {
      let resume: string | undefined;
      if (mode === "live resume" || mode === "reopen") {
        let firstRequest = "";
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("Agent", fork)),
          context => { firstRequest = JSON.stringify(context.messages); return fauxAssistantMessage("first reply"); },
          fauxAssistantMessage("done"),
        ]);
        await session.prompt("start");
        expect(firstRequest).toContain(image.data);
        const [record] = latestAgentRecordEntries(parent.getBranch());
        expect(record.result).toBe("first reply");
        resume = record.id;
        if (mode === "reopen") {
          await close(session);
          session = await start(SessionManager.open(parent.getSessionFile()!));
        }
      }
      session.settingsManager.applyOverrides({ images: { blockImages: true } });
      const requests: string[] = [];
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("Agent", { ...fork, resume })),
        fauxAssistantMessage("child reply"),
        fauxAssistantMessage("parent reply"),
      ].map(response => (context: Context) => { requests.push(JSON.stringify(context.messages)); return response; }));
      await session.prompt("delegate");
      expect(requests).toHaveLength(3);
      for (const request of requests) {
        expect(request).not.toContain(image.data);
        expect(request).toContain("Image reading is disabled.");
      }
    } finally {
      await close(session);
    }
  });

  it.each(["spawn", "resume"])("reports a failed retry after compaction shortens the fork history (%s)", async mode => {
    const parent = SessionManager.create(cwd, join(cwd, "sessions"));
    // Leave enough history for pi to discard whole turns on overflow.
    for (let i = 0; i < 45; i++) {
      parent.appendMessage({ role: "user", content: "x".repeat(4300), timestamp: Date.now() });
      parent.appendMessage(fauxAssistantMessage("prior answer"));
    }
    const session = await start(parent);
    try {
      let resume: string | undefined;
      if (mode === "resume") {
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall("Agent", fork)),
          fauxAssistantMessage("previous fork reply"),
          fauxAssistantMessage("parent answer"),
        ]);
        await session.prompt("start");
        resume = latestAgentRecordEntries(parent.getBranch())[0].id;
      }
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("Agent", { ...fork, resume })),
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }),
        fauxAssistantMessage("short summary"),
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "retry failed" }),
        fauxAssistantMessage("done"),
      ]);
      await session.prompt("delegate");
      const [record] = latestAgentRecordEntries(parent.getBranch());
      const child = SessionManager.open(record.sessionFile!);
      expect(child.getBranch().some(entry => entry.type === "compaction")).toBe(true);
      expect(child.buildSessionContext().messages.at(-1)).toMatchObject({ stopReason: "error", errorMessage: "retry failed" });
      expect(record).toMatchObject({ status: "error", error: "retry failed" });
      expect(record.result?.trim() || "").toBe("");
      expect(JSON.stringify(session.messages.at(-2))).toContain("retry failed");
    } finally {
      await close(session);
    }
  });

  it.each(["fork", "Explore"])("sends independent OpenAI IDs for %s except for fork cache affinity", async type => {
    // Let pi's real Responses adapter serialize the requests, but never contact OpenAI.
    const model = getModel("openai", "gpt-5.4");
    const backend = fauxModelBackend(model);
    backend.modelRuntime.streamSimple = (_model: unknown, context: Context, options: SimpleStreamOptions) =>
      streamSimple(model, context, { ...options, apiKey: "offline" });
    const requests: { headers: Headers; key: string }[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      requests.push({ headers: new Headers(init.headers), key: JSON.parse(String(init.body)).prompt_cache_key });
      const item = requests.length === 1
        ? { type: "function_call", id: "fc_1", call_id: "call_1", name: "Agent", arguments: JSON.stringify({ ...fork, subagent_type: type }) }
        : { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "done" }] };
      const events = [
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { status: "completed", output: [item] } },
      ];
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const session = await start(SessionManager.inMemory(cwd), model, backend);
    try {
      await session.prompt("delegate once");
      expect(session.getLastAssistantText()).toBe("done");
      expect(requests).toHaveLength(3);
      const [parent, child, followUp] = requests;
      expect(parent.key).toBe(session.sessionId);
      expect(child.key).toBeTruthy();
      expect(child.key).not.toBe(parent.key);
      expect(child.headers.get("x-client-request-id")).toBe(child.key);
      expect(followUp.key).toBe(parent.key);
      if (parent.headers.has("session-id")) {
        expect(child.headers.get("session-id")).toBe(type === "fork" ? parent.key : child.key);
      } else {
        // pi-ai before 1.5.1 uses a different header. Do not add a second one.
        expect(child.headers.get("session_id")).toBe(child.key);
        expect(child.headers.has("session-id")).toBe(false);
      }
    } finally {
      await close(session);
    }
  });

  it.each([{ isolation: "worktree" }, { isolated: true }, { schedule: "+5m" }])("refuses incompatible options %j before starting work", async options => {
    const session = await start(SessionManager.inMemory(cwd));
    faux.setResponses([fauxAssistantMessage(fauxToolCall("Agent", { ...fork, ...options })), fauxAssistantMessage("done")]);
    try {
      await session.prompt("try");
      expect(JSON.stringify(session.messages.at(-2))).toContain("A fork requires");
      expect(latestAgentRecordEntries(session.sessionManager.getBranch())).toEqual([]);
    } finally {
      await close(session);
    }
  });

  it.each(["per-parent", "flat", "off"] as const)("saves just the active branch and resumes only the fork (%s)", async layout => {
    const parent = SessionManager.create(cwd, join(cwd, "sessions"));
    const root = parent.appendMessage({ role: "user", content: "shared history", timestamp: Date.now() });
    parent.appendMessage({ role: "user", content: "abandoned branch", timestamp: Date.now() });
    parent.branch(root);
    const first = await start(parent);
    setRememberAgents(layout !== "off");
    if (layout !== "off") setSessionLayout(layout);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Agent", fork)),
      fauxAssistantMessage("fork reply"),
      fauxAssistantMessage("later parent reply"),
    ]);
    try {
      await first.prompt("start");
    } finally {
      await close(first);
    }
    const [saved] = latestAgentRecordEntries(parent.getBranch());
    expect(saved).toMatchObject({ fork: true, result: "fork reply", handle: "fork" });
    if (layout === "off") {
      expect(saved.sessionFile).toBeUndefined();
      return;
    }
    const file = saved.sessionFile!;
    expect(dirname(file)).toBe(layout === "flat" ? join(cwd, "flat") : join(cwd, "sessions", parent.getSessionId()));
    const copy = SessionManager.open(file);
    expect(copy.getHeader()?.parentSession).toBe(parent.getSessionFile());
    expect(copy.getSessionId()).not.toBe(parent.getSessionId());
    expect(readFileSync(file, "utf8")).not.toContain("abandoned branch");
    const second = await start(SessionManager.open(parent.getSessionFile()!));
    let resumed = "";
    const resume = layout === "flat" ? saved.handle : saved.id;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("Agent", { ...fork, resume, subagent_type: "Explore", prompt: "continue here" })),
      context => { resumed = JSON.stringify(context.messages); return fauxAssistantMessage("follow-up reply"); },
      fauxAssistantMessage("done"),
    ]);
    try {
      await second.prompt("resume");
      expect(resumed).toContain("continue here");
      expect(resumed).toContain("fork reply");
      expect(resumed.split("shared history")).toHaveLength(2);
      expect(resumed).not.toContain("later parent reply");
      expect(readFileSync(file, "utf8")).toContain("follow-up reply");
    } finally {
      await close(second);
    }
  });
});
