// Prompt-cache retention for subagent sessions. A parent on a 1-hour cache
// (`PI_CACHE_RETENTION=long`) would otherwise make every short-lived child pay
// the 1-hour write rate. Precedence: an explicit per-request value (pi passes
// `none` for compaction and branch summaries) > the agent's `cache_retention`
// frontmatter > the `cacheRetention` setting > pi's own default.

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { CacheRetentionSetting } from "./types.js";

let cacheRetention: CacheRetentionSetting = "inherit";

/** The `cacheRetention` setting; `inherit` leaves pi's default in charge. */
export function getCacheRetention(): CacheRetentionSetting { return cacheRetention; }
/** Set the `cacheRetention` setting. Read at spawn, so it applies to agents started after it. */
export function setCacheRetention(v: CacheRetentionSetting): void { cacheRetention = v; }

/**
 * Supply `retention` on every model call the session makes that doesn't set
 * one itself. Wraps the session's own stream function, so pi's routing, auth
 * and cache warming still run — the warmer sees the value and refreshes on the
 * matching TTL. Install it before `bindExtensions`, so `session_start` handlers
 * already see the wrapped function. Forks also use it for OpenAI cache affinity.
 */
export function installCacheRetention(
  session: AgentSession,
  retention: CacheRetentionSetting = getCacheRetention(),
  forkParentSessionId?: string,
): void {
  if (retention === "inherit" && !forkParentSessionId) return;
  const streamFunction = session.agent.streamFunction;
  session.agent.streamFunction = (model, context, options) => {
    if (retention !== "inherit" && !options?.cacheRetention) options = { ...options, cacheRetention: retention };
    if (
      !forkParentSessionId || model.provider !== "openai" || model.api !== "openai-responses" ||
      options?.cacheRetention === "none" || !options?.sessionId || options.sessionId !== session.sessionId
    ) return streamFunction(model, context, options);

    // 2026-12-14: sharing just session-id allowed prefix reuse without changing pi's session or cache key.
    // Until pi exposes affinity separately, check the final header per request:
    // older pi sends session_id, and extensions can suppress or override routing.
    const { sessionId, fetch: send = globalThis.fetch } = options;
    return streamFunction(model, context, {
      ...options,
      fetch(input, init) {
        if (String(input) !== "https://api.openai.com/v1/responses") return send(input, init);
        const headers = new Headers(init?.headers);
        if (headers.get("session-id") !== sessionId) return send(input, init);
        headers.set("session-id", forkParentSessionId);
        return send(input, { ...init, headers });
      },
    });
  };
}
