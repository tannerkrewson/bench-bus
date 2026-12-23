import {
  EFFECTIVE_PRICING_URL,
  MODEL_CATALOG_URL,
  UpstreamError,
  fetchJson,
  isEmptySkeleton,
  mapWithConcurrency,
  rawCatalogResponseSchema,
  rawEffectivePricingResponseSchema,
  resolveCanonicalSlug,
} from "./api";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import {
  type AliasEntry,
  type CatalogModel,
  curatedAliases,
  frontierAliases,
  aaPricesAgree,
  isMissingReleaseMarker,
  isNameMatch,
  isReusedSlug,
  nameMatchedAliases,
  nameMatchedEntry,
  type AaCatalogIdentity,
  parseAliasFile,
  provisionalAliases,
  suggestAliases,
} from "./mapping";
import type { AaFrontierIdentity } from "../aa/frontier";
import type { CuratedModel } from "./curated";
import {
  openRouterModelPricingSchema,
  openRouterSnapshotPayloadSchema,
  type OpenRouterModelPricing,
  type OpenRouterSnapshotPayload,
} from "../../schemas/openrouter";
import {
  fetchOpenRouterProviderMetadata,
  type OpenRouterProviderDiscount,
  type OpenRouterProviderEndpoint,
} from "./discounts";

export const OPENROUTER_SOURCE_METADATA = {
  source: "openrouter",
  endpointUrl: EFFECTIVE_PRICING_URL,
  /** Repo-relative alias file path; kept stable as the mappingRef identifier. */
  mappingRef: "src/collectors/openrouter/openrouter-aliases.json",
} as const;

/** One mapped model that could not produce a validated record. */
export interface ModelFailure {
  aaModelSlug: string;
  openrouterId: string;
  /** no-data = empty-skeleton response; unresolved = id missing from catalog; upstream = network/shape. */
  category: "no-data" | "unresolved" | "upstream";
  detail: string;
}

export interface CollectorReport {
  observedAt: string;
  mappingRef: string;
  /** Provisional (unverified-identity) aliases that produced records. */
  provisionalUsed: string[];
  /** Advisory AA slugs with exactly one obvious OpenRouter match (for human curation). */
  suggestedObvious: { aaModelSlug: string; openrouterId: string }[];
  /** Advisory AA slugs with multiple candidates; requires human curation. */
  suggestedAmbiguous: { aaModelSlug: string; candidates: string[] }[];
  /** Advisory AA slugs with no catalog match found. */
  unmatchedCatalogModels: string[];
  /** Explicit curated identities absent from the current OpenRouter catalog. */
  unmatchedCuratedModels: string[];
  /** Frontier identities that had no unique exact catalog match. */
  unmatchedFrontierModels: string[];
  /** AA models whose only same-name OpenRouter model has different listed prices. */
  nameMatchPriceMismatches: string[];
  /** Aliases ignored because AA now uses their slug for a different model. */
  reusedSlugs: string[];
  /** Mapped models no longer in the OpenRouter catalog; skipped, not fatal. */
  missingFromCatalog: { aaModelSlug: string; openrouterId: string }[];
  /** Automatically linked models that could not be collected; skipped, not fatal. */
  skippedAutomatic: ModelFailure[];
  records: OpenRouterModelPricing[];
  failures: ModelFailure[];
}

export interface CollectorIo {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, options: { recursive: boolean }): Promise<unknown>;
}

export const nodeFs: CollectorIo = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, encoding) => writeFile(path, data, encoding),
  rename: (from, to) => rename(from, to),
  mkdir: (path, options) => mkdir(path, options),
};

export interface CollectorOptions {
  aliasPath: string;
  outPath?: string;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  backoffBaseMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Defaults to the real Node fs (nodeFs); tests inject fakes. */
  io?: CollectorIo;
  /** Automatic AA frontier identities to include before matching/dropping. */
  frontierModels?: readonly AaFrontierIdentity[];
  /** Explicit operator-forced identities, independent of frontier selection. */
  curatedModels?: readonly CuratedModel[];
  /** Current AA models, linked by unique name and matching listed prices when no alias exists. */
  aaModels?: readonly AaCatalogIdentity[];
  /** Fetch official provider discount metadata from OpenRouter model pages. */
  collectProviderDiscounts?: boolean;
  log?: (line: string) => void;
}

