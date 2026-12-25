import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// The factory queues this route before createAgentSession. Pi supplies the
// registering extension's context each time the virtual model is resolved.
export default function (pi) {
  pi.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Auto",
    route: (_, ctx) => ({
      model: ctx.modelRegistry.getAll().find(m => m.provider === "openai"),
      thinkingLevel: "off",
      state: ctx.sessionManager.getSessionId(),
    }),
  });

  // A native adapter can register later, then persist response metadata
  // through the pi instance it closed over. No model or network is involved.
  pi.on("session_start", (_, ctx) => {
    const owner = ctx.sessionManager.getSessionId();
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const model = {
      provider: "echo", id: "owner", name: "Owner", api: "echo", baseUrl: "",
      reasoning: false, input: ["text"], cost, contextWindow: 65536, maxTokens: 128,
    };
    const stream = () => {
      pi.appendEntry("echo:response", owner);
      const events = createAssistantMessageEventStream();
      events.push({
        type: "done",
        reason: "stop",
        message: {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: [{ type: "text", text: owner }], stopReason: "stop", timestamp: Date.now(),
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        },
      });
      events.end();
      return events;
    };
    pi.registerProvider({
      id: model.provider, name: "Echo", getModels: () => [model],
      auth: { apiKey: { name: "Echo", resolve: async () => ({ auth: {}, source: "test" }) } },
      stream, streamSimple: stream,
    });
  });
}
