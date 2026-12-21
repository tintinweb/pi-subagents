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
 * A model string with `inherit` or a blank read as no model at all, so the agent
 * runs on the parent's model. Claude Code agent files write `model: inherit` for
 * that; resolving it would fail and report a fallback that is really the request,
 * and a blank would match every model.
 */
export function modelOrInherit(model: string | undefined): string | undefined {
  const word = model?.trim().toLowerCase();
  return word === "inherit" || word === "" ? undefined : model;
}

/**
 * What the calling model is told when the model asked for could not resolve and
 * the agent runs on another: one wording for the top-level and the nested
 * `Agent` tool, so a run on the fallback cannot pass for a run on the model
 * asked for (#480). Empty when that model ran.
 */
export function pinFallbackNote(asked: string | undefined, model: { provider: string; id: string } | undefined): string {
  if (asked === undefined) return "";
  return `Note: model "${asked}" is unavailable in this session; running on ${model ? `${model.provider}/${model.id}` : "the parent's model"}.\n\n`;
}

/** `fallbackModel` values that are not a model. */
export const FALLBACK_MODEL_POLICIES = ["parent", "caller", "none"] as const;

/**
 * What runs when the model asked for cannot (`fallbackModel` in
 * `subagents.json`). Unset keeps the released behavior: an agent file's pin
 * that cannot run falls back to the parent's model, and a caller's model that
 * cannot run is an error. `parent` makes both the parent's model, `caller`
 * treats a failed pin as no pin, `none` makes both an error, and any other
 * value is a model to run instead.
 */
let fallbackModel: string | undefined;
export function getFallbackModel(): string | undefined {
  return fallbackModel;
}
export function setFallbackModel(v: string | undefined): void {
  fallbackModel = v?.trim() || undefined;
}

/**
 * How `/agents → Agent types` marks an agent file's pin that cannot run: what
 * runs instead under `fallback` (see {@link setFallbackModel}). `caller` is the
 * caller's model when there is one, else the parent's.
 */
export function unavailablePinLabel(fallback: string | undefined): string {
  const word = fallback?.toLowerCase();
  if (word === "none") return "(unavailable, no fallback)";
  if (word === undefined || word === "parent") return "(unavailable, fallback: inherit)";
  return `(unavailable, fallback: ${fallback})`;
}

/**
 * The model a spawn runs on. An agent file's `pin` outranks the caller's
 * `model`. When the model asked for cannot run, `fallback` (see
 * {@link setFallbackModel}) decides what runs instead, and `unresolved` names
 * the model asked for so the surfaces can say so (#480). `input` is the string
 * the model came from, and `callerChose` whether the caller asked for it.
 */
export function resolveSpawnModel<M>(
  pin: string | undefined,
  caller: string | undefined,
  parent: M | undefined,
  registry: ModelRegistry,
  fallback: string | undefined = fallbackModel,
):
  | { ok: true; model: M | undefined; input?: string; callerChose: boolean; unresolved?: string }
  | { ok: false; error: string } {
  const pinned = modelOrInherit(pin);
  const asked = modelOrInherit(caller);
  const policy = fallback?.trim() || undefined;
  // The policy words in any case, as `fallbackSubagent` reads "none".
  const word = policy?.toLowerCase();

  // What runs instead of `failed`, the model asked for, whose resolve error is `error`.
  const fallBack = (failed: string, error: string, isPin: boolean) => {
    const toParent = { ok: true as const, model: parent, callerChose: false, unresolved: failed };
    if (policy === undefined) return isPin ? toParent : { ok: false as const, error };
    if (word === "parent" || modelOrInherit(policy) === undefined) return toParent;
    if (word === "caller") return { ok: false as const, error };
    if (word === "none") {
      return { ok: false as const, error: `${error}\n\nThe fallbackModel setting is "none", so nothing runs instead.` };
    }
    const instead = resolveModel(policy, registry);
    if (typeof instead === "string") {
      return {
        ok: false as const,
        error: `${error}\n\nThe fallbackModel setting, "${policy}", cannot run either.`,
      };
    }
    return { ok: true as const, model: instead as M, input: policy, callerChose: false, unresolved: failed };
  };

  if (pinned !== undefined) {
    const resolved = resolveModel(pinned, registry);
    if (typeof resolved !== "string") return { ok: true, model: resolved, input: pinned, callerChose: false };
    // `caller`: as if the agent file had no pin.
    if (word !== "caller") return fallBack(pinned, resolved, true);
    if (asked === undefined) return { ok: true, model: parent, callerChose: false, unresolved: pinned };
    const instead = resolveModel(asked, registry);
    if (typeof instead === "string") return { ok: false, error: instead };
    return { ok: true, model: instead, input: asked, callerChose: true, unresolved: pinned };
  }
  if (asked !== undefined) {
    const resolved = resolveModel(asked, registry);
    if (typeof resolved !== "string") return { ok: true, model: resolved, input: asked, callerChose: true };
    return fallBack(asked, resolved, false);
  }
  return { ok: true, model: parent, callerChose: false };
}

