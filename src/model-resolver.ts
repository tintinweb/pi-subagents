/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 */

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface ModelRegistry {
  find(provider: string, modelId: string): any;
  getAll(): any[];
  getAvailable?(): any[];
}

/**
 * Both display forms of a model. The short one goes on tight rows (the widget,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 */
export function describeModel(
  model: { provider: string; id: string; name?: string },
): { modelName: string; modelId: string } {
  return {
    modelName: (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase(),
    modelId: `${model.provider}/${model.id}`,
  };
}

/**
 * The spellings one model id is matched by: lowercase, `.` read as `-`, a
 * trailing `-YYYYMMDD` date stamp dropped, and only the last path segment, since
 * gateway catalogs carry the vendor inside the id (OpenRouter serves Claude as
 * "anthropic/claude-sonnet-4").
 *
 * Bedrock spells ids as `[region.]vendor.model-vN:M`
 * ("us.anthropic.claude-haiku-4-5-20251001-v1:0"). After its prefix the id
 * counts as is, without `:M`, and without `-vN[:M]`: the suffix is an API
 * version for Claude ("claude-opus-4-6-v1") but part of the name for Nova
 * (OpenRouter's "amazon/nova-lite-v1"). Only that prefix unlocks the suffix
 * forms, so "recraft-v3" and "recraft-v4" stay distinct elsewhere.
 */
function idForms(id: string): Set<string> {
  const lower = id.toLowerCase();
  const bedrockPrefix = /^(?:[a-z]+\.)+(?=[a-z])/.exec(lower);
  const base = bedrockPrefix ? lower.slice(bedrockPrefix[0].length) : lower;
  const raw = bedrockPrefix ? [base, base.replace(/:\d+$/, ""), base.replace(/-v\d+(?::\d+)?$/, "")] : [base];
  return new Set(
    raw.map(s => {
      const n = s.replace(/\./g, "-").replace(/-\d{8}$/, "");
      return n.slice(n.lastIndexOf("/") + 1);
    }),
  );
}

/**
 * True when two model ids name the same model under some spelling each (see
 * {@link idForms}). A version suffix is not a spelling: "glm-5.3" and
 * "glm-5.3-flash" stay distinct, and so do `:cloud`-style tags.
 *
 * Narrower than the fuzzy tiers on purpose — those also match on display name
 * and on their all-parts rule. This answers only "is this the same model?", never
 * "is this a close enough name?". It decides both whether an input names a
 * registered model and which available models may serve it, so the two cannot
 * disagree.
 */
function sameModelId(a: string, b: string): boolean {
  const formsOfB = idForms(b);
  return [...idForms(a)].some(f => formsOfB.has(f));
}

/** Lowercase, `.` read as `-`: "claude-haiku-4.5" and "claude-haiku-4-5" compare equal. */
const normalize = (s: string) => s.toLowerCase().replace(/\./g, "-");

/**
 * The best fuzzy match for a model name among `models`, or undefined below the
 * accept threshold. Prefers exact id > id contains > name contains > all parts
 * present somewhere.
 */
function fuzzyMatch(input: string, models: readonly ModelEntry[]): ModelEntry | undefined {
  const query = normalize(input);
  let bestMatch: ModelEntry | undefined;
  let bestScore = 0;

  for (const m of models) {
    const id = normalize(m.id);
    const name = normalize(m.name);
    const full = normalize(`${m.provider}/${m.id}`);

    let score = 0;
    if (id === query || full === query) {
      score = 100; // exact
    } else if (id.includes(query) || full.includes(query)) {
      score = 60 + (query.length / id.length) * 30; // substring, prefer tighter matches
    } else if (name.includes(query)) {
      score = 40 + (query.length / name.length) * 20;
    } else if (
      // A trailing date-stamp token (e.g. "20251001") is optional, so a
      // date-pinned config like "claude-haiku-4-5-20251001" still matches an
      // undated registry id like "claude-haiku-4-5".
      query
        .split(/[\s\-/]+/)
        .every(part => /^\d{8}$/.test(part) || id.includes(part) || name.includes(part) || m.provider.toLowerCase().includes(part))
    ) {
      score = 20; // all parts present somewhere
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }

  return bestScore >= 20 ? bestMatch : undefined;
}

/**
 * Resolve a model string to a Model instance.
 * Returns the Model on success, or an error message string on failure.
 *
 * What the input names decides how loosely it matches:
 * - A registered model id ("glm-5.3", "anthropic/claude-haiku-4-5-20251001"),
 *   with or without a provider, asks for that model. Only the same model
 *   resolves (see {@link sameModelId}), under the named provider when it is
 *   available, else under any provider. A lookalike ("glm-5.3-flash") never
 *   stands in for it: the caller gets "Model not found" instead of a run on a
 *   model it did not ask for (#480).
 * - Anything else ("haiku", "Opus 4.6") is a fuzzy name: the best match under
 *   the named provider, else under any provider.
 */
export function resolveModel(
  input: string,
  registry: ModelRegistry,
): any | string {
  // Available models (those with auth configured)
  const all = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const slashIdx = input.indexOf("/");
  const namedProvider = slashIdx === -1 ? undefined : input.slice(0, slashIdx).toLowerCase();
  const requestedId = slashIdx === -1 ? input : input.slice(slashIdx + 1);

  // 1. Exact match: "provider/modelId" — only if available (has auth)
  if (slashIdx !== -1 && all.some(m => `${m.provider}/${m.id}`.toLowerCase() === input.toLowerCase())) {
    const found = registry.find(input.slice(0, slashIdx), requestedId);
    if (found) return found;
  }

  // 2. A registered model id: the same model only. The catalog includes
  // providers without auth, so a pin whose provider is out of auth still counts
  // as a request for that model rather than a fuzzy name.
  const catalog = registry.getAll() as ModelEntry[];
  const isNamed = (m: ModelEntry) => m.provider.toLowerCase() === namedProvider;
  const registeredUnder = catalog.filter(m => sameModelId(requestedId, m.id));
  if (registeredUnder.length > 0) {
    // Named provider first; then the exact spelling, so a dated pin keeps its
    // own snapshot when another snapshot of the model is also available; then
    // not a Bedrock geography profile ("au.", "apac."), which is invokable only
    // from its own regions, unlike `global.` or an unprefixed id.
    const geographyBound = (id: string) => /^[a-z]{2,4}\.[a-z]+\./i.test(id);
    const rank = (m: ModelEntry) =>
      (isNamed(m) ? 0 : 4) + (normalize(m.id) === normalize(requestedId) ? 0 : 2) + (geographyBound(m.id) ? 1 : 0);
    const same = all.filter(m => sameModelId(requestedId, m.id)).sort((a, b) => rank(a) - rank(b));
    for (const m of same) {
      const found = registry.find(m.provider, m.id);
      if (found) return found;
    }
    // Why it failed, after the load-bearing prefix: RPC consumers match on
    // 'Model not found: "<input>".' (docs/rpc.md).
    const carried = namedProvider === undefined || registeredUnder.some(isNamed);
    const lookalike = fuzzyMatch(input, all) ?? (slashIdx !== -1 ? fuzzyMatch(requestedId, all) : undefined);
    const reasons = [
      carried
        ? `"${input}" is registered but not available: no provider with auth configured serves it, or auth was configured after this session started.`
        : "",
      lookalike ? `A different model, "${lookalike.provider}/${lookalike.id}", is available and is not a substitute.` : "",
    ].filter(Boolean);
    return notFound(input, all, reasons);
  }

  // 3. A fuzzy name: under the named provider first (the provider is part of
  // the query), then the bare name against every provider.
  const match = fuzzyMatch(input, all) ?? (slashIdx !== -1 ? fuzzyMatch(requestedId, all) : undefined);
  if (match) {
    const found = registry.find(match.provider, match.id);
    if (found) return found;
  }

  return notFound(input, all, []);
}

/** The "Model not found" message: the input, why (if known), and what is available. */
function notFound(input: string, available: readonly ModelEntry[], reasons: string[]): string {
  const reason = reasons.length ? `\n\n${reasons.join(" ")}` : "";
  const modelList = available
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".${reason}\n\nAvailable models:\n${modelList}`;
}
