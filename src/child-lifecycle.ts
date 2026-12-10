import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Child-session lifecycle announcements (#332).
 *
 * Permission/policy extensions (e.g. `@gotgenes/pi-permission-system`) learn that an
 * in-process child is a subagent from three one-way broadcasts on `pi.events`, and use
 * them to forward `ask`-state prompts to the interactive parent. Nothing is awaited or
 * returned, and nothing here imports a permission package: with no listener they are a
 * no-op.
 *
 * - `subagents:child:session-created` `{ sessionId, parentSessionId? }` - synchronously,
 *   after the session exists and BEFORE `bindExtensions()` is called.
 * - `subagents:child:bound` `{ sessionId, parentSessionId? }` - after `bindExtensions()`
 *   resolves; never when it throws.
 * - `subagents:child:disposed` `{ sessionId }` - once, at real teardown (the session's
 *   `dispose()`), not after each prompt: a finished child stays resumable.
 */
export interface ChildAnnouncer {
  /** Emit `session-created`. Call before `bindExtensions()`. */
  created(): void;
  /** Emit `bound`. Call only after `bindExtensions()` resolved. */
  bound(): void;
  /** Emit `disposed` once. Safe to call repeatedly. */
  disposed(): void;
}

export function announceChild(
  pi: Pick<ExtensionAPI, "events"> | undefined,
  session: AgentSession,
  parentSessionId: string | undefined,
): ChildAnnouncer {
  const sessionId = session.sessionId;
  const payload = parentSessionId ? { sessionId, parentSessionId } : { sessionId };
  const emit = (channel: string, data: object) => {
    // A listener must never be able to fail a spawn.
    try { pi?.events?.emit(channel, data); } catch { /* ignore */ }
  };
  let created = false;
  let disposed = false;
  const announcer: ChildAnnouncer = {
    created() {
      if (!sessionId || created) return;
      created = true;
      emit("subagents:child:session-created", payload);
    },
    bound() {
      if (!created || disposed) return;
      emit("subagents:child:bound", payload);
    },
    disposed() {
      if (!created || disposed) return;
      disposed = true;
      emit("subagents:child:disposed", { sessionId });
    },
  };

  // Announce teardown from the session's own dispose(), which every removal path
  // (eviction, quit) already reaches, so no caller needs to know about this.
  const originalDispose = session.dispose?.bind(session);
  if (originalDispose) {
    session.dispose = () => {
      try { originalDispose(); } finally { announcer.disposed(); }
    };
  }
  return announcer;
}
