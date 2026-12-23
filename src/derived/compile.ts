import {
  SCHEMA_VERSIONS,
  type ArtificialAnalysisModel,
  type CursorEvalRecord,
  type DerivedAaChartRecord,
  type DerivedCursorChartRecord,
  type OpenRouterModelPricing,
} from "../schemas";
import type { DataBranchStore, ResolvedSnapshot } from "../snapshots/store";
import { isNameMatch, isReusedSlug, type AliasFile } from "../collectors/openrouter/mapping";
import { DEFAULT_CURATED_MODELS, type CuratedModel } from "../collectors/openrouter/curated";
import {
  isNonReasoningModel,
  modelBaseFamilyKey,
  modelDisplayMetadata,
} from "../charts/modelMetadata";
import { computeAaListedParetoFrontier } from "../collectors/aa/frontier";
import {
  encodeAaDataset,
  encodeCursorDataset,
  encodeSourceAvailability,
  type CompactBundle,
} from "./encode";

/**
 * Build-time compiler: reads validated per-source snapshots out of a
 * bench-bus-data checkout (via {@link DataBranchStore}) and emits the compact
 * static JSON bundle the browser ships, plus an index of compiled views.
 *
 * Semantics:
 * - Each source resolves INDEPENDENTLY to its newest valid snapshot at or
 *   before the requested time (mismatched source observation times are
 *   expected and preserved as freshness metadata).
 * - A past view naturally excludes models that the historical benchmark
 *   snapshot does not contain, and uses pricing as known at that time.
 * - Nothing is ever fabricated: a source with no snapshot at or before the
 *   requested time is reported unavailable.
 * - Every complete reasoning AA model is retained in the AA dataset. When
 *   OpenRouter pricing is unavailable, its provider and weighted fields are
 *   explicit no-data values while AA listed-pricing mode remains available.
 */

/**
 * "Latest" sentinel: resolves every source's newest known-good snapshot.
 * Far-future so `resolveSnapshot(at)` selects the newest entry.
 */
export const LATEST_AS_OF = "9999-12-31T23:59:59.999Z";

/** Thrown when no source has any snapshot at or before the requested time. */
export class NoDataAtTimeError extends Error {}

export interface CompileOptions {
  /**
   * Requested point in time (ISO UTC). Defaults to {@link LATEST_AS_OF}
   * (the newest known-good snapshot of every source).
   */
  asOf?: string;
  /**
   * Explicit AA -> OpenRouter mapping. The join is validated against it:
   * an OpenRouter pricing record whose aaModelSlug is not in the mapping or
   * explicit curated identities fails the build (mapping integrity), rather
   * than silently pricing a model through an unsanctioned link.
   */
  aliases: AliasFile;
  /** Optional precomputed frontier identities; defaults to the AA snapshot. */
  frontierSlugs?: readonly string[];
  /** Explicit operator-approved OpenRouter identities, including models absent from AA. */
  curatedModels?: readonly CuratedModel[];
}

export interface SourceResolution {
  available: boolean;
  observedAt?: string;
}

export interface CompileStats {
  /** Complete reasoning AA records emitted, including records without OpenRouter pricing. */
  aaMatched: number;
  /** AA benchmark models emitted without a matching OpenRouter pricing row. */
  aaUnmatched: number;
  /** OpenRouter pricing records with no AA benchmark model at this time. */
  openrouterUnmatched: number;
  /** Alias entries marked provisional referenced by this compilation. */
  provisionalAliasesUsed: number;
  cursorRecords: number;
}

export interface CompiledBundle {
  bundle: CompactBundle;
  /** The bundle serialized exactly as written to disk (deterministic). */
  json: string;
  /** Effective point in time: the newest resolved source observation. */
  asOf: string;
  requestedAsOf: string;
  sources: { aa: SourceResolution; openrouter: SourceResolution; cursor: SourceResolution };
  stats: CompileStats;
}

/**
 * Recover reasoning rows omitted by a partial upstream catalog refresh.
 * Artificial Analysis occasionally publishes only some efforts for a model
 * family for a run; the latest snapshot should supply every row it has, while
 * the newest earlier snapshot supplies missing effort rows for families that
 * are still represented. A base model is also retained when the current
 * snapshot still has its Pro sibling; this covers catalog refreshes that
 * temporarily omit one side of a paired base/Pro release without reviving
 * retired families.
 */