/**
 * The spellings one model id is matched by: lowercase, `.` read as `-`, a
 * trailing `-YYYYMMDD` or `-YYYY-MM-DD` date stamp dropped, and only the last path segment, since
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
      const n = s
        .replace(/\./g, "-")
        .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "")
        .replace(/(-\d+)-0$/, "$1"); // Anthropic's "claude-sonnet-4-0" is Sonnet 4
      return n.slice(n.lastIndexOf("/") + 1);
    }),
  );
}

/** A date stamp in a model string ("20251001", "2024-08-06"), as eight digits. */
function dateOf(s: string): string | undefined {
  return /(?:^|[-_\s:@.])(\d{8}|\d{4}-\d{2}-\d{2})(?=$|[-_\s:)])/.exec(s)?.[1].replace(/-/g, "");
}

/** True when both strings carry a date stamp and the two differ: two snapshots. */
const datesDiffer = (a: string, b: string) => {
  const da = dateOf(a);
  const db = dateOf(b);
  return da !== undefined && db !== undefined && da !== db;
};

/**
 * True when two model ids name the same model under some spelling each (see
 * {@link idForms}). A version suffix is not a spelling: "glm-5.3" and
 * "glm-5.3-flash" stay distinct, and so do `:cloud`-style tags. Two different
 * date stamps are two snapshots; a date on one side only is not a difference.
 *
 * Narrower than the fuzzy tiers on purpose — those also match on display name
 * and on their all-parts rule. This answers only "is this the same model?", never
 * "is this a close enough name?". It decides both whether an input names a
 * registered model and which available models may serve it, so the two cannot
 * disagree.
 */
function sameModelId(a: string, b: string): boolean {
  if (datesDiffer(a, b)) return false;
  const formsOfB = idForms(b);
  return [...idForms(a)].some(f => formsOfB.has(f));
}

/**
 * True when a model's display name spells the id: Bedrock's
 * "meta.llama3-1-8b-instruct-v1:0" is named "Llama 3.1 8B Instruct", which is
 * "llama-3.1-8b-instruct" elsewhere, and Fireworks' "glm-5p3" is "GLM 5.3".
 */
function nameSpellsId(name: string, id: string): boolean {
  return idForms(id).has(name.trim().toLowerCase().replace(/[\s.]+/g, "-"));
}

/** Lowercase, `.` read as `-`: "claude-haiku-4.5" and "claude-haiku-4-5" compare equal. */
const normalize = (s: string) => s.toLowerCase().replace(/\./g, "-");

/**
 * How `part` occurs in `text`: 2 as whole words ("mini" in "o4-mini"), 1 only
 * at the start of a word ("mini" in "minimax"), 0 otherwise, so "mini" does not
 * find "gemini", nor "fusion" "diffusiongemma".
 */
function wordMatch(text: string, part: string): 0 | 1 | 2 {
  if (part === "") return 1;
  let found: 0 | 1 = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) {
    if (at > 0 && /[a-z0-9]/.test(text[at - 1])) continue;
    if (!/[a-z0-9]/.test(text[at + part.length] ?? "")) return 2;
    found = 1;
  }
  return found;
}
const hasWord = (text: string, part: string) => wordMatch(text, part) > 0;

