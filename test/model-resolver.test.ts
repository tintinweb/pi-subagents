import { describe, expect, it } from "vitest";
import {
  describeModel,
  type ModelRegistry,
  modelOrInherit,
  pinFallbackNote,
  resolveModel,
  resolveSpawnModel,
  unavailablePinLabel,
} from "../src/model-resolver.js";

// Mock model entries matching typical pi model registry shape
const MODELS = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
];

function makeRegistry(models = MODELS, available?: typeof MODELS): ModelRegistry {
  return {
    find(provider: string, modelId: string) {
      return models.find(m => m.provider === provider && m.id === modelId);
    },
    getAll() {
      return models;
    },
    getAvailable: available ? () => available : undefined,
  };
}

describe("resolveModel", () => {
  describe("exact match (provider/modelId)", () => {
    it("resolves exact provider/modelId", () => {
      const result = resolveModel("anthropic/claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("resolves another exact provider/modelId", () => {
      const result = resolveModel("openai/gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("falls through to fuzzy when exact provider/modelId not found", () => {
      // "anthropic/haiku" is not an exact match, but fuzzy should find it
      const result = resolveModel("anthropic/haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]); // haiku
    });
  });

  describe("fuzzy match — exact id", () => {
    it("matches exact model id without provider", () => {
      const result = resolveModel("claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("is case-insensitive", () => {
      const result = resolveModel("Claude-Opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches exact id for non-anthropic models", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });
  });

  describe("fuzzy match — substring", () => {
    it("matches 'haiku' to claude-haiku model", () => {
      const result = resolveModel("haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });

    it("matches 'sonnet' to claude-sonnet model", () => {
      const result = resolveModel("sonnet", makeRegistry());
      expect(result).toEqual(MODELS[1]);
    });

    it("matches 'opus' to claude-opus model", () => {
      const result = resolveModel("opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'gemini' to gemini model", () => {
      const result = resolveModel("gemini", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });

    it("is case-insensitive for substring", () => {
      const result = resolveModel("HAIKU", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — separator equivalence (dash vs dot)", () => {
    // id uses dashes and the name carries no version number — the case that
    // failed before separators were normalized (the "4.5" token couldn't be
    // found anywhere, so the dotted query matched nothing).
    const HAIKU = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const dashReg = makeRegistry([HAIKU]);

    it("matches a dotted query to a dashed id", () => {
      expect(resolveModel("claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dotted provider/id query to a dashed id", () => {
      expect(resolveModel("anthropic/claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dashed query to a dotted id", () => {
      expect(resolveModel("gemini-2-5-pro", makeRegistry())).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — trailing date-stamp is optional", () => {
    // A date-pinned config (e.g. an agent's frontmatter, or a shipped default)
    // should still resolve when the registry lists the model without the stamp.
    const HAIKU_DASH = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const HAIKU_DOT = { id: "claude-haiku-4.5", name: "Claude Haiku", provider: "anthropic" };

    it("matches a dated provider/id config to an undated registry id", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DASH]))).toEqual(HAIKU_DASH);
    });

    it("matches a dated config to an undated *dotted* registry id (date + separator)", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DOT]))).toEqual(HAIKU_DOT);
    });

    it("still prefers an exact dated id when the registry has it", () => {
      const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([dated]))).toEqual(dated);
    });
  });

  describe("provider fallback (prefer named provider, else any)", () => {
    const gatewayHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
    const anthropicHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };

    it("falls back to another provider when the named one lacks the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku]))).toEqual(gatewayHaiku);
    });

    it("prefers the named provider when it has the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku, anthropicHaiku]))).toEqual(anthropicHaiku);
    });

    it("prefers the named provider when it has the model under another spelling", () => {
      // A dated pin skips the exact match, so the preference is the ranking's.
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([gatewayHaiku, anthropicHaiku]))).toEqual(
        anthropicHaiku,
      );
    });

    it("still errors when no provider has the model", () => {
      expect(typeof resolveModel("anthropic/nonexistent-xyz", makeRegistry([gatewayHaiku]))).toBe("string");
    });
  });

  describe("a registered model id resolves only to the same model (#480)", () => {
    // A pinned provider that is registered but has no auth must not hand the
    // caller a different model from an unrelated provider: the loose bare-id
    // retry scored "glm-5.3-flash:cloud" as a substring match for "glm-5.3" and
    // reported the substitution as a successful resolution.
    const pinned = { id: "glm-5.3", name: "GLM 5.3", provider: "opencode-go" };
    const flash = { id: "glm-5.3-flash:cloud", name: "GLM 5.3 Flash", provider: "ollama-cloud" };

    it("errors instead of resolving a registered pin to another provider's model", () => {
      const result = resolveModel("opencode-go/glm-5.3", makeRegistry([pinned, flash], [flash]));
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "opencode-go/glm-5.3"');
      expect(result).toContain("registered but not available");
      // The refused candidate is named, so the reader sees what nearly ran.
      expect(result).toContain('A different model, "ollama-cloud/glm-5.3-flash:cloud"');
    });

    it("still accepts the same id under another provider", () => {
      const gateway = { id: "glm-5.3", name: "GLM 5.3", provider: "ollama-cloud" };
      expect(resolveModel("opencode-go/glm-5.3", makeRegistry([pinned, gateway], [gateway]))).toEqual(gateway);
    });

    it("still accepts a gateway-path pin onto the vendor's bare id", () => {
      // Gateway catalogs namespace ids by vendor (OpenRouter serves Claude as
      // "anthropic/claude-sonnet-4"), so the same model reaches the check with a
      // vendor prefix on one side only.
      const vendor = { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" };
      const gateway = {
        id: "anthropic/claude-sonnet-4",
        name: "Anthropic: Claude Sonnet 4",
        provider: "openrouter",
      };
      expect(resolveModel("openrouter/anthropic/claude-sonnet-4", makeRegistry([gateway, vendor], [vendor]))).toEqual(
        vendor,
      );
    });

    it("still accepts a vendor pin onto the gateway's vendor-prefixed id", () => {
      const gateway = {
        id: "anthropic/claude-sonnet-4.6",
        name: "Anthropic: Claude Sonnet 4.6",
        provider: "openrouter",
      };
      const vendor = { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" };
      expect(resolveModel("anthropic/claude-sonnet-4-6", makeRegistry([vendor, gateway], [gateway]))).toEqual(gateway);
    });

    it("still accepts a dated pin resolving to the same undated id under another provider", () => {
      const gateway = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([gateway]))).toEqual(gateway);
    });

    it("still accepts a fuzzy name under another provider when the named provider is absent", () => {
      const gateway = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
      expect(resolveModel("anthropic/haiku", makeRegistry([gateway]))).toEqual(gateway);
    });

    it("does not claim another provider's model is a registered-but-unavailable pin", () => {
      // "glm-5.3" is registered under a provider the caller never named, so the
      // reason must report the refused candidate without asserting that the
      // named provider holds the model.
      const result = resolveModel("nowhere/glm-5.3", makeRegistry([pinned, flash], [flash]));
      expect(typeof result).toBe("string");
      expect(result).not.toContain("registered but not available");
      expect(result).toContain('A different model, "ollama-cloud/glm-5.3-flash:cloud"');
    });

    it("refuses a lookalike for a registered id named without a provider", () => {
      // The bare spelling is the same request: "glm-5.3" names a registered
      // model, so "glm-5.3-flash:cloud" must not stand in for it.
      const result = resolveModel("glm-5.3", makeRegistry([pinned, flash], [flash]));
      expect(typeof result).toBe("string");
      expect(result).toContain("registered but not available");
      expect(result).toContain('A different model, "ollama-cloud/glm-5.3-flash:cloud"');
    });

    it("resolves a registered id named without a provider under any provider that serves it", () => {
      const gateway = { id: "glm-5.3", name: "GLM 5.3", provider: "ollama-cloud" };
      expect(resolveModel("glm-5.3", makeRegistry([pinned, flash, gateway], [flash, gateway]))).toEqual(gateway);
    });

    it("refuses a same-provider lookalike for a registered id", () => {
      // The rule holds whichever provider offers the lookalike.
      const mini = { id: "gpt-4o-mini", name: "GPT 4o mini", provider: "openai" };
      const exact = { id: "gpt-4o", name: "GPT 4o", provider: "openai" };
      const result = resolveModel("openai/gpt-4o", makeRegistry([exact, mini], [mini]));
      expect(typeof result).toBe("string");
      expect(result).toContain("registered but not available");
      expect(result).toContain('A different model, "openai/gpt-4o-mini"');
    });

    it("keeps a dated pin on its own snapshot when the undated alias is also available", () => {
      const alias = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
      const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("claude-haiku-4-5-20251001", makeRegistry([alias, dated]))).toEqual(dated);
    });

    it("keeps a gateway-spelled dated pin on its own snapshot", () => {
      const alias = { id: "openai/gpt-4o", name: "OpenAI: GPT-4o", provider: "openrouter" };
      const dated = { id: "openai/gpt-4o-2024-08-06", name: "OpenAI: GPT-4o (2024-08-06)", provider: "openrouter" };
      expect(resolveModel("gpt-4o-2024-08-06", makeRegistry([alias, dated]))).toEqual(dated);
    });

    it("matches a registered id without a version number loosely when no provider serves it", () => {
      // A family name, as "haiku" is; OpenRouter's "~anthropic/claude-opus-latest"
      // router must not make "claude-opus" a pin only that router can serve.
      const vercel = { id: "mistral/codestral", name: "Codestral", provider: "vercel-ai-gateway" };
      const latest = { id: "codestral-latest", name: "Codestral (latest)", provider: "mistral" };
      expect(resolveModel("codestral", makeRegistry([vercel, latest], [latest]))).toEqual(latest);
      const router = { id: "~anthropic/claude-opus-latest", name: "Anthropic: Claude Opus (latest)", provider: "openrouter" };
      const opus = { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" };
      expect(resolveModel("claude-opus", makeRegistry([router, opus], [opus]))).toEqual(opus);
    });

    it("says a registered id without a version number is not available when nothing matches it", () => {
      const routed = { id: "deepseek/deepseek-chat", name: "DeepSeek: DeepSeek V3", provider: "openrouter" };
      const flash = { id: "deepseek-flash", name: "DeepSeek Flash", provider: "deepseek" };
      expect(resolveModel("openrouter/deepseek-chat", makeRegistry([routed, flash], [flash]))).toContain(
        "registered but not available",
      );
    });

    it("does not read a -latest alias as another provider's id of that name", () => {
      // OpenRouter's mistral-large is the original; Mistral's -latest is Large 3.
      const original = { id: "mistralai/mistral-large", name: "Mistral Large", provider: "openrouter" };
      const latest = { id: "mistral-large-latest", name: "Mistral Large 3 (latest)", provider: "mistral" };
      expect(resolveModel("mistral-large-latest", makeRegistry([original, latest], [original]))).toMatch(/^Model not found: /);
    });

    it("keeps a dated pin on its own snapshot when another snapshot is also available", () => {
      const older = { id: "claude-haiku-4-5-20250101", name: "Claude Haiku 4.5", provider: "anthropic" };
      const pinnedSnapshot = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("claude-haiku-4-5-20251001", makeRegistry([older, pinnedSnapshot]))).toEqual(pinnedSnapshot);
    });
  });

  describe("a registered model id matches the same model in each provider's spelling", () => {
    // Spellings copied from pi's catalog. A user with only one of these
    // providers authenticated must still get the model a vendor pin names.
    const anthropicHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
    const bedrockHaiku = {
      id: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      name: "Claude Haiku 4.5 (US)",
      provider: "amazon-bedrock",
    };
    const anthropicOpus = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
    // Names as in pi's catalog: they do not spell the id, so only the id can match.
    const bedrockOpus = { id: "global.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6 (Global)", provider: "amazon-bedrock" };
    const copilotHaiku = { id: "claude-haiku-4.5", name: "Claude Haiku 4.5", provider: "github-copilot" };
    const openrouterNova = { id: "amazon/nova-lite-v1", name: "Amazon: Nova Lite", provider: "openrouter" };
    const bedrockNova = { id: "amazon.nova-lite-v1:0", name: "Nova Lite", provider: "amazon-bedrock" };
    const catalog = [anthropicHaiku, bedrockHaiku, anthropicOpus, bedrockOpus, copilotHaiku, openrouterNova, bedrockNova];
    const only = (...available: typeof catalog) => makeRegistry(catalog, available);

    it("reaches Bedrock's region-prefixed, API-versioned id", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", only(bedrockHaiku))).toEqual(bedrockHaiku);
      expect(resolveModel("claude-haiku-4-5", only(bedrockHaiku))).toEqual(bedrockHaiku);
    });

    it("reaches Bedrock's id whose API version has no minor part", () => {
      expect(resolveModel("anthropic/claude-opus-4-6", only(bedrockOpus))).toEqual(bedrockOpus);
    });

    it("prefers Bedrock's global profile over a geography-bound one", () => {
      // Catalog order. "au." etc. are invokable only from their own regions.
      const variants = ["au", "eu", "global", "in", "jp", "us"].map(r => ({
        id: `${r}.anthropic.claude-opus-5`,
        name: "Claude Opus 5",
        provider: "amazon-bedrock",
      }));
      const anthropicOpus5 = { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" };
      expect(resolveModel("anthropic/claude-opus-5", makeRegistry([anthropicOpus5, ...variants], variants))).toEqual(
        variants[2],
      );
    });

    it("prefers Bedrock's unprefixed id over a geography-bound one", () => {
      const au = { id: "au.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5", provider: "amazon-bedrock" };
      const plain = { id: "anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5", provider: "amazon-bedrock" };
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([anthropicHaiku, au, plain], [au, plain]))).toEqual(plain);
    });

    it("keeps a version that is part of the model's name elsewhere", () => {
      // Nova's "-v1" is in OpenRouter's id; Bedrock adds ":0".
      expect(resolveModel("openrouter/amazon/nova-lite-v1", only(bedrockNova))).toEqual(bedrockNova);
    });

    it("reaches Copilot's dotted id", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", only(copilotHaiku))).toEqual(copilotHaiku);
    });

    it("treats a version suffix as a different model outside Bedrock's spelling", () => {
      const v3 = { id: "recraft-v3", name: "Recraft V3", provider: "openrouter" };
      const v4 = { id: "recraft-v4", name: "Recraft V4", provider: "openrouter" };
      expect(typeof resolveModel("openrouter/recraft-v3", makeRegistry([v3, v4], [v4]))).toBe("string");
    });

    it("still refuses a Bedrock lookalike", () => {
      const flash = { id: "zai.glm-5.3-flash-v1:0", name: "GLM 5.3 Flash", provider: "amazon-bedrock" };
      const pinned = { id: "glm-5.3", name: "GLM 5.3", provider: "opencode-go" };
      expect(typeof resolveModel("opencode-go/glm-5.3", makeRegistry([pinned, flash], [flash]))).toBe("string");
    });
  });

  describe("a registered model id matches a provider whose display name spells it", () => {
    // Spellings copied from pi's catalog: these providers name the model in
    // their display name, not in their id.
    const llama = { id: "meta-llama/llama-3.1-8b-instruct", name: "Meta: Llama 3.1 8B Instruct", provider: "openrouter" };
    const bedrockLlama = { id: "meta.llama3-1-8b-instruct-v1:0", name: "Llama 3.1 8B Instruct", provider: "amazon-bedrock" };
    const glm = { id: "glm-5.3", name: "GLM 5.3", provider: "zai" };
    const fireworksGlm = { id: "accounts/fireworks/models/glm-5p3", name: "GLM 5.3", provider: "fireworks" };

    it("reaches Bedrock's and Fireworks' spelling by name", () => {
      expect(resolveModel("openrouter/meta-llama/llama-3.1-8b-instruct", makeRegistry([llama, bedrockLlama], [bedrockLlama]))).toEqual(
        bedrockLlama,
      );
      expect(resolveModel("zai/glm-5.3", makeRegistry([glm, fireworksGlm], [fireworksGlm]))).toEqual(fireworksGlm);
    });

    it("prefers a matching id over a matching name", () => {
      // The catalog names gpt-5.2-pro "GPT 5.2 ".
      const pro = { id: "openai/gpt-5.2-pro", name: "GPT 5.2 ", provider: "vercel-ai-gateway" };
      const plain = { id: "openai/gpt-5.2", name: "GPT 5.2", provider: "vercel-ai-gateway" };
      expect(resolveModel("openai/gpt-5.2", makeRegistry([pro, plain], [pro, plain]))).toEqual(plain);
      expect(resolveModel("openai/gpt-5.2-2025-12-11", makeRegistry([pro, plain], [pro, plain]))).toEqual(plain);
    });
  });

  describe("a model id the catalog does not know never resolves to a lookalike (#480)", () => {
    // Real catalog ids, available. The pins name models newer than the catalog.
    const haiku45 = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
    const haiku55 = { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" };
    const opus46 = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
    const sonnet45 = { id: "claude-sonnet-4-5-20250929", name: "Claude Sonnet 4.5", provider: "anthropic" };
    const llama = { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", provider: "groq" };
    const oss120 = { id: "openai.gpt-oss-120b-1:0", name: "gpt-oss-120b", provider: "amazon-bedrock" };
    const models = [haiku45, haiku55, opus46, sonnet45, llama, oss120];
    const registry = makeRegistry(models);

    it.each([
      ["anthropic/claude-opus-6", "a different version"],
      ["anthropic/claude-sonnet-9", "a version found only inside a date"],
      ["gpt-oss-20b", "a different size"],
    ])("refuses %s (%s)", input => {
      expect(resolveModel(input, registry)).toMatch(/^Model not found: /);
    });

    it.each([
      ["Opus 4.6", opus46],
      ["opus-4.6", opus46],
      ["haiku 5.5", haiku55],
      ["sonnet 4.5", sonnet45],
      ["anthropic/haiku", haiku55],
      ["sonnet 4", sonnet45],
      ["anthropic/claude-haiku-5", haiku55],
    ])("still finds %s by name", (input, model) => {
      expect(resolveModel(input, registry)).toEqual(model);
    });

    it.each([
      ["gpt-6", { id: "gpt-6-sol", name: "GPT-6 Sol", provider: "openai" }],
      ["o4", { id: "o4-mini", name: "o4-mini", provider: "openai" }],
      ["llama 3.3", llama],
    ])("refuses %s for a model with a word after it, and names the nearest", (input, model) => {
      const result = resolveModel(input, makeRegistry([model]));
      expect(result).toMatch(/^Model not found: /);
      expect(result).toContain(`the nearest is "${model.provider}/${model.id}"`);
    });

    it("refuses a different date stamp, but not a missing one", () => {
      const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      const undated = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("claude-haiku-4-5-20990101", makeRegistry([dated]))).toMatch(/^Model not found: /);
      expect(resolveModel("haiku 4.5 20990101", makeRegistry([dated]))).toMatch(/^Model not found: /);
      expect(resolveModel("claude-haiku-4-5-20990101", makeRegistry([undated]))).toEqual(undated);
    });

    it("matches a name past its vendor and a trailing note", () => {
      const free = { id: "apodex/apodex-1.1-mini:free", name: "Apodex: Apodex 1.1 Mini (free)", provider: "openrouter" };
      expect(resolveModel("Apodex 1.1 Mini", makeRegistry([free]))).toEqual(free);
    });

    it("does not run another dated snapshot that a provider names like the pin", () => {
      const pinnedSnapshot = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      const other = { id: "claude-haiku-4-5-20990101", name: "Claude Haiku 4.5", provider: "x" };
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([pinnedSnapshot, other], [other]))).toMatch(
        /^Model not found: /,
      );
    });

    it("never runs another ISO-dated snapshot", () => {
      const pinnedSnapshot = { id: "gpt-4o-2024-05-13", name: "GPT-4o (2024-05-13)", provider: "openai" };
      const other = { id: "gpt-4o-2024-08-06", name: "GPT-4o (2024-08-06)", provider: "azure" };
      expect(resolveModel("gpt-4o-2024-05-13", makeRegistry([pinnedSnapshot, other], [other]))).toMatch(/^Model not found: /);
    });

    it("reads an ISO date stamp as a snapshot of the undated id", () => {
      const undated = { id: "gpt-4o", name: "GPT-4o", provider: "openai" };
      const snapshot = { id: "gpt-4o-2024-08-06", name: "GPT-4o (2024-08-06)", provider: "azure" };
      expect(resolveModel("gpt-4o", makeRegistry([undated, snapshot], [snapshot]))).toEqual(snapshot);
    });

    it("runs a dated pin on the undated id only when no other snapshot is known", () => {
      const undated = { id: "openai/gpt-4o", name: "GPT-4o", provider: "vercel-ai-gateway" };
      const may = { id: "gpt-4o-2024-05-13", name: "GPT-4o (2024-05-13)", provider: "openai" };
      const aug = { id: "gpt-4o-2024-08-06", name: "GPT-4o (2024-08-06)", provider: "openai" };
      expect(resolveModel("gpt-4o-2024-05-13", makeRegistry([undated, may, aug], [undated]))).toMatch(/^Model not found: /);
      expect(resolveModel("gpt-4o-2024-05-13", makeRegistry([undated, may], [undated]))).toEqual(undated);
    });

    it("reads Anthropic's -0 alias as the version it ends", () => {
      const sonnet4 = { id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4", provider: "anthropic" };
      const sonnet45 = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" };
      expect(resolveModel("claude-sonnet-4-0", makeRegistry([sonnet45, sonnet4]))).toEqual(sonnet4);
    });

    it("reads a registered id after a provider named with a space as that id", () => {
      const sonnet4 = { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" };
      const sonnet46 = { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" };
      expect(resolveModel("anthropic claude-sonnet-4", makeRegistry([sonnet4, sonnet46], [sonnet46]))).toMatch(/^Model not found: /);
      expect(resolveModel("anthropic claude-sonnet-4", makeRegistry([sonnet4, sonnet46]))).toEqual(sonnet4);
    });

    it("reads the rest as a name when only another provider registers it as an id", () => {
      // Bedrock's "deepseek.v3-v1:0" is DeepSeek-V3.1; its id spells "v3".
      const own = { id: "deepseek-chat", name: "DeepSeek Chat", provider: "deepseek" };
      const bedrockV31 = { id: "deepseek.v3-v1:0", name: "DeepSeek-V3.1", provider: "amazon-bedrock" };
      const v3 = { id: "deepseek/deepseek-chat", name: "DeepSeek: DeepSeek V3", provider: "openrouter" };
      expect(resolveModel("DeepSeek V3", makeRegistry([own, bedrockV31, v3], [bedrockV31, v3]))).toEqual(v3);
      expect(resolveModel("DeepSeek V3", makeRegistry([own, bedrockV31, v3], [v3]))).toEqual(v3);
    });

    it("matches a family name against models, not a provider's name", () => {
      const glm = { id: "glm-5.3", name: "GLM-5.3", provider: "qwen-token-plan" };
      const qwen = { id: "qwen3.8-max", name: "Qwen3.8 Max", provider: "qwen-token-plan" };
      expect(resolveModel("qwen", makeRegistry([glm, qwen]))).toEqual(qwen);
    });

    it("prefers a model that also holds the provider word leading the name", () => {
      // Catalog order: Devstral first. "medium latest" alone fits both.
      const devstral = { id: "devstral-medium-latest", name: "Devstral 2 (latest)", provider: "mistral" };
      const medium = { id: "mistral-medium-latest", name: "Mistral Medium 3.5 (latest)", provider: "mistral" };
      expect(resolveModel("mistral medium latest", makeRegistry([devstral, medium]))).toEqual(medium);
    });

    it("does not drop part of a version number", () => {
      const glm = { id: "zai-org/GLM-5.3-Flash", name: "GLM 5.3 Flash", provider: "baseten" };
      const qwen = { id: "alibaba/qwen3.5-flash", name: "Qwen 3.5 Flash", provider: "vercel-ai-gateway" };
      expect(resolveModel("3 Flash", makeRegistry([glm]))).toMatch(/^Model not found: /);
      expect(resolveModel("5 flash", makeRegistry([qwen]))).toMatch(/^Model not found: /);
    });

    it("ignores latest on a versioned name", () => {
      const medium = { id: "mistral/mistral-medium-3.5", name: "Mistral Medium Latest", provider: "vercel-ai-gateway" };
      expect(resolveModel("mistral-medium-3.5-latest", makeRegistry([medium]))).toEqual(medium);
    });

    it("does not read a date stamp as a version number", () => {
      // Gateway catalogs often name a model by its id.
      const dated = { id: "claude-sonnet-4-5-20250929", name: "claude-sonnet-4-5-20250929", provider: "opencode" };
      expect(resolveModel("sonnet 4.5", makeRegistry([dated]))).toEqual(dated);
    });

    it("does not count the provider as a word of the model name", () => {
      // mistral-small-latest is not in this catalog; the provider is "mistral".
      const voxtral = { id: "voxtral-small-latest", name: "Voxtral Small (latest)", provider: "mistral" };
      const ring = { id: "Ring-2.6-1T", name: "Ring 2.6 1T", provider: "ant-ling" };
      expect(resolveModel("mistral-small-latest", makeRegistry([voxtral]))).toMatch(/^Model not found: /);
      expect(resolveModel("mistral/mistral-small-latest", makeRegistry([voxtral]))).toMatch(/^Model not found: /);
      expect(resolveModel("ant-ling/Ling-2.6-1T", makeRegistry([ring]))).toMatch(/^Model not found: /);
    });
  });

  describe("a fuzzy name honors the provider it names", () => {
    const anthropicOpus = { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" };
    const bedrockOpus = { id: "global.anthropic.claude-opus-4-1-v1:0", name: "Claude Opus 4.1", provider: "amazon-bedrock" };

    it.each(["anthropic/opus", "anthropic opus"])("keeps %s on the named provider", input => {
      expect(resolveModel(input, makeRegistry([bedrockOpus, anthropicOpus]))).toEqual(anthropicOpus);
    });

    it.each(["anthropic opus 4.6", "anthropic/opus 4.6"])(
      "finds %s under another provider when the named one has no auth",
      input => {
        const anthropic46 = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
        const routed = { id: "anthropic/claude-opus-4.6", name: "Anthropic: Claude Opus 4.6", provider: "openrouter" };
        expect(resolveModel(input, makeRegistry([anthropic46, routed], [routed]))).toEqual(routed);
      },
    );

    it("ignores whitespace around a registered id", () => {
      const o3 = { id: "o3", name: "o3", provider: "openai" };
      const batch = { id: "openai/o3:batch", name: "OpenAI: o3 (batch)", provider: "openrouter" };
      expect(resolveModel(" o3 ", makeRegistry([batch, o3]))).toEqual(o3);
    });

    it("finds the newest release in the line a name gives", () => {
      const opus41 = { id: "claude-opus-4-1", name: "Claude Opus 4.1", provider: "anthropic" };
      const opus47 = { id: "claude-opus-4-7", name: "Claude Opus 4.7", provider: "anthropic" };
      const opus4fast = { id: "claude-opus-4-fast", name: "Claude Opus 4 Fast", provider: "anthropic" };
      const opus5 = { id: "claude-opus-5", name: "Claude Opus 5", provider: "anthropic" };
      const registry = makeRegistry([opus41, opus47, opus4fast, opus5]);
      expect(resolveModel("opus 4", registry)).toEqual(opus47);
      expect(resolveModel("opus", registry)).toEqual(opus5);
      // A family name picks the newest Sonnet, not the first or the shortest id.
      const sonnet4 = { id: "anthropic/claude-sonnet-4", name: "Anthropic: Claude Sonnet 4", provider: "openrouter" };
      const sonnet5 = { id: "anthropic/claude-sonnet-5", name: "Anthropic: Claude Sonnet 5", provider: "openrouter" };
      const sonnet37 = { id: "anthropic/claude-3.7-sonnet", name: "Anthropic: Claude 3.7 Sonnet", provider: "openrouter" };
      expect(resolveModel("sonnet", makeRegistry([sonnet4, sonnet37, sonnet5]))).toEqual(sonnet5);
      // Sizes and snapshots are not releases.
      const large2411 = { id: "mistral-large-2411", name: "Mistral Large 24.11", provider: "mistral" };
      const large3 = { id: "mistral-large-3", name: "Mistral Large 3", provider: "mistral" };
      expect(resolveModel("mistral large", makeRegistry([large2411, large3]))).toEqual(large3);
      // A release joined to letters counts: K3 is newer than K2.7, and "kimi k2" is the K2 line.
      const k26 = { id: "kimi-k2.6", name: "Kimi K2.6", provider: "moonshotai" };
      const k27code = { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", provider: "moonshotai" };
      const k3 = { id: "kimi-k3", name: "Kimi K3", provider: "moonshotai" };
      expect(resolveModel("kimi", makeRegistry([k26, k27code, k3]))).toEqual(k3);
      expect(resolveModel("kimi k2", makeRegistry([k26, k27code, k3]))).toEqual(k26);
      // A whole word outranks a newer model that only starts with it.
      const o3mini = { id: "openai/o3-mini", name: "OpenAI: o3 Mini", provider: "openrouter" };
      const minimax = { id: "minimax/minimax-m2.7", name: "MiniMax: MiniMax M2.7", provider: "openrouter" };
      expect(resolveModel("mini", makeRegistry([minimax, o3mini]))).toEqual(o3mini);
    });

    it("prefers the model a name spells over a later release", () => {
      const sonnet5 = { id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic" };
      const sonnet55 = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" };
      const registry = makeRegistry([sonnet55, sonnet5]);
      expect(resolveModel("Claude Sonnet 5", registry)).toEqual(sonnet5);
      expect(resolveModel("sonnet 5", registry)).toEqual(sonnet5);
      const banana = { id: "gemini-2.5-flash-image", name: "Nano Banana", provider: "google" };
      const banana2lite = { id: "gemini-3.1-flash-lite-image", name: "Nano Banana 2 Lite", provider: "google" };
      expect(resolveModel("google/nano-banana", makeRegistry([banana2lite, banana]))).toEqual(banana);
      const orBanana = { id: "google/gemini-2.5-flash-image", name: "Google: Nano Banana (Gemini 2.5 Flash Image)", provider: "openrouter" };
      expect(resolveModel("Nano Banana", makeRegistry([banana2lite, orBanana]))).toEqual(orBanana);
      // OpenRouter's "Vendor: " prefix, and a vendor path written with "-".
      const opus4 = { id: "claude-opus-4", name: "Claude Opus 4", provider: "anthropic" };
      const opus48 = { id: "anthropic/claude-opus-4.8", name: "Anthropic: Claude Opus 4.8", provider: "openrouter" };
      expect(resolveModel("Anthropic: Claude Opus 4", makeRegistry([opus48, opus4]))).toEqual(opus4);
      const commandAPlus = { id: "cohere/command-a-plus", name: "Cohere: Command A+", provider: "openrouter" };
      const commandA = { id: "cohere/command-a", name: "Command A", provider: "vercel-ai-gateway" };
      expect(resolveModel("cohere-command-a", makeRegistry([commandAPlus, commandA]))).toEqual(commandA);
    });

    it("finds for a name of several words without a version only models it ends", () => {
      const audioMini = { id: "openai/gpt-audio-mini", name: "OpenAI: GPT Audio Mini", provider: "openrouter" };
      const commandAPlus = { id: "cohere/command-a-plus", name: "Cohere: Command A+", provider: "openrouter" };
      const deciderFlash = { id: "~perplexity/pplx-decider-flash-latest:free", name: "Perplexity: Decider Flash Latest (free)", provider: "openrouter" };
      const registry = makeRegistry([audioMini, commandAPlus, deciderFlash]);
      expect(resolveModel("openrouter/openai/gpt-audio", registry)).toMatch(/^Model not found: /);
      expect(resolveModel("cohere/command-a", registry)).toMatch(/^Model not found: /);
      expect(resolveModel("openrouter/~perplexity/pplx-decider-latest:free", registry)).toMatch(/^Model not found: /);
      expect(resolveModel("Decider Latest", registry)).toMatch(/^Model not found: /);
      // One word must be a whole word of the model: "mo" is no part of "moonshotai".
      const mo = { id: "modaic/mo", name: "Mo", provider: "vercel-ai-gateway" };
      const k3 = { id: "moonshotai/kimi-k3", name: "MoonshotAI: Kimi K3", provider: "openrouter" };
      expect(resolveModel("mo", makeRegistry([mo, k3], [k3]))).toMatch(/^Model not found: /);
      // Sizes are not words of the name.
      const voxtral = { id: "mistral.voxtral-small-24b-2507", name: "Voxtral Small 24B 2507", provider: "amazon-bedrock" };
      expect(resolveModel("Voxtral Small", makeRegistry([voxtral]))).toEqual(voxtral);
      // Version, size and date words may sit anywhere: "qwen max" is Qwen3.8 Max.
      const qwenMax = { id: "qwen3.8-max", name: "Qwen3.8 Max", provider: "opencode" };
      expect(resolveModel("qwen max", makeRegistry([qwenMax]))).toEqual(qwenMax);
      const novaMicro = { id: "amazon.nova-micro-v1:0", name: "Nova Micro", provider: "amazon-bedrock" };
      expect(resolveModel("Amazon Nova Micro", makeRegistry([novaMicro]))).toEqual(novaMicro);
      // OpenRouter's router "~" is not part of the name.
      const flash = { id: "~deepseek/deepseek-flash-latest", name: "DeepSeek: DeepSeek Flash Latest", provider: "openrouter" };
      const v4flash = { id: "~deepseek/deepseek-v4-flash-latest", name: "DeepSeek: DeepSeek V4 Flash Latest", provider: "openrouter" };
      expect(resolveModel("~deepseek-flash-latest", makeRegistry([v4flash, flash]))).toEqual(flash);
    });

    it("leaves a named provider that has only a later release for the model the name spells", () => {
      const m27 = { id: "MiniMax-M2.7", name: "MiniMax-M2.7", provider: "minimax" };
      const m2 = { id: "minimax/minimax-m2", name: "MiniMax: MiniMax M2", provider: "openrouter" };
      expect(resolveModel("minimax m2", makeRegistry([m27, m2]))).toEqual(m2);
      expect(resolveModel("minimax m2", makeRegistry([m27]))).toEqual(m27);
    });

    it("finds another host's model that a vendor-led name spells exactly", () => {
      const oss = { id: "gpt-oss-120b", name: "GPT OSS 120B", provider: "cerebras" };
      const chat = { id: "gpt-5-chat-latest", name: "GPT-5 Chat Latest", provider: "openai" };
      const openaiOwn = { id: "gpt-5", name: "GPT-5", provider: "openai" };
      const registry = makeRegistry([openaiOwn, oss, chat], [oss, chat]);
      expect(resolveModel("OpenAI GPT OSS 120B", registry)).toEqual(oss);
      expect(resolveModel("deepseek chat", makeRegistry([{ id: "deepseek-chat", name: "DeepSeek Chat", provider: "deepseek" }, chat], [chat]))).toMatch(
        /^Model not found: /,
      );
    });

    it("matches a name only at the start of a word", () => {
      const diffusion = { id: "google/diffusiongemma-26b-a4b-it", name: "DiffusionGemma 26B A4B IT", provider: "nvidia" };
      const gemini = { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" };
      expect(resolveModel("fusion", makeRegistry([diffusion]))).toMatch(/^Model not found: /);
      expect(resolveModel("mini", makeRegistry([gemini]))).toMatch(/^Model not found: /);
    });

    it("looks past a space-named provider to the vendor's own model served elsewhere", () => {
      const anthropic46 = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
      const opencode = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "opencode" };
      expect(resolveModel("anthropic opus 4.6", makeRegistry([anthropic46, opencode], [opencode]))).toEqual(opencode);
    });

    it("looks past a space-named provider to a provider of that vendor", () => {
      const google = { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" };
      const vertex = { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google-vertex" };
      expect(resolveModel("google gemini 2.5 pro", makeRegistry([google, vertex], [vertex]))).toEqual(vertex);
    });

    it("looks past a space-named provider only for models that carry its name", () => {
      // The named providers are in pi's catalog but have no auth.
      const deepseekFlash = { id: "deepseek-flash", name: "DeepSeek Flash", provider: "deepseek" };
      const grok = { id: "grok-4", name: "Grok 4", provider: "xai" };
      const gptChat = { id: "gpt-5-chat-latest", name: "GPT-5 Chat", provider: "openai" };
      const o3mini = { id: "o3-mini", name: "o3-mini", provider: "openai" };
      const registry = makeRegistry([deepseekFlash, grok, gptChat, o3mini], [gptChat, o3mini]);
      expect(resolveModel("deepseek chat", registry)).toMatch(/^Model not found: /);
      expect(resolveModel("xai mini", registry)).toMatch(/^Model not found: /);
    });

    it("matches the whole name before the name without its provider", () => {
      // pi's deepseek provider does not list deepseek-chat; "chat" alone fits GPT.
      const deepseekFlash = { id: "deepseek-flash", name: "DeepSeek Flash", provider: "deepseek" };
      const gptChat = { id: "gpt-5-chat-latest", name: "GPT-5 Chat", provider: "azure" };
      const routed = { id: "deepseek/deepseek-chat", name: "DeepSeek: DeepSeek V3", provider: "openrouter" };
      expect(resolveModel("deepseek chat", makeRegistry([deepseekFlash, gptChat, routed]))).toEqual(routed);
    });

    it("prefers a Bedrock id not bound to a geography", () => {
      // Names as in pi's catalog: the shorter one is bound to Australia.
      const au = { id: "au.anthropic.claude-opus-5", name: "Claude Opus 5 (AU)", provider: "amazon-bedrock" };
      const global = { id: "global.anthropic.claude-opus-5", name: "Claude Opus 5 (Global)", provider: "amazon-bedrock" };
      expect(resolveModel("Opus 5", makeRegistry([au, global]))).toEqual(global);
      expect(resolveModel("opus-5", makeRegistry([au, global]))).toEqual(global);
    });
  });

  describe("not-found reason names a pin whose provider has no auth", () => {
    it("separates a registered-but-unavailable pin from a model nobody has", () => {
      // opus and haiku have auth, sonnet does not.
      const available = [MODELS[0], MODELS[2]];
      const result = resolveModel("anthropic/claude-sonnet-4-6", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "anthropic/claude-sonnet-4-6"');
      expect(result).toContain("registered but not available");
    });

    it("keeps the bare message when no registry holds the pin", () => {
      // The prefix and shape are an RPC reply-envelope contract (docs/rpc.md).
      const result = resolveModel("anthropic/does-not-exist", makeRegistry(MODELS));
      expect(result).toBe(
        `Model not found: "anthropic/does-not-exist".\n\nAvailable models:\n${MODELS.map(m => `  ${m.provider}/${m.id}`).sort().join("\n")}`,
      );
    });
  });

  describe("fuzzy match — name contains", () => {
    it("matches 'Opus 4.6' via model name", () => {
      const result = resolveModel("Opus 4.6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'Haiku 4.5' via model name", () => {
      const result = resolveModel("Haiku 4.5", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — multi-part", () => {
    it("matches 'anthropic opus' across provider and id", () => {
      const result = resolveModel("anthropic opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'google pro' across provider and id", () => {
      const result = resolveModel("google pro", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — prefers tighter matches", () => {
    it("prefers exact id over substring", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("substring match prefers shorter model id (tighter fit)", () => {
      // Both opus and sonnet contain their query as substring, but "opus" is a tighter match
      // for "opus" than "sonnet" is for "sonnet" — each should resolve to itself
      expect(resolveModel("opus", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("sonnet", makeRegistry())).toEqual(MODELS[1]);
    });
  });

  describe("no match", () => {
    it("returns error string for unknown model", () => {
      const result = resolveModel("nonexistent-model", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "nonexistent-model"');
      expect(result).toContain("Available models:");
    });

    it("error lists available models", () => {
      const result = resolveModel("xyz", makeRegistry());
      expect(result).toContain("anthropic/claude-opus-4-6");
      expect(result).toContain("openai/gpt-4o");
    });

    it("empty string matches a model (multi-part vacuous truth)", () => {
      // Empty string splits to empty parts; every() on empty array is true
      // Spawn paths read a blank model as none (modelOrInherit)
      const result = resolveModel("", makeRegistry());
      expect(typeof result).toBe("object");
    });
  });

  describe("getAvailable filtering", () => {
    it("uses getAvailable when present (filters to configured models)", () => {
      const available = [MODELS[0], MODELS[2]]; // only opus and haiku
      const result = resolveModel("sonnet", makeRegistry(MODELS, available));
      // sonnet is in getAll but not in getAvailable — should not fuzzy match
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("exact match fails when model is not in getAvailable (no auth)", () => {
      const available = [MODELS[0]]; // only opus available
      const result = resolveModel("anthropic/claude-sonnet-4-6", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("fuzzy matches against available models only", () => {
      const available = [MODELS[2]]; // only haiku available
      const result = resolveModel("haiku", makeRegistry(MODELS, available));
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("ambiguous matches", () => {
    const SIMILAR_MODELS = [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
      { id: "claude-sonnet-4-5-20241022", name: "Claude Sonnet 4.5", provider: "anthropic" },
      { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
    ];

    it("'sonnet' prefers tighter id match (shorter id)", () => {
      const result = resolveModel("sonnet", makeRegistry(SIMILAR_MODELS));
      // "sonnet" is a larger fraction of "claude-sonnet-4-6" than "claude-sonnet-4-5-20241022"
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });

    it("'sonnet 4.5' resolves to the 4.5 model via name", () => {
      const result = resolveModel("sonnet 4.5", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[1]);
    });

    it("'4-6' picks the 4.6 model", () => {
      const result = resolveModel("4-6", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });
  });

  describe("empty registry", () => {
    it("returns error with empty available list", () => {
      const result = resolveModel("haiku", makeRegistry([]));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });
  });
});

describe("resolveSpawnModel", () => {
  const haiku = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
  const parent = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
  const registry = makeRegistry([haiku, parent]);

  it("reads a caller's inherit as no model", () => {
    expect(resolveSpawnModel(undefined, "inherit", parent, registry)).toEqual({ ok: true, model: parent, callerChose: false });
    expect(resolveSpawnModel("haiku", "Inherit", parent, registry)).toMatchObject({ ok: true, model: haiku, callerChose: false });
  });

  it("reads a blank pin or caller model as no model", () => {
    expect(resolveSpawnModel(undefined, "", parent, registry)).toEqual({ ok: true, model: parent, callerChose: false });
    expect(resolveSpawnModel(" ", undefined, parent, registry)).toEqual({ ok: true, model: parent, callerChose: false });
  });

  describe("fallbackModel, when the model asked for cannot run (#480)", () => {
    const sonnet = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" };
    const withSonnet = makeRegistry([haiku, parent, sonnet]);
    const failedPin = (fallback: string | undefined, caller?: string) =>
      resolveSpawnModel("nowhere/zzz-9", caller, parent, withSonnet, fallback);
    const failedCaller = (fallback: string | undefined) =>
      resolveSpawnModel(undefined, "nowhere/zzz-9", parent, withSonnet, fallback);

    it("unset: a pin runs on the parent's model, ignoring the caller's; a caller's model is an error", () => {
      expect(failedPin(undefined, "haiku")).toEqual({ ok: true, model: parent, callerChose: false, unresolved: "nowhere/zzz-9" });
      expect(failedCaller(undefined)).toMatchObject({ ok: false, error: expect.stringContaining('Model not found: "nowhere/zzz-9"') });
    });

    it("parent: both run on the parent's model", () => {
      expect(failedPin("parent", "haiku")).toEqual({ ok: true, model: parent, callerChose: false, unresolved: "nowhere/zzz-9" });
      expect(failedCaller("parent")).toEqual({ ok: true, model: parent, callerChose: false, unresolved: "nowhere/zzz-9" });
      expect(failedCaller("inherit")).toMatchObject({ ok: true, model: parent });
    });

    it("caller: a failed pin counts as no pin", () => {
      expect(failedPin("caller", "haiku")).toEqual({
        ok: true,
        model: haiku,
        input: "haiku",
        callerChose: true,
        unresolved: "nowhere/zzz-9",
      });
      expect(failedPin("caller")).toEqual({ ok: true, model: parent, callerChose: false, unresolved: "nowhere/zzz-9" });
      // A caller's model that cannot run is an error, as it is without a pin.
      expect(failedPin("caller", "elsewhere/yyy-8")).toMatchObject({ ok: false, error: expect.stringContaining('"elsewhere/yyy-8"') });
      // The plain error, as with no setting: nothing names the setting.
      expect(failedCaller("caller")).toEqual(failedCaller(undefined));
    });

    it("none: both are an error that names the setting", () => {
      for (const r of [failedPin("none", "haiku"), failedCaller("none"), failedCaller(" None ")]) {
        expect(r).toMatchObject({ ok: false, error: expect.stringContaining('The fallbackModel setting is "none"') });
      }
    });

    it("a model: both run it, as the user's choice rather than the caller's", () => {
      const instead = { ok: true, model: sonnet, input: "sonnet", callerChose: false, unresolved: "nowhere/zzz-9" };
      expect(failedPin("sonnet", "haiku")).toEqual(instead);
      expect(failedCaller("sonnet")).toEqual(instead);
    });

    it("a model that cannot run either: an error that names the setting", () => {
      expect(failedPin("elsewhere/yyy-8")).toMatchObject({
        ok: false,
        error: expect.stringContaining('The fallbackModel setting, "elsewhere/yyy-8", cannot run either.'),
      });
    });

    it("marks a pin that cannot run in /agents with what runs instead", () => {
      expect(unavailablePinLabel(undefined)).toBe("(unavailable, fallback: inherit)");
      expect(unavailablePinLabel("parent")).toBe("(unavailable, fallback: inherit)");
      expect(unavailablePinLabel("none")).toBe("(unavailable, no fallback)");
      expect(unavailablePinLabel("caller")).toBe("(unavailable, fallback: caller)");
      expect(unavailablePinLabel("anthropic/claude-haiku-4-5")).toBe("(unavailable, fallback: anthropic/claude-haiku-4-5)");
    });

    it("leaves a model that runs alone", () => {
      expect(resolveSpawnModel("haiku", "sonnet", parent, withSonnet, "none")).toMatchObject({ ok: true, model: haiku });
      expect(resolveSpawnModel(undefined, "sonnet", parent, withSonnet, "none")).toMatchObject({ ok: true, model: sonnet });
    });
  });
});

describe("modelOrInherit", () => {
  it("reads inherit, in any case, as no model", () => {
    expect(modelOrInherit("inherit")).toBeUndefined();
    expect(modelOrInherit(" Inherit ")).toBeUndefined();
    expect(modelOrInherit(undefined)).toBeUndefined();
    expect(modelOrInherit("")).toBeUndefined();
    expect(modelOrInherit("haiku")).toBe("haiku");
  });
});

describe("pinFallbackNote", () => {
  it("is empty when the pin ran", () => {
    expect(pinFallbackNote(undefined, { provider: "anthropic", id: "claude-opus-4-6" })).toBe("");
  });

  it("names the pin and the model the agent fell back to", () => {
    expect(pinFallbackNote("opencode-go/glm-5.3", { provider: "anthropic", id: "claude-opus-4-6" })).toBe(
      'Note: model "opencode-go/glm-5.3" is unavailable in this session; running on anthropic/claude-opus-4-6.\n\n',
    );
  });

  it("says the parent's model when the session has none to name", () => {
    expect(pinFallbackNote("opencode-go/glm-5.3", undefined)).toBe(
      'Note: model "opencode-go/glm-5.3" is unavailable in this session; running on the parent\'s model.\n\n',
    );
  });
});

describe("describeModel", () => {
  it("gives a short label and a canonical id", () => {
    expect(describeModel({ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }))
      .toEqual({ modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6" });
  });

  it("falls back to the id when the model has no display name", () => {
    expect(describeModel({ provider: "openai-codex", id: "gpt-5.6-sol" }))
      .toEqual({ modelName: "gpt-5.6-sol", modelId: "openai-codex/gpt-5.6-sol" });
  });
});
