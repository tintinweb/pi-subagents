import { AsyncLocalStorage } from "node:async_hooks";
import { type CredentialStore, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type AgentSession, type CreateAgentSessionOptions, createAgentSession, type ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * Marks resource loading/session construction performed for a subagent. This is
 * async-context-local so concurrent top-level extension work is unaffected.
 */
const childSessionContext = new AsyncLocalStorage<boolean>();

export function inChildSessionContext(): boolean {
  return childSessionContext.getStore() === true;
}

export function runInChildSessionContext<T>(fn: () => Promise<T>): Promise<T> {
  return childSessionContext.run(true, fn);
}

// Ownership is per session, not per runtime: an isolated grandchild can borrow
// its parent's runtime, but must never retire it when that grandchild goes away.
const ownedRuntimes = new WeakMap<AgentSession, ModelRuntime>();

async function retire(runtime: ModelRuntime): Promise<void> {
  // Newer pi versions stop background OAuth refreshes here. 1.1.0 has no dispose.
  try {
    if ("dispose" in runtime && typeof runtime.dispose === "function") await runtime.dispose();
  } catch { /* best effort: never mask a startup error or interrupt manager teardown */ }
}

export async function disposeChildModelRuntime(session: AgentSession | undefined): Promise<void> {
  if (!session) return;
  const runtime = ownedRuntimes.get(session);
  if (!runtime) return;
  ownedRuntimes.delete(session);
  await retire(runtime);
}

/**
 * Pi flushes factory registrations during createAgentSession. Extensions can
 * also register providers later (e.g. session_start). Both can capture their
 * own pi or ctx, so even temporarily installing them on the parent's runtime
 * can send a concurrent turn to the wrong session, then a stale one (#513).
 */
export async function createChildSession(
  registry: ExtensionContext["modelRegistry"],
  noExtensions: boolean,
  options: CreateAgentSessionOptions,
) {
  // Pi exposes neither the runtime nor its credential store on the public
  // facade. Reuse the backing store, including SDK-only keys, not a copy of
  // auth.json. modelsPath is undefined when the host opted out of models.json.
  const parent = (registry as unknown as { runtime?: ModelRuntime }).runtime;
  const source = parent as unknown as { credentials?: CredentialStore; modelsPath?: string } | undefined;
  if (noExtensions || !parent || !source?.credentials) {
    // No extension can register anything in isolated mode. Keep its exact
    // provider backend (#151), and leave custom SDK backends without a store alone.
    const inherited = { ...options, modelRegistry: registry, ...(parent && { modelRuntime: parent }) };
    return createAgentSession(inherited);
  }

  const runtime = await ModelRuntime.create({
    credentials: source.credentials,
    modelsPath: source.modelsPath ?? null,
    refreshOnCreate: false,
  });
  try {
    // Parent-only providers (e.g. an inline extension the child loader won't
    // discover) remain usable. A registration by the child shadows only its copy.
    for (const id of parent.getRegisteredProviderIds()) {
      const native = parent.getRegisteredNativeProvider(id);
      const config = parent.getRegisteredProviderConfig(id);
      if (native) runtime.registerNativeProvider(native);
      else if (config) runtime.registerProvider(id, config);
    }
    // Virtual models are not included in getRegisteredProviderIds. Delegate
    // inherited routes until the child's extension installs its own router.
    for (const model of parent.getModels()) {
      if (model.api !== "pi-virtual") continue;
      runtime.registerVirtualModel({
        ...model,
        thinkingLevels: getSupportedThinkingLevels(model),
        route: ({ messages, reason, thinkingLevel, signal, failed, state }) =>
          parent.resolveModel(model, messages, { reason, thinkingLevel, signal, failed: failed?.message, state }),
      });
    }
    // Do the initial offline refresh *after* registering the inherited providers.
    // Session restore checks hasConfiguredAuth synchronously and otherwise falls
    // back to a different model before the registration's async refresh lands.
    await runtime.refresh({ allowNetwork: false });
    const result = await createAgentSession({ ...options, modelRuntime: runtime });
    ownedRuntimes.set(result.session, runtime);
    return result;
  } catch (error) {
    await retire(runtime);
    throw error;
  }
}