/** The last path segment, normalized: "openai/gpt-4o-2024-08-06" is "gpt-4o-2024-08-06". */
const lastSegment = (id: string) => normalize(id.slice(id.lastIndexOf("/") + 1));

/**
 * A Bedrock geography profile ("au.", "apac."), invokable only from its own
 * regions, unlike `global.` or an unprefixed id.
 */
const geographyBound = (id: string) => /^[a-z]{2,4}\.[a-z]+\./i.test(id);

/**
 * The words of a model string, compared whole: its last path segment, without
 * OpenRouter's router "~", a trailing "(…)" ("Voxtral Small (latest)"), a date
 * stamp, or `latest`.
 */
function modelWords(s: string): string[] {
  const last = s
    .slice(s.lastIndexOf("/") + 1)
    .replace(/^~/, "")
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/(^|[-_\s:@])(?:\d{8}|\d{4}-\d{2}-\d{2})(?=$|[-_\s:])/g, "$1");
  return normalize(last)
    .split(/[-_\s:]+/)
    .filter(w => w !== "" && w !== "latest");
}

/** A point-release word: "4" and "7" in "claude-opus-4-7", not a size ("70b") or a snapshot ("2411"). */
const isRelease = (w: string | undefined) => w !== undefined && /^\d{1,2}$/.test(w);

/**
 * Whether a fuzzy candidate is the model a versioned name asks for. Leading
 * words may be left out ("Opus 4.6" finds "Claude Opus 4.6"), though not part
 * of a version number ("3 Flash" is not "GLM 5.3 Flash", "5 Flash" not
 * "Qwen3.5 Flash"), and the name must match through to the end, where only
 * later point releases may follow its own version: "opus 4" names the Opus 4
 * line, so it finds "claude-opus-4-7", but "claude-opus-6" is not
 * "claude-opus-4-6", "gpt-6" is not "gpt-6-sol" and "llama 3.3" is none of
 * its sizes (#480). A one-word name without a number ("haiku") names a family:
 * any model with that word, its version aside, may match ("qwen" finds
 * "qwen3.8-max", "mo" not "moonshotai/kimi-k3"). A longer one ("mistral
 * large", "gpt-audio", "decider latest") must
 * end the candidate once its version, size and date words are left out: it
 * finds "mistral-large-3" and "qwen3.8-max" for "qwen max", never
 * "gpt-audio-mini" or "command-a-plus" (#480).
 *
 * How closely, so the model the name spells wins over others it covers: 3 when
 * the words are the candidate's own ("Claude Sonnet 5", "nano-banana"), 2 when
 * they end it ("sonnet 5" for "Claude Sonnet 5", or any family member), 1 for a
 * later release ("sonnet 5" for "Claude Sonnet 5.5"), 0 when it is not named.
 */
function namesModel(asked: string, candidate: string): 0 | 1 | 2 | 3 {
  const words = modelWords(asked);
  const have = modelWords(candidate);
  if (words.length === have.length && words.every((w, i) => have[i] === w)) return 3;
  if (!words.some(w => /\d/.test(w))) {
    // The candidate's words without version, size and date words.
    const stems = have.map(w => w.replace(/\d+$/, "")).filter(w => w !== "" && w !== "v" && !/^a?\d+[bm]$/.test(w));
    // One word is any of them ("qwen" in "qwen3.8-max"); "decider latest" is two.
    if (words.length === 1 && !/\blatest\b/i.test(asked)) return stems.includes(words[0]) ? 2 : 0;
    // More must end them.
    return stems.length >= words.length && words.every((w, i) => stems[stems.length - words.length + i] === w) ? 2 : 0;
  }
  const lineOnly = /\d$/.test(words[words.length - 1]);
  for (let end = have.length; end >= words.length; end--) {
    const from = end - words.length;
    const splitsVersion = /\d$/.test(have[from - 1] ?? "") && /^\d/.test(words[0]);
    if (!splitsVersion && words.every((w, i) => have[from + i] === w)) return end === have.length ? 2 : 1;
    if (!lineOnly || !isRelease(have[end - 1])) return 0;
  }
  return 0;
}

