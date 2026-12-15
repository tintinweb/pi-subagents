import { type ExtensionAPI, type ExtensionContext, type InlineExtension, type SessionEntry, SessionManager, type ToolDefinition, type ToolInfo } from "@earendil-works/pi-coding-agent";

/** Capture before queueing: the parent may finish this turn or switch branches before a slot opens. */
export function snapshotFork(pi: ExtensionAPI, ctx: ExtensionContext, reopening: boolean) {
  const active = pi.getActiveTools();
  const tools = pi.getAllTools().filter(t => active.includes(t.name) || t.exposure === "codemode" || t.exposure === "deferred");
  return {
    active,
    tools,
    cwd: ctx.cwd,
    systemPrompt: ctx.getSystemPrompt(),
    blockImages: pi.getSettings().images?.blockImages === true,
    model: reopening ? undefined : ctx.model,
    thinkingLevel: reopening ? undefined : ctx.thinkingLevel,
    parentSessionFile: ctx.sessionManager.getSessionFile(),
    parentSessionId: ctx.sessionManager.getSessionId(),
    // Session entries are append-only. Retain just the active path, not the whole tree.
    branch: reopening ? undefined : ctx.sessionManager.getBranch(),
  };
}

export type ForkSnapshot = ReturnType<typeof snapshotFork>;

/** The parent is still executing this batch. Do not invent results for calls that already finished. */
function closePendingCalls(manager: SessionManager, branch: SessionEntry[]): void {
  const answered = new Set<string>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "toolResult") answered.add(message.toolCallId);
    if (message.role === "user") return;
    if (message.role !== "assistant") continue;
    for (const call of message.content) {
      if (call.type !== "toolCall" || answered.has(call.id)) continue;
      manager.appendMessage({
        role: "toolResult", toolCallId: call.id, toolName: call.name,
        content: [{ type: "text", text: "Pending in the parent session when this conversation was forked." }],
        isError: false, timestamp: Date.now(),
      });
    }
    return;
  }
}

export function seedFork(cwd: string, dir: string | undefined, parentSession: string | undefined, branch: SessionEntry[]): SessionManager {
  let manager: SessionManager;
  if (parentSession) {
    // forkFrom would copy abandoned branches and later turns. Branch a separate
    // manager at the captured leaf so pi owns the new file, header and lineage.
    const leaf = branch.at(-1);
    if (!leaf) throw new Error("Cannot fork an empty parent session.");
    // open() defaults to the source file's directory, not pi's default for this cwd.
    manager = SessionManager.open(parentSession, dir ?? SessionManager.create(cwd).getSessionDir(), cwd);
    manager.createBranchedSession(leaf.id);
  } else {
    manager = SessionManager.inMemory(cwd, undefined, structuredClone(branch));
  }
  closePendingCalls(manager, branch);
  return manager;
}

export function forkStub({ name, description, parameters, exposure }: ToolInfo): ToolDefinition {
  return {
    name, label: name, description, parameters, exposure,
    async execute() {
      throw new Error(`${name} is unavailable in a fork. Return your findings to the parent instead.`);
    },
  };
}

export function forkExtension({ active, systemPrompt, tools }: ForkSnapshot, stubbed: readonly string[]): InlineExtension {
  return {
    name: "pi-subagents-fork",
    hidden: true,
    factory(pi) {
      pi.on("before_agent_start", event => {
        // Host-only tools (e.g. SDK tools) may have no implementation here. Keep
        // their declarations without ever calling back into the parent session.
        // A different source under the same name isn't equivalent: e.g. the
        // parent's restricted bash replacement must not turn into unrestricted bash.
        const sources = new Map(pi.getAllTools().map(t => [t.name, t.sourceInfo.path]));
        for (const tool of tools) {
          if (stubbed.includes(tool.name) || sources.get(tool.name) === tool.sourceInfo.path) continue;
          pi.registerTool(forkStub(tool));
        }
        event.systemPromptOptions.selectedTools = [...active];
        // A loader override alone would append pi's own cwd/model sections a second time.
        return { systemPrompt };
      });
    },
  };
}
