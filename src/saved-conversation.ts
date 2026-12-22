import { statSync } from "node:fs";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "./types.js";

/** A saved conversation has messages to replay, but no running extensions. */
export type ConversationSource = AgentSession | Pick<AgentSession, "messages" | "sessionManager">;

export function savedSession(file: string | undefined, checkpoint: AgentRecord["released"]): SessionManager | undefined {
  if (!file || !checkpoint) return undefined;
  try {
    if (!statSync(file).isFile()) return undefined;
    const saved = SessionManager.open(file);
    if (saved.getSessionId() === checkpoint.sessionId && saved.getLeafId() === checkpoint.leafId) return saved;
  } catch {
    // The user may have moved the file, or the last turn may not have flushed.
  }
  return undefined;
}

/** Read on demand only. Caching the messages on the record would pin them again. */
export function conversationSource(record: AgentRecord): ConversationSource | undefined {
  if (record.session) return record.session;
  const sessionManager = savedSession(record.sessionFile, record.released);
  if (!sessionManager) return undefined;
  return { sessionManager, messages: sessionManager.buildSessionContext().messages };
}