/**
 * The release numbers in a model id, to rank the newest first: "claude-opus-4-7"
 * is [4, 7], and a number joined to letters counts too, so "kimi-k2.7" is
 * [2, 7] and "kimi-k3" [3].
 */
const releaseOf = (id: string) =>
  modelWords(id).flatMap(w => {
    const n = /^[a-z]*(\d{1,2})$/.exec(w)?.[1];
    return n === undefined ? [] : [Number(n)];
  });

/** Positive when release `a` is newer than `b`; a missing part is older than any ("4.5" over "4"). */
function compareReleases(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The best fuzzy match for a model name among `models`, or undefined below the
 * accept threshold. Prefers the model the name spells (see {@link namesModel}),
 * then exact id > id contains > name contains > all parts present, then the
 * newest release ("sonnet" is the newest Sonnet, "opus 4" the newest Opus 4.x
 * unless Opus 4 itself is there), then the tightest fit, and any id not bound to a Bedrock geography over one that is
 * (Bedrock's "Claude Opus 5 (AU)" is shorter than its "(Global)"). Unless `loose`, only a
 * candidate that {@link namesModel} the input counts, and not another date
 * stamp of it (the id carries the date, never the name); `loose` finds the
 * nearest model to name in an error.
 */
function fuzzyMatch(
  input: string,
  models: readonly ModelEntry[],
  loose = false,
): { model: ModelEntry; named: number } | undefined {
  // Without a leading "Vendor: ", as OpenRouter writes names.
  const query = normalize(input).replace(/^[^\s/:]+:\s+/, "");
  const lead = /^([^\s/]+)[\s/]/.exec(query)?.[1];
  let bestMatch: ModelEntry | undefined;
  let bestNamed = 0;
  let bestScore = 0;
  let bestFit = 0;
  let bestRelease: number[] = [];
  let bestBound = false;

  for (const m of models) {
    const id = normalize(m.id);
    const name = normalize(m.name);
    const full = normalize(`${m.provider}/${m.id}`);
    // The query without a leading provider ("anthropic opus", "anthropic/opus").
    // A leading word joined by "-" is part of an id spelling, not a provider,
    // so "mistral-small" does not find "voxtral-small" through the provider
    // "mistral".
    const asked = lead === normalize(m.provider) ? query.slice(lead.length + 1) : query;

    let score = 0;
    let fit = 0; // how much of the id or name the query covers
    if (id === query || full === query) {
      score = 100; // exact
    } else if (hasWord(id, query) || (query.includes("/") && hasWord(full, query))) {
      // Whole words over a word's start: "mini" is o3-mini before MiniMax.
      // The provider counts only when named with "/": "qwen" is no model of
      // the "qwen-token-plan" provider that serves GLM.
      score = 55 + 5 * Math.max(wordMatch(id, query), query.includes("/") ? wordMatch(full, query) : 0);
      fit = query.length / id.length;
    } else if (hasWord(name, query)) {
      score = 35 + 5 * wordMatch(name, query);
      fit = query.length / name.length;
    } else {
      // Every part is in the id or name. A trailing date-stamp token (e.g.
      // "20251001") is optional, so a date-pinned config like
      // "claude-haiku-4-5-20251001" still matches an undated registry id like
      // "claude-haiku-4-5". A model that also holds the leading provider word
      // ranks first: "mistral medium" is Mistral Medium, not Devstral Medium.
      const allParts = (q: string) =>
        q
          .split(/[\s\-/]+/)
          .filter(Boolean)
          .every(part => /^\d{8}$/.test(part) || hasWord(id, part) || hasWord(name, part));
      if (allParts(query)) score = 25;
      else if (asked !== query && allParts(asked)) score = 20;
    }

    if (score === 0) continue;
    // The id whole, too ("cohere-command-a" spells "cohere/command-a"), and the
    // name without OpenRouter's "Vendor: " ("Google: Nano Banana").
    const named = Math.max(
      namesModel(asked, m.id),
      namesModel(asked, m.id.replace(/\//g, "-")),
      namesModel(asked, m.name),
      namesModel(asked, m.name.replace(/^[^:]*:\s+/, "")),
    );
    // `loose` names the nearest model in an error, named or not.
    if (!loose && (named === 0 || datesDiffer(asked, m.id))) continue;
    const bound = geographyBound(m.id);
    const release = releaseOf(m.id);
    const better =
      bestMatch === undefined ||
      (bound === bestBound
        ? (named - bestNamed || score - bestScore || compareReleases(release, bestRelease) || fit - bestFit) > 0
        : bestBound);
    if (better) {
      bestNamed = named;
      bestScore = score;
      bestFit = fit;
      bestRelease = release;
      bestMatch = m;
      bestBound = bound;
    }
  }

  return bestMatch && bestScore >= 20 ? { model: bestMatch, named: bestNamed } : undefined;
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
 *   the named provider, else under any provider. A name with a version number
 *   matches only a model it names in full (see {@link namesModel}).
 */
export function resolveModel(
  rawInput: string,
  registry: ModelRegistry,
): any | string {
  // Stray whitespace would miss the registered-id tier and fall to fuzzy names.
  const input = rawInput.trim();
  // Available models (those with auth configured)
  const all = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const slashIdx = input.indexOf("/");
  const catalog = registry.getAll() as ModelEntry[];
  // A leading provider, joined by "/" or a space ("anthropic opus 4.6"), and
  // the name without it. The space form counts only for a provider pi knows.
  const lead = /^([^\s/]+)[\s/]/.exec(input)?.[1]?.toLowerCase();
  const spaced =
    slashIdx === -1 && lead !== undefined && catalog.some(m => m.provider.toLowerCase() === lead)
      ? input.slice(lead.length + 1)
      : undefined;
  // A registered id after a provider named with a space ("anthropic
  // claude-sonnet-4") asks for that model, as after a "/".
  // Only one the provider itself registers: after "deepseek", "V3" is a name,
  // not Bedrock's "deepseek.v3-v1:0".
  const spacedId =
    spaced !== undefined && catalog.some(m => m.provider.toLowerCase() === lead && sameModelId(spaced, m.id))
      ? spaced
      : undefined;
  const namedProvider = slashIdx !== -1 ? input.slice(0, slashIdx).toLowerCase() : spacedId !== undefined ? lead : undefined;
  const requestedId = slashIdx !== -1 ? input.slice(slashIdx + 1) : (spacedId ?? input);
  const bare = slashIdx !== -1 ? requestedId : spaced;
  // The model nearest to a name that matched nothing, to name in the error.
  const nearest = () =>
    (fuzzyMatch(input, all, true) ?? (bare !== undefined ? fuzzyMatch(bare, all, true) : undefined))?.model;

  // 1. Exact match: "provider/modelId" — only if available (has auth)
  if (slashIdx !== -1 && all.some(m => `${m.provider}/${m.id}`.toLowerCase() === input.toLowerCase())) {
    const found = registry.find(input.slice(0, slashIdx), requestedId);
    if (found) return found;
  }

  // 2. A registered model id: the same model only. The catalog includes
  // providers without auth, so a pin whose provider is out of auth still counts
  // as a request for that model rather than a fuzzy name.
  const isNamed = (m: ModelEntry) => m.provider.toLowerCase() === namedProvider;
  const registeredUnder = catalog.filter(m => sameModelId(requestedId, m.id));
  if (registeredUnder.length > 0) {
    // The same model is one whose id is a spelling of the requested id, or,
    // where a provider's id differs, whose display name is.
    // Named provider first; then a matching id over a matching name, since a
    // catalog name can be wrong ("GPT 5.2 " names gpt-5.2-pro); then the exact
    // spelling, so a dated pin keeps its own snapshot when the undated alias is
    // also available; then not a Bedrock geography profile.
    const idMatches = (m: ModelEntry) => sameModelId(requestedId, m.id);
    const rank = (m: ModelEntry) =>
      (isNamed(m) ? 0 : 8) +
      (idMatches(m) ? 0 : 4) +
      (lastSegment(m.id) === lastSegment(requestedId) ? 0 : 2) +
      (geographyBound(m.id) ? 1 : 0);
    // A dated pin is its snapshot. The undated id stands in for it only when
    // the catalog knows no other snapshot of the model: gpt-4o has three.
    const askedDate = dateOf(requestedId);
    const askedForms = idForms(requestedId);
    const undatedServes =
      askedDate === undefined ||
      !catalog.some(c => {
        const date = dateOf(c.id);
        return date !== undefined && date !== askedDate && [...idForms(c.id)].some(f => askedForms.has(f));
      });
    const same = all
      .filter(m => idMatches(m) || (nameSpellsId(m.name, requestedId) && !datesDiffer(requestedId, m.id)))
      .filter(m => undatedServes || dateOf(m.id) !== undefined)
      .sort((a, b) => rank(a) - rank(b));
    for (const m of same) {
      const found = registry.find(m.provider, m.id);
      if (found) return found;
    }
  }
  // An id without a version number ("codestral", "mistral-large") names a
  // family as much as a model: when no provider with auth serves the id itself,
  // it is matched loosely below, as "haiku" is.
  // Why a registered id failed, after the load-bearing prefix: RPC consumers
  // match on 'Model not found: "<input>".' (docs/rpc.md).
  const registeredReasons = () => {
    const carried = namedProvider === undefined || registeredUnder.some(isNamed);
    const lookalike = nearest();
    return [
      carried
        ? `"${input}" is registered but not available: no provider with auth configured serves it, or auth was configured after this session started.`
        : "",
      lookalike ? `A different model, "${lookalike.provider}/${lookalike.id}", is available and is not a substitute.` : "",
    ].filter(Boolean);
  };
  if (registeredUnder.length > 0 && /\d/.test(requestedId)) return notFound(input, all, registeredReasons());

  // 3. A fuzzy name: among the named provider's models first ("anthropic/opus",
  // "anthropic opus"), then the whole name against every provider, then the
  // name without the provider, so another provider's spelling of the model is
  // found when the named one has no auth. The whole name goes first: without
  // the provider, "deepseek chat" is only "chat", which any chat model fits.
  const underLead = all.filter(m => m.provider.toLowerCase() === lead);
  // The space form is a vendor named in words ("deepseek chat"): only a model
  // that carries the vendor's name, is one of the vendor's own models served
  // elsewhere (opencode's "claude-opus-4-6"), or is spelled by the rest of the
  // name ("OpenAI GPT OSS 120B" for Cerebras' "GPT OSS 120B") counts, not any
  // chat model.
  const viaBare = (name: string) => {
    if (slashIdx !== -1 || lead === undefined) return all;
    const vendorForms = new Set(catalog.filter(m => m.provider.toLowerCase() === lead).flatMap(m => [...idForms(m.id)]));
    return all.filter(
      m =>
        normalize(`${m.provider} ${m.id} ${m.name}`).includes(normalize(lead)) ||
        [...idForms(m.id)].some(f => vendorForms.has(f)) ||
        namesModel(name, m.id) === 3 ||
        namesModel(name, m.name) === 3,
    );
  };
  // The named provider keeps a name it serves; with only a later release of it
  // there ("minimax m2" finds MiniMax M2.7 there), another provider's model the
  // name spells wins.
  let found = underLead.length > 0 ? fuzzyMatch(input, underLead) : undefined;
  if (!found || found.named < 2) {
    const anywhere = fuzzyMatch(input, all);
    if (anywhere && (!found || anywhere.named > found.named)) found = anywhere;
  }
  const match = (found ?? (bare !== undefined ? fuzzyMatch(bare, viaBare(bare)) : undefined))?.model;
  if (match) {
    const found = registry.find(match.provider, match.id);
    if (found) return found;
  }

  if (registeredUnder.length > 0) return notFound(input, all, registeredReasons());
  const near = nearest();
  return notFound(
    input,
    all,
    near ? [`It names no single available model; the nearest is "${near.provider}/${near.id}". Name that to run it.`] : [],
  );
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
