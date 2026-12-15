import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { installCacheRetention } from "../src/cache-retention.js";

/** A session whose stream function records the options of each call. */
function fakeSession(model: unknown = "model") {
  const inner = vi.fn((_model: unknown, _context: unknown, _options?: SimpleStreamOptions) => "stream");
  const session = { sessionId: "child", agent: { streamFunction: inner } } as unknown as AgentSession;
  const call = (options?: SimpleStreamOptions) =>
    (session.agent.streamFunction as unknown as typeof inner)(model, "context", options);
  return { session, inner, call };
}

describe("installCacheRetention", () => {
  it("supplies the retention on a call that sets none, keeping the other options", () => {
    const { session, inner, call } = fakeSession();
    installCacheRetention(session, "short");

    expect(call({ sessionId: "s1" })).toBe("stream");
    expect(inner).toHaveBeenCalledWith("model", "context", { sessionId: "s1", cacheRetention: "short" });
  });

  it("supplies it when the call passes no options at all", () => {
    const { session, inner, call } = fakeSession();
    installCacheRetention(session, "long");

    call(undefined);
    expect(inner).toHaveBeenCalledWith("model", "context", { cacheRetention: "long" });
  });

  it("keeps a retention the call sets itself — compaction's none included", () => {
    const { session, inner, call } = fakeSession();
    installCacheRetention(session, "long");

    call({ cacheRetention: "none" });
    expect(inner).toHaveBeenCalledWith("model", "context", { cacheRetention: "none" });
  });

  it("inherit installs nothing", () => {
    const { session, inner } = fakeSession();
    installCacheRetention(session, "inherit");

    expect(session.agent.streamFunction).toBe(inner);
  });
});

describe("fork cache affinity", () => {
  const model = { provider: "openai", api: "openai-responses" };
  const url = "https://api.openai.com/v1/responses";

  it("changes only the default session-id on direct OpenAI requests, without mutating the caller's headers", async () => {
    const { session, inner, call } = fakeSession(model);
    const send = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response());
    installCacheRetention(session, "short", "parent");
    call({ sessionId: "child", fetch: send });
    const options = inner.mock.calls[0][2]!;
    expect(options).toMatchObject({ sessionId: "child", cacheRetention: "short" });
    const headers = new Headers({ "Session-Id": "child", "x-client-request-id": "child" });
    await options.fetch!(url, { headers, body: "original" });
    const sent = send.mock.calls[0][1]!;
    expect(new Headers(sent.headers).get("session-id")).toBe("parent");
    expect(new Headers(sent.headers).get("x-client-request-id")).toBe("child");
    expect(sent.body).toBe("original");
    expect(headers.get("session-id")).toBe("child");
  });

  it.each([
    [url, { "session-id": "custom" }],
    [url, { session_id: "child" }],
    ["https://proxy.example/v1/responses", { "session-id": "child" }],
  ] as const)("keeps custom routing, legacy headers and proxies unchanged: %s %j", async (target, headers) => {
    const { session, inner, call } = fakeSession(model);
    const send = vi.fn(async () => new Response());
    installCacheRetention(session, "inherit", "parent");
    call({ sessionId: "child", fetch: send });
    await inner.mock.calls[0][2]!.fetch!(target, { headers });
    expect(send).toHaveBeenCalledWith(target, { headers });
  });

  it.each([
    [model, "none", { sessionId: "child" }],
    [model, "long", { sessionId: "child", cacheRetention: "none" }],
    [model, "short", { sessionId: "summary" }],
    [{ ...model, provider: "proxy" }, "inherit", { sessionId: "child" }],
    [{ ...model, api: "openai-codex-responses" }, "inherit", { sessionId: "child" }],
  ] as const)("does not intercept unrelated or uncached calls: %j %s %j", (target, retention, options) => {
    const { session, inner, call } = fakeSession(target);
    installCacheRetention(session, retention, "parent");
    call(options);
    expect(inner.mock.calls[0][2]?.fetch).toBeUndefined();
  });
});