export interface AaHistorySnapshot {
  records: readonly ArtificialAnalysisModel[];
  /** Undefined means the collector could not identify the score generation. */
  intelligenceIndexVersion?: string;
}

export function mergeAaReasoningHistory(
  current: AaHistorySnapshot,
  history: readonly AaHistorySnapshot[],
): ArtificialAnalysisModel[] {
  const merged = new Map(current.records.map((model) => [model.slug, model] as const));
  // History recovery is safe only inside one AA score generation. Unknown
  // generations intentionally recover nothing, avoiding stale values when AA
  // changes its index but omits the marker on a page refresh.
  const compatibleHistory = current.intelligenceIndexVersion === undefined
    ? []
    : history.filter(
        (snapshot) => snapshot.intelligenceIndexVersion === current.intelligenceIndexVersion,
      );
  const activeFamilies = new Set(
    current.records
      .filter((model) => !isNonReasoningModel(model.name, model.slug))
      .map((model) => modelDisplayMetadata(model.name, model.slug))
      .filter((metadata) => metadata.effort !== undefined)
      .map((metadata) => metadata.groupKey),
  );
  const activeProBaseFamilies = new Set(
    current.records
      .filter((model) => {
        const metadata = modelDisplayMetadata(model.name, model.slug);
        return /(?:^|-|\s)pro(?:-|$|\s)/i.test(metadata.label);
      })
      .map((model) => modelBaseFamilyKey(model.name, model.slug)),
  );
  if (activeFamilies.size === 0 && activeProBaseFamilies.size === 0) return [...current.records];

  // `history` is newest-first, so the first recovered row is the freshest
  // one available for that effort while the current snapshot always wins.
  for (const snapshot of compatibleHistory) {
    for (const model of snapshot.records) {
      if (merged.has(model.slug) || isNonReasoningModel(model.name, model.slug)) continue;
      const metadata = modelDisplayMetadata(model.name, model.slug);
      const isProVariant = /(?:^|-|\s)pro(?:-|$|\s)/i.test(metadata.label);
      const keepsPairedBase =
        !isProVariant && activeProBaseFamilies.has(modelBaseFamilyKey(model.name, model.slug));
      if (
        (metadata.effort !== undefined && activeFamilies.has(metadata.groupKey)) ||
        keepsPairedBase
      ) {
        merged.set(model.slug, model);
      }
    }
  }
  return [...merged.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

function toResolution(resolved: ResolvedSnapshot | undefined): SourceResolution {
  return resolved ? { available: true, observedAt: resolved.envelope.observedAt } : { available: false };
}

/**
 * Build typed AA chart records by joining AA models with OpenRouter pricing.
 * Every complete reasoning AA model is retained even when no OpenRouter row is
 * available; this preserves source-backed listed-pricing views without
 * inventing provider or weighted prices. The frontier is still used to
 * authorize pricing rows that are not directly represented in the alias file.
 */
export function joinAaWithPricing(
  aaModels: ArtificialAnalysisModel[],
  pricing: OpenRouterModelPricing[],
  aliases: AliasFile,
  frontierSlugs: readonly string[] = [],
  curatedModels: readonly CuratedModel[] = DEFAULT_CURATED_MODELS,
): { records: DerivedAaChartRecord[]; unmatchedAa: number; unmatchedOr: number; provisionalUsed: number } {
  const aaBySlug = new Map(aaModels.map((model) => [model.slug, model] as const));
  const aliasSlugs = new Set(aliases.entries.map((e) => e.aaModelSlug));
  // An alias whose slug AA has since moved to another model links nothing here.
  const aliasByAaSlug = new Map(aliases.entries
    .filter((entry) => !isReusedSlug(entry, aaBySlug.get(entry.aaModelSlug)?.id))
    .map((entry) => [entry.aaModelSlug, entry] as const));
  const effortIdentityByGroup = new Map<string, Set<string>>();
  // AA has a separate slug per reasoning effort, while OpenRouter usually
  // publishes pricing for one shared model page. Reuse a family identity only
  // when every mapped effort in that exact release points to the same page.
  for (const model of aaModels) {
    const metadata = modelDisplayMetadata(model.name, model.slug);
    if (!metadata.effort) continue;
    const alias = aliasByAaSlug.get(model.slug);
    if (!alias) continue;
    const identities = effortIdentityByGroup.get(metadata.groupKey) ?? new Set<string>();
    identities.add(alias.openrouterId);
    effortIdentityByGroup.set(metadata.groupKey, identities);
  }
  const frontierSet = new Set(frontierSlugs);
  const curatedIdentities = new Set(
    curatedModels.map((model) => `${model.aaModelSlug}\u0000${model.openrouterId}`),
  );
  const provisionalSlugs = new Set(
    aliases.entries.filter((e) => e.status === "provisional").map((e) => e.aaModelSlug),
  );
  const pricingBySlug = new Map<string, OpenRouterModelPricing>();
  const pricingByOpenRouterId = new Map<string, OpenRouterModelPricing>();
  for (const record of pricing) {
    // Priced for whichever model held this slug at collection. If the slug has
    // since moved, the prices still belong to the OpenRouter page, not to the
    // new AA model.
    const alias = aliasByAaSlug.get(record.aaModelSlug);
    const aliasCoversRecord = alias !== undefined && !isReusedSlug(alias, record.aaModelId);
    if (!aliasCoversRecord && isReusedSlug(record, aaBySlug.get(record.aaModelSlug)?.id)) {
      pricingByOpenRouterId.set(record.permaslug, record);
      continue;
    }
    // Automatic name links are re-verified against this AA snapshot (prices
    // were checked per provider at collection). One that no longer matches is
    // left out rather than failing the whole build.
    if (
      !aliasSlugs.has(record.aaModelSlug) &&
      !frontierSet.has(record.aaModelSlug) &&
      !curatedIdentities.has(`${record.aaModelSlug}\u0000${record.permaslug}`) &&
      record.catalogName !== undefined
    ) {
      const aaModel = aaBySlug.get(record.aaModelSlug);
      if (!aaModel || aaModel.id !== record.aaModelId || !isNameMatch(aaModel, record.catalogName)) continue;
      provisionalSlugs.add(record.aaModelSlug);
    } else if (
      !aliasSlugs.has(record.aaModelSlug) &&
      !frontierSet.has(record.aaModelSlug) &&
      !curatedIdentities.has(`${record.aaModelSlug}\u0000${record.permaslug}`)
    ) {
      throw new Error(
        `OpenRouter pricing record for "${record.aaModelSlug}" (${record.permaslug}) is not present in the alias mapping or curated identities; refusing to price through an unsanctioned link`,
      );
    }
    pricingBySlug.set(record.aaModelSlug, record);
    pricingByOpenRouterId.set(record.permaslug, record);
    // A record priced from the regular model after its discounted tier retired
    // still serves the other efforts mapped to that tier.
    const mappedId = alias?.openrouterId;
    if (mappedId && !pricingByOpenRouterId.has(mappedId)) pricingByOpenRouterId.set(mappedId, record);
  }

  let provisionalUsed = 0;
  const usedPricing = new Set<OpenRouterModelPricing>();
  const records: DerivedAaChartRecord[] = [];
  let unmatchedAa = 0;
  for (const model of aaModels) {
    // Keep non-reasoning base rows out of the browser-facing AA dataset;
    // reasoning variants remain eligible for matching and plotting.
    if (isNonReasoningModel(model.name, model.slug)) {
      continue;
    }
    const metadata = modelDisplayMetadata(model.name, model.slug);
    const directAlias = aliasByAaSlug.get(model.slug);
    const sharedEffortIdentities = metadata.effort
      ? effortIdentityByGroup.get(metadata.groupKey)
      : undefined;
    const sharedEffortOpenRouterId = sharedEffortIdentities?.size === 1
      ? [...sharedEffortIdentities][0]
      : undefined;
    const aliasOpenRouterId = directAlias?.openrouterId ?? sharedEffortOpenRouterId;
    // Effort rows in AA share the base OpenRouter model page. Prefer a direct
    // row, then use the mapped base identity when a snapshot only contains
    // that one shared pricing record.
    const match = pricingBySlug.get(model.slug) ?? (
      aliasOpenRouterId === undefined ? undefined : pricingByOpenRouterId.get(aliasOpenRouterId)
    );
    // Keep the full AA catalog in the derived dataset. A missing OpenRouter
    // row is a pricing diagnostic, not a reason to hide a source-backed model;
    // listed AA pricing can still plot it.
    if (!match) unmatchedAa += 1;
    if (match && provisionalSlugs.has(model.slug)) provisionalUsed += 1;
    if (match) usedPricing.add(match);
    const openRouterId = directAlias?.status === "delisted" ? undefined : match?.permaslug ?? aliasOpenRouterId;
    records.push({
      slug: model.slug,
      name: model.name,
      shortName: model.shortName,
      intelligenceIndex: model.intelligenceIndex,
      // Older snapshots predate stored evaluation scores.
      evaluations: model.evaluations ?? {},
      canonicalTokens: {
        input: model.canonicalIntelligenceIndexTokenCount.input,
        output: model.canonicalIntelligenceIndexTokenCount.output,
      },
      providers: match?.providerSummaries ?? [],
      weighted: {
        weightedInputPrice: match?.weightedInputPrice ?? 0,
        weightedOutputPrice: match?.weightedOutputPrice ?? 0,
      },
      ...(openRouterId ? { openRouterId } : {}),
      listed: {
        price1mInputTokens: model.price1mInputTokens,
        price1mOutputTokens: model.price1mOutputTokens,
        cacheHitPrice: model.cacheHitPrice,
      },
    });
  }

  const unmatchedOr = pricing.filter((p) => !usedPricing.has(p)).length;
  return { records, unmatchedAa, unmatchedOr, provisionalUsed };
}

function toCursorRecords(records: CursorEvalRecord[]): DerivedCursorChartRecord[] {
  // A "none" effort row is the model without reasoning; it is never charted.
  return records.filter((r) => !isNonReasoningModel(r.modelName, r.modelId)).map((r) => ({
    modelId: r.modelId,
    modelName: r.modelName,
    provider: r.provider,
    isThirdParty: r.isThirdParty,
    score: r.score,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    publishedCostUsd: r.publishedCostUsd,
    tokensPerTask: r.tokensPerTask,
    ...(r.rates ? { rates: r.rates } : {}),
  }));
}

/**
 * Compile the derived browser bundle for one point in time. Identical inputs
 * (data-branch contents + options) produce byte-identical output.
 */
export async function compileBundle(
  store: DataBranchStore,
  options: CompileOptions,
): Promise<CompiledBundle> {
  const requestedAsOf = options.asOf ?? LATEST_AS_OF;

  // Independent per-source point-in-time resolution.
  const [aaHistory, openrouter, cursor] = await Promise.all([
    store.resolveSnapshotHistory("aa", requestedAsOf),
    store.resolveSnapshot("openrouter", requestedAsOf),
    store.resolveSnapshot("cursor", requestedAsOf),
  ]);
  const aa = aaHistory[0];

  const resolutions = {
    aa: toResolution(aa),
    openrouter: toResolution(openrouter),
    cursor: toResolution(cursor),
  };

  const observedTimes = [aa, openrouter, cursor]
    .flatMap((r) => (r ? [r.envelope.observedAt] : []))
    .sort();
  if (observedTimes.length === 0) {
    throw new NoDataAtTimeError(
      `No aa, openrouter, or cursor snapshot at or before ${requestedAsOf}; nothing to compile`,
    );
  }
  // Effective data time: the newest observation actually backing this view.
  const asOf = observedTimes[observedTimes.length - 1] ?? requestedAsOf;

  let aaDataset: CompactBundle["aa"] = null;
  let cursorDataset: CompactBundle["cursor"] = null;
  const stats: CompileStats = {
    aaMatched: 0,
    aaUnmatched: 0,
    openrouterUnmatched: 0,
    provisionalAliasesUsed: 0,
    cursorRecords: 0,
  };

  if (aa) {
    const aaModels = mergeAaReasoningHistory(
      {
        records: aa.envelope.records as ArtificialAnalysisModel[],
        intelligenceIndexVersion: aa.envelope.sourceMetadata?.intelligenceIndexVersion,
      },
      aaHistory.slice(1).map((snapshot) => ({
        records: snapshot.envelope.records as ArtificialAnalysisModel[],
        intelligenceIndexVersion: snapshot.envelope.sourceMetadata?.intelligenceIndexVersion,
      })),
    );
    // Frontier authorization must reflect the current AA snapshot. Recovered
    // historical rows are chart continuity data and must not change which
    // OpenRouter identities are allowed into this point-in-time build.
    const frontierSlugs = options.frontierSlugs ?? computeAaListedParetoFrontier(
      aa.envelope.records as ArtificialAnalysisModel[],
    ).map((model) => model.slug);
    const joined = joinAaWithPricing(
      aaModels,
      openrouter ? (openrouter.envelope.records as OpenRouterModelPricing[]) : [],
      options.aliases,
      frontierSlugs,
      options.curatedModels,
    );
    stats.aaMatched = joined.records.length;
    stats.aaUnmatched = joined.unmatchedAa;
    stats.openrouterUnmatched = joined.unmatchedOr;
    stats.provisionalAliasesUsed = joined.provisionalUsed;
    aaDataset = encodeAaDataset({
      intelligenceIndexVersion: aa.envelope.sourceMetadata?.intelligenceIndexVersion,
      freshness: {
        schemaVersion: SCHEMA_VERSIONS.derived,
        asOf,
        aaObservedAt: aa.envelope.observedAt,
        ...(openrouter ? { openrouterObservedAt: openrouter.envelope.observedAt } : {}),
        ...(resolutions.cursor.available
          ? { cursorObservedAt: resolutions.cursor.observedAt as string }
          : {}),
      },
      records: joined.records,
    });
  } else if (openrouter) {
    // With no AA snapshot, every OpenRouter row is unmatched at this point in
    // time; retain that diagnostic rather than silently reporting zero.
    stats.openrouterUnmatched = openrouter.envelope.records.length;
  }

  if (cursor) {
    const records = toCursorRecords(cursor.envelope.records as CursorEvalRecord[]);
    stats.cursorRecords = records.length;
    cursorDataset = encodeCursorDataset({
      freshness: {
        schemaVersion: SCHEMA_VERSIONS.derived,
        asOf,
        ...(resolutions.aa.available ? { aaObservedAt: resolutions.aa.observedAt as string } : {}),
        ...(resolutions.openrouter.available
          ? { openrouterObservedAt: resolutions.openrouter.observedAt as string }
          : {}),
        cursorObservedAt: cursor.envelope.observedAt,
      },
      records,
    });
  }

  const bundle: CompactBundle = {
    v: SCHEMA_VERSIONS.derived,
    asOf,
    sources: {
      aa: encodeSourceAvailability(resolutions.aa),
      openrouter: encodeSourceAvailability(resolutions.openrouter),
      cursor: encodeSourceAvailability(resolutions.cursor),
    },
    aa: aaDataset,
    cursor: cursorDataset,
  };

  // Deterministic serialization: fixed key order (object literals), no
  // indentation, trailing newline. Identical inputs => identical bytes.
  const json = `${JSON.stringify(bundle)}\n`;

  return { bundle, json, asOf, requestedAsOf, sources: resolutions, stats };
}

/** One entry in the derived output index. */
export interface DerivedIndexEntry {
  asOf: string;
  /** File name relative to the derived output directory. */
  path: string;
  aa: boolean;
  cursor: boolean;
}

export interface DerivedIndex {
  v: number;
  entries: DerivedIndexEntry[];
}

/** Parse an existing index file's contents (undefined when absent/empty). */
export function parseDerivedIndex(raw: string | undefined): DerivedIndex {
  if (raw === undefined || raw.trim() === "") {
    return { v: SCHEMA_VERSIONS.derived, entries: [] };
  }
  const parsed = JSON.parse(raw) as DerivedIndex;
  if (parsed.v !== SCHEMA_VERSIONS.derived || !Array.isArray(parsed.entries)) {
    throw new TypeError(`Unsupported derived index (v=${String(parsed.v)})`);
  }
  return parsed;
}

/**
 * Insert/replace an entry (by asOf) and serialize the index deterministically
 * (entries sorted by asOf, fixed key order, no indentation).
 */
export function upsertDerivedIndexEntry(index: DerivedIndex, entry: DerivedIndexEntry): string {
  // A mutable path such as latest.json cannot represent two observation times.
  const entries = [...index.entries.filter((e) => e.asOf !== entry.asOf && e.path !== entry.path), entry].sort((a, b) =>
    a.asOf.localeCompare(b.asOf),
  );
  return `${JSON.stringify({ v: index.v, entries })}\n`;
}
