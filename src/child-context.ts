import { AsyncLocalStorage } from "node:async_hooks";
import {
  type CreateAgentSessionOptions,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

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

/** The runner needs to inspect loaded extensions before choosing the session's tools. */
export async function loadChildResources(options: ConstructorParameters<typeof DefaultResourceLoader>[0]) {
  const loader = new DefaultResourceLoader({
    ...options,
    noPromptTemplates: true,
    noThemes: true,
    // Pi appends context files and APPEND_SYSTEM.md even after a prompt override.
    // The caller already chose which parts of the parent's prompt to include.
    noContextFiles: true,
    appendSystemPromptOverride: () => [],
  });
  await runInChildSessionContext(() => loader.reload());
  return loader;
}

export function createChildSession(
  modelRegistry: ExtensionContext["modelRegistry"],
  { thinkingLevel, ...options }: Omit<CreateAgentSessionOptions, "modelRuntime">,
) {
  // ExtensionContext exposes the registry, not the runtime that owns the parent's
  // providers. Keep this private lookup here until pi exposes the runtime directly.
  const { runtime } = modelRegistry as unknown as { runtime?: CreateAgentSessionOptions["modelRuntime"] };
  const sessionOptions = {
    ...options,
    modelRegistry,
    ...(runtime !== undefined && { modelRuntime: runtime }),
    ...(thinkingLevel && { thinkingLevel }),
  };
  return runInChildSessionContext(() => createAgentSession(sessionOptions));
}