/** Fail-closed collector error: carries the full categorized report. */
export class CollectorError extends Error {
  constructor(
    readonly report: CollectorReport,
  ) {
    super(
      `OpenRouter collection failed for ${report.failures.length} of ` +
        `${report.records.length + report.failures.length} mapped models ` +
        `(${report.failures.map((f) => `[${f.category}] ${f.aaModelSlug}`).join(", ")}); no snapshot written`,
    );
    this.name = "CollectorError";
  }
}

/** Above this share of missing models, the OpenRouter catalog itself is suspect. */
export const MAX_MISSING_FROM_CATALOG_SHARE = 0.2;

/**
 * Collect effective pricing for every mapped model and produce a fully
 * validated snapshot payload.
 *
 * Fail-closed contract: if ANY mapped model the catalog lists fails (empty
 * skeleton, upstream error, validation failure), the run throws
 * CollectorError and no output file is written — a partial snapshot can
 * never replace a known-good one. OpenRouter routinely delists old models, so
 * a mapped model missing from the catalog is skipped and reported instead,
 * unless so many are missing that the catalog itself looks incomplete.
 */
export async function collectOpenRouterPricing(
  options: CollectorOptions,
): Promise<CollectorReport> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const io: CollectorIo = options.io ?? nodeFs;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const concurrency = options.concurrency ?? 3;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const retries = options.retries ?? 2;
  const backoffBaseMs = options.backoffBaseMs ?? 500;

  const rawAliases = await io.readFile(options.aliasPath, "utf8");
  const aliasFile = parseAliasFile(rawAliases, `alias file at ${options.aliasPath}`);

  const fetchOptions = { timeoutMs, retries, backoffBaseMs, fetchImpl };
  const catalogResponse = await fetchJson(MODEL_CATALOG_URL, rawCatalogResponseSchema, fetchOptions);
  const perMillion = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const value = Number(raw) * 1_000_000;
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const catalog: CatalogModel[] = catalogResponse.data.map((m) => ({
    id: m.id,
    canonicalSlug: m.canonical_slug,
    name: m.name,
    ...(m.pricing
      ? {
          listedInputPrice: perMillion(m.pricing.prompt),
          listedOutputPrice: perMillion(m.pricing.completion),
          ...(m.pricing.input_cache_read !== undefined
            ? { listedCacheReadPrice: perMillion(m.pricing.input_cache_read) }
            : {}),
          ...(m.pricing.input_cache_write !== undefined
            ? { listedCacheWritePrice: perMillion(m.pricing.input_cache_write) }
            : {}),
        }
      : {}),
  }));
  const rawCatalog = catalogResponse.data;
  const catalogById = new Map(catalog.map((model) => [model.id, model]));

  const currentAa = new Map((options.aaModels ?? []).map((model) => [model.slug, model]));
  // AA sometimes re-registers the same model under a new id; the name tells.
  const isReused = (entry: AliasEntry) => {
    const aaModel = currentAa.get(entry.aaModelSlug);
    if (!aaModel || !isReusedSlug(entry, aaModel.id)) return false;
    const target = catalogById.get(entry.openrouterId);
    return !target || !isNameMatch(aaModel, target.name);
  };
  const allCurated = curatedAliases(options.curatedModels ?? []);
  const reusedSlugs = [...new Set([...aliasFile.entries, ...allCurated].filter(isReused).map((entry) => entry.aaModelSlug))].sort();
  // Dropping the stale link lets the name match below find the new release.
  aliasFile.entries = aliasFile.entries.filter((entry) => !isReused(entry));
  const curated = allCurated.filter((entry) => !isReused(entry));

  // Frontier links match on slug, so a reused slug or one whose AA name carries
  // an unmatched release date must go through the name match instead.
  const reused = new Set(reusedSlugs);
  const frontierMatches = frontierAliases(
    (options.frontierModels ?? []).filter((model) => !reused.has(model.slug)),
    catalog,
  );
  const frontier = {
    ...frontierMatches,
    entries: frontierMatches.entries.filter((entry) => {
      const aaModel = currentAa.get(entry.aaModelSlug);
      const target = catalogById.get(entry.openrouterId);
      return !aaModel || !target || !isMissingReleaseMarker(aaModel.name, target);
    }),
  };
  const catalogIds = new Set(catalog.map((model) => model.id));
  const unmatchedCuratedModels = curated
    .filter((entry) => !catalogIds.has(entry.openrouterId))
    .map((entry) => entry.aaModelSlug)
    .sort();
  // Do not admit a curated identity that the catalog cannot resolve, but keep
  // it in the run report so a missing upstream identity is never silent.
  const curatedAdditions = curated.filter((entry) => catalogIds.has(entry.openrouterId));
  const ruleSlugs = new Set([
    ...aliasFile.entries, ...frontier.entries, ...curatedAdditions,
  ].map((entry) => entry.aaModelSlug));
  const nameMatched = nameMatchedAliases(
    (options.aaModels ?? []).filter((model) => !ruleSlugs.has(model.slug)),
    catalog,
  );
  // The catalog price is often OpenRouter's cheapest provider. Accept a
  // same-name model when any one of its providers sells at AA's listed prices.
  const nameMatchedEntries = [...nameMatched.entries];
  const nameMatchPriceMismatches: string[] = [];
  const endpointPrices = new Map<string, Promise<{ input: number; output: number }[]>>();
  for (const { model, openrouterId } of nameMatched.priceMismatches) {
    if (!endpointPrices.has(openrouterId)) {
      endpointPrices.set(openrouterId, fetchEndpointPrices(openrouterId, fetchImpl, timeoutMs).catch((error: unknown) => {
        log(`endpoint prices unavailable for ${openrouterId}: ${String(error)}`);
        return [];
      }));
    }
    const prices = await endpointPrices.get(openrouterId)!;
    if (prices.some(({ input, output }) => aaPricesAgree(model, input, output))) {
      nameMatchedEntries.push(nameMatchedEntry(model, openrouterId));
    } else {
      nameMatchPriceMismatches.push(model.slug);
    }
  }
  nameMatchPriceMismatches.sort();
  const additions = [...frontier.entries, ...curatedAdditions, ...nameMatchedEntries];
  // Pipeline-selected links are best effort: one failing must not block the rest.
  const automaticSlugs = new Set([...frontier.entries, ...nameMatchedEntries].map((entry) => entry.aaModelSlug));
  const existingSlugs = new Set(aliasFile.entries.map((entry) => entry.aaModelSlug));
  const uniqueAdditions = additions.filter((entry) => {
    if (existingSlugs.has(entry.aaModelSlug)) return false;
    existingSlugs.add(entry.aaModelSlug);
    return true;
  });
  const entries: AliasEntry[] = [...aliasFile.entries, ...uniqueAdditions];
  const effectiveAliasFile = { ...aliasFile, entries };
  const effectiveProvisionalUsed = provisionalAliases(effectiveAliasFile).map((e) => e.aaModelSlug);
  const providerMetadataCache = new Map<string, ReturnType<typeof fetchOpenRouterProviderMetadata>>();
  const providerMetadataFor = (openrouterId: string) => {
    const cached = providerMetadataCache.get(openrouterId);
    if (cached) return cached;
    const request = fetchOpenRouterProviderMetadata(openrouterId, fetchImpl, timeoutMs).catch((error: unknown) => {
      log(`discount metadata unavailable for ${openrouterId}: ${String(error)}`);
      return { endpoints: [] as OpenRouterProviderEndpoint[], discounts: [] as OpenRouterProviderDiscount[] };
    });
    providerMetadataCache.set(openrouterId, request);
    return request;
  };

  // Advisory suggestions for human curation; frontier entries are already
  // admitted above because they were selected by a deterministic rule.
  const knownAaSlugs = entries.map((e) => e.aaModelSlug);
  const suggestions = suggestAliases(knownAaSlugs, catalog);
  // AA models we do not map at all cannot be suggested from here (we only
  // know AA slugs present in the alias file), so unmatched refers to those.
  const unmatchedCatalogModels = suggestions.unmatched;

  const observedAt = now().toISOString();
  const records: OpenRouterModelPricing[] = [];
  const failures: ModelFailure[] = [];

  // Delisted identities only sanction stored history; there is nothing to fetch.
  const delisted = entries.filter((entry) => entry.status === "delisted");
  for (const entry of delisted) log(`skipping delisted ${entry.aaModelSlug} (${entry.openrouterId})`);
  const missingFromCatalog: CollectorReport["missingFromCatalog"] = [];
  const mapped = entries.filter((entry) => entry.status !== "delisted");
  const collectable = mapped.flatMap((entry): AliasEntry[] => {
    if (resolveCanonicalSlug(rawCatalog, entry.openrouterId) !== undefined) return [entry];
    // A retired discounted tier falls back to the regular model it discounted.
    const { undiscountedOpenrouterId, ...rest } = entry;
    if (undiscountedOpenrouterId && resolveCanonicalSlug(rawCatalog, undiscountedOpenrouterId) !== undefined) {
      log(`${entry.openrouterId} is gone; pricing ${entry.aaModelSlug} from ${undiscountedOpenrouterId}`);
      return [{ ...rest, openrouterId: undiscountedOpenrouterId }];
    }
    missingFromCatalog.push({ aaModelSlug: entry.aaModelSlug, openrouterId: entry.openrouterId });
    return [];
  });
  if (missingFromCatalog.length > mapped.length * MAX_MISSING_FROM_CATALOG_SHARE) {
    for (const { aaModelSlug, openrouterId } of missingFromCatalog) {
      failures.push({
        aaModelSlug,
        openrouterId,
        category: "unresolved",
        detail: `OpenRouter catalog has no resolvable canonical slug for id "${openrouterId}"`,
      });
    }
  }

  await mapWithConcurrency(collectable, concurrency, async (entry: AliasEntry) => {
    try {
      const canonicalSlug = resolveCanonicalSlug(rawCatalog, entry.openrouterId);
      if (canonicalSlug === undefined || canonicalSlug.startsWith("~")) {
        failures.push({
          aaModelSlug: entry.aaModelSlug,
          openrouterId: entry.openrouterId,
          category: "unresolved",
          detail: `OpenRouter catalog has no resolvable canonical slug for id "${entry.openrouterId}"`,
        });
        return;
      }
      const url = `${EFFECTIVE_PRICING_URL}?permaslug=${encodeURIComponent(canonicalSlug)}&shape=v7&variant=standard`;
      const response = await fetchJson(url, rawEffectivePricingResponseSchema, fetchOptions);
      if (isEmptySkeleton(response.data)) {
        failures.push({
          aaModelSlug: entry.aaModelSlug,
          openrouterId: entry.openrouterId,
          category: "no-data",
          detail: `Empty-skeleton response for canonical slug "${canonicalSlug}" (no effective pricing data)`,
        });
        return;
      }
      const pageMetadata = options.collectProviderDiscounts
        ? await providerMetadataFor(entry.openrouterId)
        : { endpoints: [] as OpenRouterProviderEndpoint[], discounts: [] as OpenRouterProviderDiscount[] };
      const pageDiscounts = pageMetadata.discounts;
      const endpointsById = new Map(pageMetadata.endpoints.map((endpoint) => [endpoint.endpointId, endpoint]));
      const discountsByProvider = new Map(
        pageDiscounts.map((discount) => [discount.providerSlug, discount]),
      );
      const undiscounted = entry.undiscountedOpenrouterId
        ? catalogById.get(entry.undiscountedOpenrouterId)
        : undefined;
      if (entry.undiscountedOpenrouterId && (
        undiscounted === undefined ||
        undiscounted.listedInputPrice === undefined ||
        undiscounted.listedOutputPrice === undefined
      )) {
        failures.push({
          aaModelSlug: entry.aaModelSlug,
          openrouterId: entry.openrouterId,
          category: "unresolved",
          detail:
            `Undiscounted OpenRouter model "${entry.undiscountedOpenrouterId}" ` +
            "is missing from the catalog or has no listed input/output prices",
        });
        return;
      }
      const providerSummaries = response.data.providerSummaries.map((p) => {
        const endpoint = endpointsById.get(p.endpointId);
        const pageDiscount = discountsByProvider.get(p.providerSlug);
        // Precedence is explicit: fields from the effective-pricing provider
        // row, then the model-page provider listing, then the mapped
        // undiscounted catalog model. The more indirect sources never replace
        // a value supplied by the effective endpoint.
        const listedInputPrice =
          p.listedInputPrice ?? pageDiscount?.listedInputPrice ?? undiscounted?.listedInputPrice;
        const listedOutputPrice =
          p.listedOutputPrice ?? pageDiscount?.listedOutputPrice ?? undiscounted?.listedOutputPrice;
        const discountPercentage =
          p.discountPercentage ?? pageDiscount?.discountPercentage;
        return {
          providerName: p.providerName,
          providerSlug: p.providerSlug,
          effectiveInputPrice: p.effectiveInputPrice,
          effectiveOutputPrice: p.effectiveOutputPrice,
          ...(listedInputPrice !== undefined ? { listedInputPrice } : {}),
          ...(listedOutputPrice !== undefined ? { listedOutputPrice } : {}),
          ...(discountPercentage !== undefined ? { discountPercentage } : {}),
          ...(entry.undiscountedOpenrouterId
            ? { undiscountedModelId: entry.undiscountedOpenrouterId }
            : {}),
          ...(endpoint?.serviceTier !== undefined ? { serviceTier: endpoint.serviceTier } : {}),
        };
      });
      const listed = catalogById.get(entry.openrouterId);
      const candidate = {
        permaslug: entry.openrouterId,
        aaModelSlug: entry.aaModelSlug,
        aaModelId: currentAa.get(entry.aaModelSlug)?.id ?? entry.aaModelId,
        weightedInputPrice: response.data.weightedInputPrice,
        weightedOutputPrice: response.data.weightedOutputPrice,
        providerSummaries,
        ...(listed?.listedInputPrice !== undefined ? { listedInputPrice: listed.listedInputPrice } : {}),
        ...(listed?.listedOutputPrice !== undefined ? { listedOutputPrice: listed.listedOutputPrice } : {}),
        ...(listed?.listedCacheReadPrice !== undefined
          ? { listedCacheReadPrice: listed.listedCacheReadPrice }
          : {}),
        ...(listed?.listedCacheWritePrice !== undefined
          ? { listedCacheWritePrice: listed.listedCacheWritePrice }
          : {}),
        ...(listed?.name ? { catalogName: listed.name } : {}),
      };
      const parsed = openRouterModelPricingSchema.safeParse(candidate);
      if (!parsed.success) {
        failures.push({
          aaModelSlug: entry.aaModelSlug,
          openrouterId: entry.openrouterId,
          category: "upstream",
          detail: `Record failed shared-schema validation: ${parsed.error.message}`,
        });
        return;
      }
      records.push(parsed.data);
      log(`collected ${entry.aaModelSlug} (${canonicalSlug}): ${parsed.data.providerSummaries.length} providers`);
    } catch (error) {
      const detail = error instanceof UpstreamError
        ? error.message
        : `Unexpected error: ${String(error)}`;
      failures.push({
        aaModelSlug: entry.aaModelSlug,
        openrouterId: entry.openrouterId,
        category: "upstream",
        detail,
      });
    }
  });

  const mappedAaSlugs = new Set(effectiveAliasFile.entries.map((entry) => entry.aaModelSlug));
  const skippedAutomatic = failures.filter((failure) =>
    automaticSlugs.has(failure.aaModelSlug) && !aliasFile.entries.some((entry) => entry.aaModelSlug === failure.aaModelSlug));
  const fatalFailures = failures.filter((failure) => !skippedAutomatic.includes(failure));
  for (const failure of skippedAutomatic) log(`skipping automatic link ${failure.aaModelSlug} (${failure.openrouterId}): ${failure.detail}`);
  const report: CollectorReport = {
    observedAt,
    mappingRef: OPENROUTER_SOURCE_METADATA.mappingRef,
    provisionalUsed: effectiveProvisionalUsed,
    suggestedObvious: suggestions.obvious.filter(
      (s) => !effectiveAliasFile.entries.some((e) => e.aaModelSlug === s.aaModelSlug),
    ),
    suggestedAmbiguous: suggestions.ambiguous,
    unmatchedCatalogModels,
    unmatchedCuratedModels,
    unmatchedFrontierModels: [
      ...frontier.unmatched.filter((slug) => !mappedAaSlugs.has(slug)),
      ...frontier.ambiguous
        .filter((model) => !mappedAaSlugs.has(model.aaModelSlug))
        .map((model) => model.aaModelSlug),
    ].sort(),
    nameMatchPriceMismatches,
    reusedSlugs,
    missingFromCatalog,
    skippedAutomatic,
    records: records.sort((a, b) => (a.aaModelSlug < b.aaModelSlug ? -1 : a.aaModelSlug > b.aaModelSlug ? 1 : 0)),
    failures: fatalFailures,
  };

  if (fatalFailures.length > 0) {
    throw new CollectorError(report);
  }
  return report;
}

