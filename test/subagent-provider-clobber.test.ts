import type { LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { pruneChildProviderRegistrations } from "../src/agent-runner.js";

function makeLoaded(overrides?: Partial<LoadExtensionsResult> & { runtime?: Record<string, unknown> }): LoadExtensionsResult {
  return {
    extensions: [
      { path: "/ext/acp.ts" } as LoadExtensionsResult["extensions"][number],
      { path: "/ext/child-only.ts" } as LoadExtensionsResult["extensions"][number],
    ],
    errors: [],
    runtime: {
      pendingProviderRegistrations: [],
      pendingNativeProviderRegistrations: [],
      pendingVirtualModelRegistrations: [],
      ...overrides?.runtime,
    } as unknown as LoadExtensionsResult["runtime"],
    ...overrides,
  };
}

describe("pruneChildProviderRegistrations", () => {
  it("drops native and legacy provider registrations that already exist on the parent runtime", () => {
    const loaded = makeLoaded({
      runtime: {
        pendingNativeProviderRegistrations: [
          { provider: { id: "acp" }, extensionPath: "/ext/acp.ts" },
          { provider: { id: "child-native" }, extensionPath: "/ext/child-only.ts" },
        ],
        pendingProviderRegistrations: [
          { name: "custom-parent", config: { baseUrl: "https://child.example" }, extensionPath: "/ext/acp.ts" },
          { name: "child-legacy", config: { baseUrl: "https://child.example" }, extensionPath: "/ext/child-only.ts" },
        ],
        pendingVirtualModelRegistrations: [],
      },
    });

    pruneChildProviderRegistrations(loaded, {
      getRegisteredProviderIds: () => ["acp", "custom-parent"],
    });

    const runtime = loaded.runtime as unknown as {
      pendingNativeProviderRegistrations: Array<{ provider: { id: string } }>;
      pendingProviderRegistrations: Array<{ name: string }>;
    };
    expect(runtime.pendingNativeProviderRegistrations.map((r) => r.provider.id)).toEqual(["child-native"]);
    expect(runtime.pendingProviderRegistrations.map((r) => r.name)).toEqual(["child-legacy"]);
  });

  it("drops virtual model registrations that already exist on the parent runtime", () => {
    const loaded = makeLoaded({
      runtime: {
        pendingProviderRegistrations: [],
        pendingNativeProviderRegistrations: [],
        pendingVirtualModelRegistrations: [
          { definition: { provider: "router", id: "existing" }, extensionPath: "/ext/acp.ts" },
          { definition: { provider: "router", id: "child-only" }, extensionPath: "/ext/child-only.ts" },
        ],
      },
    });

    pruneChildProviderRegistrations(loaded, {
      getRegisteredProviderIds: () => [],
      getModel: (provider, id) => (provider === "router" && id === "existing" ? { provider, id } : undefined),
    });

    const runtime = loaded.runtime as unknown as {
      pendingVirtualModelRegistrations: Array<{ definition: { provider: string; id: string } }>;
    };
    expect(runtime.pendingVirtualModelRegistrations.map((r) => `${r.definition.provider}/${r.definition.id}`)).toEqual([
      "router/child-only",
    ]);
  });

  it("drops registrations queued by extensions filtered out of loaded.extensions", () => {
    const loaded = makeLoaded({
      extensions: [{ path: "/ext/child-only.ts" } as LoadExtensionsResult["extensions"][number]],
      runtime: {
        pendingNativeProviderRegistrations: [
          { provider: { id: "excluded-native" }, extensionPath: "/ext/excluded.ts" },
          { provider: { id: "child-native" }, extensionPath: "/ext/child-only.ts" },
        ],
        pendingProviderRegistrations: [
          { name: "excluded-legacy", config: {}, extensionPath: "/ext/excluded.ts" },
          { name: "child-legacy", config: {}, extensionPath: "/ext/child-only.ts" },
        ],
        pendingVirtualModelRegistrations: [
          { definition: { provider: "excluded", id: "vm" }, extensionPath: "/ext/excluded.ts" },
          { definition: { provider: "child", id: "vm" }, extensionPath: "/ext/child-only.ts" },
        ],
      },
    });

    pruneChildProviderRegistrations(loaded, { getRegisteredProviderIds: () => [] });

    const runtime = loaded.runtime as unknown as {
      pendingNativeProviderRegistrations: Array<{ provider: { id: string } }>;
      pendingProviderRegistrations: Array<{ name: string }>;
      pendingVirtualModelRegistrations: Array<{ definition: { provider: string; id: string } }>;
    };
    expect(runtime.pendingNativeProviderRegistrations.map((r) => r.provider.id)).toEqual(["child-native"]);
    expect(runtime.pendingProviderRegistrations.map((r) => r.name)).toEqual(["child-legacy"]);
    expect(runtime.pendingVirtualModelRegistrations.map((r) => `${r.definition.provider}/${r.definition.id}`)).toEqual([
      "child/vm",
    ]);
  });

  it("is a safe no-op when parentRegistry or pending arrays are absent", () => {
    const loaded = {
      extensions: [],
      errors: [],
      runtime: {},
    } as unknown as LoadExtensionsResult;
    expect(() => pruneChildProviderRegistrations(loaded, undefined)).not.toThrow();
  });
});