/**
 * Per-provider prices (USD per 1M tokens) from OpenRouter's public endpoints
 * API. A provider running a discount also contributes its pre-discount price,
 * which is the one AA lists.
 */
async function fetchEndpointPrices(
  openrouterId: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ input: number; output: number }[]> {
  const response = await fetchImpl(`https://openrouter.ai/api/v1/models/${openrouterId}/endpoints`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as { data?: { endpoints?: { pricing?: { prompt?: string; completion?: string; discount?: number } }[] } };
  return (body.data?.endpoints ?? []).flatMap(({ pricing }) => {
    const input = Number(pricing?.prompt) * 1e6;
    const output = Number(pricing?.completion) * 1e6;
    if (!Number.isFinite(input) || !Number.isFinite(output) || input <= 0 || output <= 0) return [];
    const paid = 1 - Number(pricing?.discount ?? 0);
    return paid > 0 && paid < 1 ? [{ input, output }, { input: input / paid, output: output / paid }] : [{ input, output }];
  });
}

/**
 * Serialize the validated snapshot payload deterministically and write it
 * atomically (temp file + rename) so a crash mid-write cannot corrupt output.
 */
export async function writeSnapshotPayload(
  report: CollectorReport,
  outPath: string,
  io: CollectorIo = nodeFs,
): Promise<void> {
  const payload: OpenRouterSnapshotPayload = {
    observedAt: report.observedAt,
    source: { ...OPENROUTER_SOURCE_METADATA },
    records: report.records,
  };
  const validated = openRouterSnapshotPayloadSchema.parse(payload);
  const serialized = JSON.stringify(validated, null, 2) + "\n";
  const tmpPath = `${outPath}.tmp`;
  const parent = outPath.slice(0, Math.max(outPath.lastIndexOf("/"), 0)) || ".";
  await io.mkdir(parent, { recursive: true });
  await io.writeFile(tmpPath, serialized, "utf8");
  await io.rename(tmpPath, outPath);
}

export function formatReport(report: CollectorReport): string {
  const lines = [
    `OpenRouter collection @ ${report.observedAt} (mapping: ${report.mappingRef})`,
    `records: ${report.records.length}`,
  ];
  if (report.provisionalUsed.length > 0) {
    lines.push(`PROVISIONAL aliases used (unverified identity): ${report.provisionalUsed.join(", ")}`);
  }
  if ((report.nameMatchPriceMismatches ?? []).length > 0) {
    lines.push(
      `same-name OpenRouter models with no provider at AA's listed prices (not linked; review): ` +
        report.nameMatchPriceMismatches.join(", "),
    );
  }
  if (report.reusedSlugs.length > 0) {
    lines.push(`aliases ignored because AA reused the slug for another model: ${report.reusedSlugs.join(", ")}`);
  }
  if (report.missingFromCatalog.length > 0) {
    lines.push(
      `skipped models missing from the OpenRouter catalog (mark as delisted): ` +
        report.missingFromCatalog.map((m) => `${m.aaModelSlug} (${m.openrouterId})`).join(", "),
    );
  }
  for (const failure of report.skippedAutomatic ?? []) {
    lines.push(`skipped automatic link [${failure.category}] ${failure.aaModelSlug} (${failure.openrouterId}): ${failure.detail}`);
  }
  if (report.suggestedObvious.length > 0) {
    lines.push(
      `suggested obvious matches (review and add to the alias file): ` +
        report.suggestedObvious.map((s) => `${s.aaModelSlug} -> ${s.openrouterId}`).join("; "),
    );
  }
  if (report.suggestedAmbiguous.length > 0) {
    lines.push(
      `AMBIGUOUS matches needing human curation: ` +
        report.suggestedAmbiguous.map((s) => `${s.aaModelSlug} -> [${s.candidates.join(", ")}]`).join("; "),
    );
  }
  if (report.unmatchedCuratedModels.length > 0) {
    lines.push(`unmatched curated OpenRouter models: ${report.unmatchedCuratedModels.join(", ")}`);
  }
  if (report.unmatchedFrontierModels.length > 0) {
    lines.push(`unmatched AA frontier models: ${report.unmatchedFrontierModels.join(", ")}`);
  }
  for (const failure of report.failures) {
    lines.push(`FAILURE [${failure.category}] ${failure.aaModelSlug} (${failure.openrouterId}): ${failure.detail}`);
  }
  return lines.join("\n");
}
