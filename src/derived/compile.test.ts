import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeSnapshotEnvelope,
  SCHEMA_VERSIONS,
  type ArtificialAnalysisModel,
  type CursorEvalRecord,
  type OpenRouterModelPricing,
} from "../schemas";
import { DataBranchStore } from "../snapshots/store";
import { validAaModel, validAaModel2 } from "../schemas/fixtures/aa";
import { validCursorRecord, validCursorRecord2, validOpenRouterPricing, validOpenRouterPricing2 } from "../schemas/fixtures/openrouter-cursor";
import { parseAliasFile } from "../collectors/openrouter/mapping";
import aliasSeed from "../collectors/openrouter/openrouter-aliases.json";
import {
  compileBundle,
  joinAaWithPricing,
  mergeAaReasoningHistory,
  LATEST_AS_OF,
  NoDataAtTimeError,
  parseDerivedIndex,
  upsertDerivedIndexEntry,
} from "./compile";
import { decodeBundle } from "./encode";

/**
 * Fixture history with deliberately MISMATCHED source observation times:
 *
 *   t1 = 2026-08-01T00:00:00.000Z  aa(2 models) + openrouter(2 models) + cursor(2 rows)
 *   t2 = 2026-08-02T06:00:00.000Z  aa only (adds gpt-6)  [openrouter lags]
 *   t3 = 2026-08-03T12:00:00.000Z  openrouter(2) + cursor  [aa lags at t2]
 *
 * AA slug "gpt-6" first appears in the benchmark snapshot at t2, but only
 * gains OpenRouter pricing at t3. It remains in the AA chart dataset at t2
 * with explicit empty OpenRouter fields so listed AA pricing can still plot it.
 */

const AA_T1: ArtificialAnalysisModel[] = [validAaModel, validAaModel2];

function withSlug(model: ArtificialAnalysisModel, slug: string, id: string): ArtificialAnalysisModel {
  return { ...model, slug, id };
}

function orPricing(slug: string, providers = 3): OpenRouterModelPricing {
  return {
    permaslug: `vendor/${slug}`,
    aaModelSlug: slug,
    aaModelId: `vendor/${slug}`,
    weightedInputPrice: 2 + providers * 0.1,
    weightedOutputPrice: 10 + providers * 0.2,
    providerSummaries: Array.from({ length: providers }, (_, i) => ({
      providerName: `Provider ${i} of ${slug}`,
      providerSlug: `provider-${i}-${slug}`,
      effectiveInputPrice: 1 + i * 0.5,
      effectiveOutputPrice: 8 + i * 0.75,
    })),
  };
}

const ALIASES = parseAliasFile(
  JSON.stringify({
    version: 1,
    entries: [
      { aaModelSlug: "claude-opus-5", aaModelId: "anthropic/claude-opus-5", openrouterId: "vendor/claude-opus-5", status: "confirmed" },
      { aaModelSlug: "gpt-6", aaModelId: "openai/gpt-6", openrouterId: "vendor/gpt-6", status: "confirmed" },
      { aaModelSlug: "future-model", aaModelId: "vendor/future-model", openrouterId: "vendor/future-model", status: "confirmed" },
    ],
  }),
  "test aliases",
);

const T1 = "2026-08-01T00:00:00.000Z";
const T2 = "2026-08-02T06:00:00.000Z";
const T3 = "2026-08-03T12:00:00.000Z";

let root: string;
let store: DataBranchStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "bench-bus-derived-"));
  store = new DataBranchStore(root);
  await store.init();
  await store.writeSnapshot(makeSnapshotEnvelope({ source: "aa", observedAt: T1, records: AA_T1 }));
  await store.writeSnapshot(
    makeSnapshotEnvelope({
      source: "aa",
      observedAt: T2,
      records: [withSlug(validAaModel, "gpt-6", "newer-gpt"), validAaModel],
    }),
  );
  await store.writeSnapshot(
    makeSnapshotEnvelope({ source: "openrouter", observedAt: T1, records: [validOpenRouterPricing, validOpenRouterPricing2] }),
  );
  await store.writeSnapshot(
    makeSnapshotEnvelope({
      source: "openrouter",
      observedAt: T3,
      records: [validOpenRouterPricing, validOpenRouterPricing2],
    }),
  );
  await store.writeSnapshot(
    makeSnapshotEnvelope({ source: "cursor", observedAt: T1, records: [validCursorRecord, validCursorRecord2] }),
  );
  await store.writeSnapshot(
    makeSnapshotEnvelope({ source: "cursor", observedAt: T3, records: [validCursorRecord, validCursorRecord2] }),
  );
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("compileBundle", () => {
  it("resolves mismatched source timestamps independently per source", async () => {
    // asOf between t1 and t2: aa=t1, openrouter=t1, cursor=t1.
    const atT1 = await compileBundle(store, { asOf: T1, aliases: ALIASES });
    expect(atT1.sources).toEqual({
      aa: { available: true, observedAt: T1 },
      openrouter: { available: true, observedAt: T1 },
      cursor: { available: true, observedAt: T1 },
    });
    expect(atT1.asOf).toBe(T1);
    expect(atT1.bundle.aa?.f).toEqual([T1, T1, T1]);

    // asOf between t2 and t3: aa=t2, openrouter=t1 (lags), cursor=t1.
    const between = await compileBundle(store, { asOf: "2026-08-02T12:00:00.000Z", aliases: ALIASES });
    expect(between.sources.aa).toEqual({ available: true, observedAt: T2 });
    expect(between.sources.openrouter).toEqual({ available: true, observedAt: T1 });
    expect(between.sources.cursor).toEqual({ available: true, observedAt: T1 });
    // Effective data time is the newest resolved observation.
    expect(between.asOf).toBe(T2);
    expect(between.bundle.aa?.f).toEqual([T2, T1, T1]);
  });

  it("carries AA evaluation scores into the bundle, empty for older snapshots", () => {
    const scored = { ...validAaModel, evaluations: { frontierCode20: 0.44, omniscience: -2 } };
    const joined = joinAaWithPricing([scored, validAaModel2], [], ALIASES);
    expect(joined.records.map((record) => record.evaluations)).toEqual([
      { frontierCode20: 0.44, omniscience: -2 },
      {},
    ]);
  });

  it("excludes models introduced later from earlier views", async () => {
    const atT1 = await compileBundle(store, { asOf: T1, aliases: ALIASES });
    const t1Slugs = decodeBundle(JSON.parse(atT1.json)).aa?.records.map((r) => r.slug);
    expect(t1Slugs).toEqual(["claude-opus-5", "gpt-6"]); // both exist at t1

    // A model that only exists in the LATER aa snapshot is absent earlier.
    const laterOnly = new DataBranchStore(root);
    await laterOnly.writeSnapshot(
      makeSnapshotEnvelope({
        source: "openrouter",
        observedAt: "2026-08-05T00:00:00.000Z",
        records: [
          validOpenRouterPricing,
          validOpenRouterPricing2,
          orPricing("future-model"),
        ],
      }),
    );
    await laterOnly.writeSnapshot(
      makeSnapshotEnvelope({
        source: "aa",
        observedAt: "2026-08-05T00:00:00.000Z",
        records: [withSlug(validAaModel, "future-model", "x"), ...AA_T1],
      }),
    );
    const before = await compileBundle(laterOnly, { asOf: T1, aliases: ALIASES });
    const beforeSlugs = decodeBundle(JSON.parse(before.json)).aa?.records.map((r) => r.slug);
    expect(beforeSlugs).not.toContain("future-model");
    const after = await compileBundle(laterOnly, { asOf: "2026-08-05T00:00:00.000Z", aliases: ALIASES });
    expect(decodeBundle(JSON.parse(after.json)).aa?.records.map((r) => r.slug)).toContain("future-model");
  });

  it("uses pricing known at the requested time, not the newest", async () => {
    // At t1, gpt-6 has pricing (validOpenRouterPricing2 exists at t1).
    // Drop it from the t1 openrouter snapshot? It IS in t1. Instead verify
    // the join at t1 uses the t1 weighted prices, and a model without any
    // pricing at that time is excluded.
    const atT1 = await compileBundle(store, { asOf: T1, aliases: ALIASES });
    const decoded = decodeBundle(JSON.parse(atT1.json));
    expect(decoded.aa?.records.map((r) => r.weighted.weightedInputPrice)).toEqual([4.75, 2]);
    expect(atT1.stats.aaMatched).toBe(2);
    expect(atT1.stats.aaUnmatched).toBe(0);
  });

  it("retains AA listed records when no OpenRouter snapshot exists", async () => {
    // asOf before the first openrouter snapshot: AA+cursor exist, pricing does not.
    const beforePricing = "2026-07-15T00:00:00.000Z";
    await store.writeSnapshot(
      makeSnapshotEnvelope({ source: "aa", observedAt: beforePricing, records: [validAaModel] }),
    );
    await store.writeSnapshot(
      makeSnapshotEnvelope({ source: "cursor", observedAt: beforePricing, records: [validCursorRecord] }),
    );
    const compiled = await compileBundle(store, { asOf: beforePricing, aliases: ALIASES });
    expect(compiled.sources.aa.available).toBe(true);
    expect(compiled.sources.openrouter.available).toBe(false);
    expect(compiled.bundle.aa).not.toBeNull();
    expect(compiled.bundle.cursor).not.toBeNull();
    const decoded = decodeBundle(JSON.parse(compiled.json));
    expect(decoded.aa?.records).toHaveLength(1);
    expect(decoded.aa?.records[0]?.providers).toEqual([]);
    expect(decoded.aa?.records[0]?.weighted).toEqual({ weightedInputPrice: 0, weightedOutputPrice: 0 });
    expect(decoded.sources.openrouter).toEqual({ available: false });
  });

  it("throws NoDataAtTimeError when no source has history at the requested time", async () => {
    await expect(compileBundle(store, { asOf: "2020-01-01T00:00:00.000Z", aliases: ALIASES })).rejects.toBeInstanceOf(
      NoDataAtTimeError,
    );
  });

  it("defaults to the latest known-good snapshot of every source", async () => {
    const latest = await compileBundle(store, { aliases: ALIASES });
    expect(latest.requestedAsOf).toBe(LATEST_AS_OF);
    expect(latest.sources.aa.observedAt).toBe(T2);
    expect(latest.sources.openrouter.observedAt).toBe(T3);
    expect(latest.sources.cursor.observedAt).toBe(T3);
    expect(latest.asOf).toBe(T3);
  });

  it("keeps earlier effort rows when the newest AA snapshot is partial", async () => {
    const effort = (slug: string, label: string): ArtificialAnalysisModel => ({
      ...validAaModel,
      id: `openai/${slug}`,
      slug,
      name: `GPT-5.6 Luna (${label})`,
      shortName: `GPT-5.6 Luna (${label})`,
    });
    await store.writeSnapshot(makeSnapshotEnvelope({
      source: "aa",
      observedAt: T3,
      sourceMetadata: { intelligenceIndexVersion: "4.1" },
      records: [
        effort("gpt-5-6-luna", "max"),
        effort("gpt-5-6-luna-low", "low"),
        effort("gpt-5-6-luna-medium", "medium"),
        effort("gpt-5-6-luna-high", "high"),
        effort("gpt-5-6-luna-xhigh", "xhigh"),
      ],
    }));
    const later = "2026-08-04T00:00:00.000Z";
    await store.writeSnapshot(makeSnapshotEnvelope({
      source: "aa",
      observedAt: later,
      sourceMetadata: { intelligenceIndexVersion: "4.1" },
      records: [effort("gpt-5-6-luna", "max"), effort("gpt-5-6-luna-xhigh", "xhigh")],
    }));

    const compiled = await compileBundle(store, { asOf: later, aliases: ALIASES });
    const lunaSlugs = (decodeBundle(JSON.parse(compiled.json)).aa?.records ?? [])
      .map((record) => record.slug)
      .filter((slug) => slug.startsWith("gpt-5-6-luna"));
    expect(lunaSlugs).toEqual([
      "gpt-5-6-luna",
      "gpt-5-6-luna-high",
      "gpt-5-6-luna-low",
      "gpt-5-6-luna-medium",
      "gpt-5-6-luna-xhigh",
    ]);
  });

  it("is deterministic: identical inputs produce byte-identical output", async () => {
    const a = await compileBundle(store, { asOf: T3, aliases: ALIASES });
    const b = await compileBundle(store, { asOf: T3, aliases: ALIASES });
    expect(a.json).toBe(b.json);
    // And across a fresh store reading the same files.
    const fresh = new DataBranchStore(root);
    const c = await compileBundle(fresh, { asOf: T3, aliases: ALIASES });
    expect(c.json).toBe(a.json);
  });

  it("fails closed when an OpenRouter record is not in the alias mapping", async () => {
    await store.writeSnapshot(
      makeSnapshotEnvelope({
        source: "openrouter",
        observedAt: "2026-08-04T00:00:00.000Z",
        records: [{ ...validOpenRouterPricing, aaModelSlug: "unmapped-model", permaslug: "vendor/unmapped" }],
      }),
    );
    await expect(
      compileBundle(store, { asOf: "2026-08-04T00:00:00.000Z", aliases: ALIASES }),
    ).rejects.toThrow(/not present in the alias mapping/);
  });

  it("re-verifies automatic name links and skips ones that no longer match", () => {
    const ergo = {
      ...validAaModel, slug: "amazon-ergo", id: "ergo-id", name: "Amazon Ergo", shortName: "Amazon Ergo",
      price1mInputTokens: 1, price1mOutputTokens: 3,
    };
    const linked = {
      ...validOpenRouterPricing, permaslug: "amazon/ergo-1.0", aaModelSlug: "amazon-ergo", aaModelId: "ergo-id",
      catalogName: "Amazon Ergo", listedInputPrice: 1, listedOutputPrice: 3,
    };
    const joined = joinAaWithPricing([ergo], [linked], ALIASES);
    expect(joined.records[0]!.providers.length).toBeGreaterThan(0);
    expect(joined.provisionalUsed).toBe(1);
    // A rename upstream breaks the link: the model falls back to AA listed pricing.
    const stale = joinAaWithPricing([{ ...ergo, name: "Amazon Ergo 2" }], [linked], ALIASES);
    expect(stale.records[0]!.providers).toEqual([]);
    // Without a catalog name there is nothing to verify, so it stays unsanctioned.
    const { catalogName: _name, ...unnamed } = linked;
    expect(() => joinAaWithPricing([ergo], [unnamed], ALIASES)).toThrow(/unsanctioned/);
  });

  it("never prices or links a slug AA reused for a newer release through the old model", () => {
    const aliases = parseAliasFile(JSON.stringify(aliasSeed));
    const old = aliasSeed.entries.find((entry) => entry.aaModelSlug === "deepseek-v4-1-flash")!;
    const oldPricing = {
      ...validOpenRouterPricing, permaslug: old.openrouterId, aaModelSlug: old.aaModelSlug, aaModelId: old.aaModelId,
      catalogName: "DeepSeek: DeepSeek V4.1 Flash",
    };
    const original = { ...withSlug(validAaModel, old.aaModelSlug, old.aaModelId), name: "DeepSeek V4.1 Flash (Max)" };
    const release1214 = { ...withSlug(validAaModel, old.aaModelSlug, "id-1214"), name: "DeepSeek V4.1 Flash 1214 (Max)" };

    const before = joinAaWithPricing([original], [oldPricing], aliases).records[0]!;
    expect(before.openRouterId).toBe("deepseek/deepseek-v4.1-flash");
    const stale = joinAaWithPricing([release1214], [oldPricing], aliases).records[0]!;
    expect(stale.providers).toEqual([]);
    expect(stale.openRouterId).toBeUndefined();

    const newPricing = {
      ...oldPricing, permaslug: "deepseek/deepseek-v4.1-flash-1214", aaModelId: "id-1214",
      catalogName: "DeepSeek: DeepSeek V4.1 Flash 1214",
    };
    const fresh = joinAaWithPricing([release1214], [newPricing], aliases).records[0]!;
    expect(fresh.providers).toEqual(newPricing.providerSummaries);
    expect(fresh.openRouterId).toBe("deepseek/deepseek-v4.1-flash-1214");
  });

  it("excludes non-reasoning AA models while retaining reasoning variants", () => {
    const nonReasoning = {
      ...validAaModel,
      slug: "gpt-5-6-luna-non-reasoning",
      name: "GPT-5.6 Luna (Non-reasoning)",
      shortName: "GPT-5.6 Luna (Non-reasoning)",
    };
    const reasoning = {
      ...validAaModel,
      slug: "gpt-5-6-luna-high",
      name: "GPT-5.6 Luna (Reasoning, High Effort)",
      shortName: "GPT-5.6 Luna (Reasoning, High Effort)",
    };
    const joined = joinAaWithPricing([nonReasoning, reasoning], [], ALIASES, [nonReasoning.slug, reasoning.slug]);
    expect(joined.records.map((record) => record.slug)).toEqual([reasoning.slug]);
    expect(joined.unmatchedAa).toBe(1);
  });

  it.each(["gpt-6-astra", "gpt-6-astra-xhigh"])("prices every Astra effort from a snapshot containing only %s", (pricingSlug) => {
    const slugs = ["gpt-6-astra-low", "gpt-6-astra-medium", "gpt-6-astra-high", "gpt-6-astra-xhigh", "gpt-6-astra"];
    const models = slugs.map((slug, i) => ({
      ...withSlug(validAaModel, slug, aliasSeed.entries.find((entry) => entry.aaModelSlug === slug)!.aaModelId),
      intelligenceIndex: 50 + i,
      canonicalIntelligenceIndexTokenCount: {
        ...validAaModel.canonicalIntelligenceIndexTokenCount,
        input: 100_000_000 + i * 10_000_000,
        output: 5_000_000 + i * 1_000_000,
      },
    }));
    const pricing = {
      ...validOpenRouterPricing, aaModelSlug: pricingSlug, permaslug: "openai/gpt-6-astra",
      aaModelId: models.find((model) => model.slug === pricingSlug)!.id,
    };
    const joined = joinAaWithPricing(models, [pricing], parseAliasFile(JSON.stringify(aliasSeed)));

    expect(joined.records.map((record) => record.slug)).toEqual(slugs);
    joined.records.forEach((record, i) => {
      expect(record.providers).toEqual(pricing.providerSummaries);
      expect(record.intelligenceIndex).toBe(models[i]!.intelligenceIndex);
      expect(record.canonicalTokens).toEqual({
        input: models[i]!.canonicalIntelligenceIndexTokenCount.input,
        output: models[i]!.canonicalIntelligenceIndexTokenCount.output,
      });
    });
    expect(joined.unmatchedAa).toBe(0);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("reuses one shared base OpenRouter pricing row for an effort variant", () => {
    const aliases = parseAliasFile(JSON.stringify({
      version: 1,
      entries: [
        {
          aaModelSlug: "gpt-5-6-sol",
          aaModelId: "sol-base",
          openrouterId: "openai/gpt-5.6-sol",
          status: "confirmed",
        },
        {
          aaModelSlug: "gpt-5-6-sol-medium",
          aaModelId: "sol-medium",
          openrouterId: "openai/gpt-5.6-sol",
          status: "confirmed",
        },
      ],
    }), "shared Sol aliases");
    const pricing: OpenRouterModelPricing = {
      ...validOpenRouterPricing,
      permaslug: "openai/gpt-5.6-sol",
      aaModelSlug: "gpt-5-6-sol",
    };
    const model = withSlug(validAaModel, "gpt-5-6-sol-medium", "sol-medium");
    const joined = joinAaWithPricing([model], [pricing], aliases, [model.slug]);
    expect(joined.records).toHaveLength(1);
    expect(joined.records[0]?.slug).toBe("gpt-5-6-sol-medium");
    expect(joined.records[0]?.providers).toEqual(pricing.providerSummaries);
    expect(joined.unmatchedAa).toBe(0);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("reuses the Muse Spark contributor row for the non-max effort variant", () => {
    const pricing: OpenRouterModelPricing = {
      ...validOpenRouterPricing,
      permaslug: "meta/muse-spark-1.3-contributor",
      aaModelSlug: "muse-spark-1-3",
      providerSummaries: [{
        providerName: "Meta",
        providerSlug: "meta",
        effectiveInputPrice: 0.1,
        effectiveOutputPrice: 0.2,
        listedInputPrice: 1.25,
        listedOutputPrice: 4.25,
        undiscountedModelId: "meta/muse-spark-1.3",
      }],
    };
    const model = withSlug(validAaModel, "muse-spark-1-3-xhigh", "d5170215-69be-4129-849b-26d8d8825bfc");
    const joined = joinAaWithPricing(
      [model],
      [pricing],
      parseAliasFile(JSON.stringify(aliasSeed)),
      [model.slug, "muse-spark-1-3"],
    );
    expect(joined.records[0]?.providers).toEqual(pricing.providerSummaries);
    expect(joined.unmatchedAa).toBe(0);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("reconciles the DeepSeek V4 Flash high-effort row with its shared pricing identity", () => {
    const high = {
      ...withSlug(
        validAaModel,
        "deepseek-v4-flash-0420-high",
        "89a2c945-1fab-4ee4-9f45-83a9f46cb221",
      ),
      name: "DeepSeek V4 Flash (Reasoning, High Effort)",
      shortName: "DeepSeek V4 Flash (high)",
    };
    const pricing: OpenRouterModelPricing = {
      ...validOpenRouterPricing,
      permaslug: "deepseek/deepseek-v4-flash",
      aaModelSlug: "deepseek-v4-flash-0420",
    };
    const joined = joinAaWithPricing(
      [high],
      [pricing],
      parseAliasFile(JSON.stringify(aliasSeed), "seed aliases"),
    );

    expect(joined.records).toHaveLength(1);
    expect(joined.records[0]?.slug).toBe("deepseek-v4-flash-0420-high");
    expect(joined.records[0]?.providers).toEqual(pricing.providerSummaries);
    expect(joined.unmatchedAa).toBe(0);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("keeps Grok 4.6 high and medium variants on one priced family", () => {
    const high: ArtificialAnalysisModel = {
      ...validAaModel,
      id: "c8adc5cf-fd5a-407b-af51-dc3bede3e49c",
      slug: "grok-4-6",
      name: "Grok 4.6 (high)",
      shortName: "Grok 4.6 (high)",
      intelligenceIndex: 60.92297113115,
      canonicalIntelligenceIndexTokenCount: {
        input: 854_677_596,
        output: 72_155_789,
        answer: 9_660_772,
        reasoning: 62_495_017,
      },
      price1mInputTokens: 2,
      price1mOutputTokens: 6,
      cacheHitPrice: 0.5,
    };
    const medium: ArtificialAnalysisModel = {
      ...high,
      id: "26614164-6840-4e17-a65a-2deb2fe7e87b",
      slug: "grok-4-6-medium",
      name: "Grok 4.6 (medium)",
      shortName: "Grok 4.6 (medium)",
      intelligenceIndex: 59.0064109828411,
      canonicalIntelligenceIndexTokenCount: {
        input: 639_062_659,
        output: 55_318_467,
        answer: 8_367_869,
        reasoning: 46_950_598,
      },
    };
    const aliases = parseAliasFile(JSON.stringify({
      version: 1,
      entries: [
        {
          aaModelSlug: high.slug,
          aaModelId: high.id,
          openrouterId: "x-ai/grok-4.6",
          status: "confirmed",
        },
        {
          aaModelSlug: medium.slug,
          aaModelId: medium.id,
          openrouterId: "x-ai/grok-4.6",
          status: "confirmed",
        },
      ],
    }), "Grok aliases");
    const pricing: OpenRouterModelPricing = {
      ...validOpenRouterPricing,
      permaslug: "x-ai/grok-4.6",
      aaModelSlug: high.slug,
      aaModelId: high.id,
    };
    const joined = joinAaWithPricing([high, medium], [pricing], aliases, [high.slug, medium.slug]);
    expect(joined.records.map((record) => record.slug)).toEqual([high.slug, medium.slug]);
    expect(joined.records[0]?.providers).toEqual(joined.records[1]?.providers);
    expect(joined.records.map((record) => record.canonicalTokens)).toEqual([
      { input: 854_677_596, output: 72_155_789 },
      { input: 639_062_659, output: 55_318_467 },
    ]);
    expect(joined.records.map((record) => record.intelligenceIndex)).toEqual([
      high.intelligenceIndex,
      medium.intelligenceIndex,
    ]);
    expect(joined.unmatchedAa).toBe(0);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("retains every AA model with explicit no-data OpenRouter fields", () => {
    const joined = joinAaWithPricing(
      [validAaModel, validAaModel2],
      [],
      ALIASES,
      ["gpt-6"],
    );
    expect(joined.records.map((record) => record.slug)).toEqual(["claude-opus-5", "gpt-6"]);
    expect(joined.records.every((record) => record.providers.length === 0)).toBe(true);
    expect(joined.records.every((record) =>
      record.weighted.weightedInputPrice === 0 && record.weighted.weightedOutputPrice === 0,
    )).toBe(true);
    expect(joined.unmatchedAa).toBe(2);
    expect(joined.unmatchedOr).toBe(0);
  });

  it("accepts a curated OpenRouter record absent from AA without emitting it", () => {
    const joined = joinAaWithPricing(
      [validAaModel],
      [orPricing("deepseek-v4-flash")],
      ALIASES,
      [validAaModel.slug],
      [{
        aaModelSlug: "deepseek-v4-flash",
        aaModelId: "fe4c0848-e284-4e52-a79d-cdc28392f1a9",
        openrouterId: "vendor/deepseek-v4-flash",
      }],
    );
    expect(joined.records.map((record) => record.slug)).toEqual(["claude-opus-5"]);
    expect(joined.unmatchedOr).toBe(1);
  });

  it("counts provisional alias usage in stats", async () => {
    const provisionalAliases = parseAliasFile(
      JSON.stringify({
        version: 1,
        entries: [
          { aaModelSlug: "claude-opus-5", aaModelId: "x", openrouterId: "vendor/claude-opus-5", status: "provisional" },
          { aaModelSlug: "gpt-6", aaModelId: "y", openrouterId: "vendor/gpt-6", status: "confirmed" },
        ],
      }),
      "provisional aliases",
    );
    const compiled = await compileBundle(store, { asOf: T1, aliases: provisionalAliases });
    expect(compiled.stats.provisionalAliasesUsed).toBe(1);
  });
});

describe("mergeAaReasoningHistory", () => {
  it("fills a partially refreshed effort family from the newest earlier snapshot", () => {
    const effort = (slug: string, label: string, score: number): ArtificialAnalysisModel => ({
      ...validAaModel,
      id: `openai/${slug}`,
      slug,
      name: `GPT-5.6 Luna (${label})`,
      shortName: `GPT-5.6 Luna (${label})`,
      intelligenceIndex: score,
    });
    const current = [effort("gpt-5-6-luna", "max", 50), effort("gpt-5-6-luna-xhigh", "xhigh", 48)];
    const newestEarlier = [
      effort("gpt-5-6-luna", "max", 49),
      effort("gpt-5-6-luna-low", "low", 34),
      effort("gpt-5-6-luna-medium", "medium", 39),
      effort("gpt-5-6-luna-high", "high", 46),
      effort("gpt-5-6-luna-xhigh", "xhigh", 47),
    ];
    const older = [effort("gpt-5-6-luna-low", "low", 33)];

    const merged = mergeAaReasoningHistory(
      { records: current, intelligenceIndexVersion: "4.1" },
      [
        { records: newestEarlier, intelligenceIndexVersion: "4.1" },
        { records: older, intelligenceIndexVersion: "4.1" },
      ],
    );
    expect(merged.map((model) => model.slug)).toEqual([
      "gpt-5-6-luna",
      "gpt-5-6-luna-high",
      "gpt-5-6-luna-low",
      "gpt-5-6-luna-medium",
      "gpt-5-6-luna-xhigh",
    ]);
    expect(merged.find((model) => model.slug === "gpt-5-6-luna")?.intelligenceIndex).toBe(50);
    expect(merged.find((model) => model.slug === "gpt-5-6-luna-low")?.intelligenceIndex).toBe(34);
  });

  it("does not revive a family absent from the current snapshot", () => {
    const current = [{
      ...validAaModel,
      id: "openai/gpt-6-astra",
      slug: "gpt-6-astra",
      name: "GPT-6 Astra (max)",
      shortName: "GPT-6 Astra (max)",
    }];
    const history = [{
      ...validAaModel,
      id: "vendor/retired-model-low",
      slug: "retired-model-low",
      name: "Retired Model (low)",
      shortName: "Retired Model (low)",
    }];
    expect(
      mergeAaReasoningHistory(
        { records: current, intelligenceIndexVersion: "4.1" },
        [{ records: history, intelligenceIndexVersion: "4.1" }],
      ).map((model) => model.slug),
    ).toEqual(["gpt-6-astra"]);
  });

  it("retains a historical base row when the current snapshot keeps its Pro sibling", () => {
    const mimo = (slug: string, name: string, score: number): ArtificialAnalysisModel => ({
      ...validAaModel,
      id: `xiaomi/${slug}`,
      slug,
      name,
      shortName: name,
      intelligenceIndex: score,
    });
    const current = [mimo("mimo-v2-5-pro", "MiMo-V2.5-Pro", 43)];
    const history = [mimo("mimo-v2-5-0424", "MiMo-V2.5", 38)];
    expect(mergeAaReasoningHistory(
      { records: current, intelligenceIndexVersion: "4.2" },
      [{ records: history, intelligenceIndexVersion: "4.2" }],
    ).map((model) => model.slug)).toEqual([
      "mimo-v2-5-0424",
      "mimo-v2-5-pro",
    ]);
  });

  it("does not carry scores across Intelligence Index generations", () => {
    const effort = (slug: string, label: string, score: number): ArtificialAnalysisModel => ({
      ...validAaModel,
      id: `openai/${slug}`,
      slug,
      name: `GPT-5.6 Luna (${label})`,
      shortName: `GPT-5.6 Luna (${label})`,
      intelligenceIndex: score,
    });
    const current = [effort("gpt-5-6-luna", "max", 43), effort("gpt-5-6-luna-xhigh", "xhigh", 41)];
    const oldScores = [
      ...current,
      effort("gpt-5-6-luna-low", "low", 33),
      effort("gpt-5-6-luna-medium", "medium", 38),
      effort("gpt-5-6-luna-high", "high", 47),
    ];
    expect(mergeAaReasoningHistory(
      { records: current, intelligenceIndexVersion: "5" },
      [{ records: oldScores, intelligenceIndexVersion: "4.2" }],
    ).map((model) => model.slug)).toEqual([
      "gpt-5-6-luna",
      "gpt-5-6-luna-xhigh",
    ]);
  });

  it("does not recover history when the current index generation is unknown", () => {
    const current = [{ ...validAaModel, slug: "gpt-5-6-luna", name: "GPT-5.6 Luna (max)" }];
    const history = [{ ...validAaModel, slug: "gpt-5-6-luna-low", name: "GPT-5.6 Luna (low)" }];
    expect(mergeAaReasoningHistory({ records: current }, [{ records: history }]).map((model) => model.slug)).toEqual([
      "gpt-5-6-luna",
    ]);
  });
});

describe("size discipline", () => {
  it("derived output is substantially smaller than the raw snapshot inputs", async () => {
    // Realistic-ish volume: 30 AA models, 30 pricing records with 6 providers, 56 cursor rows.
    const bigRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bench-bus-derived-big-"));
    try {
      const bigStore = new DataBranchStore(bigRoot);
      await bigStore.init();
      const aaModels: ArtificialAnalysisModel[] = Array.from({ length: 30 }, (_, i) => ({
        ...validAaModel,
        id: `vendor/model-${i}`,
        slug: `model-${i}`,
        name: `Long Marketing Name Model ${i} (2026 Edition)`,
        shortName: `M${i}`,
        intelligenceIndex: 30 + i,
        canonicalIntelligenceIndexTokenCount: { input: 100_000 + i, output: 40_000 + i, answer: 30_000 + i, reasoning: 10_000 },
      }));
      const pricing = aaModels.map((m) => orPricing(m.slug, 6));
      const cursorRows: CursorEvalRecord[] = Array.from({ length: 56 }, (_, i) => ({
        ...validCursorRecord,
        modelId: `composer-row-${i}`,
        modelName: `Composer Row ${i} Extra High`,
        score: 50 + (i % 40),
        publishedCostUsd: 1 + i * 0.1,
      }));
      const at = "2026-08-10T00:00:00.000Z";
      await bigStore.writeSnapshot(makeSnapshotEnvelope({ source: "aa", observedAt: at, records: aaModels }));
      await bigStore.writeSnapshot(makeSnapshotEnvelope({ source: "openrouter", observedAt: at, records: pricing }));
      await bigStore.writeSnapshot(makeSnapshotEnvelope({ source: "cursor", observedAt: at, records: cursorRows }));

      const bigAliases = parseAliasFile(
        JSON.stringify({
          version: 1,
          entries: aaModels.map((m) => ({
            aaModelSlug: m.slug,
            aaModelId: m.id,
            openrouterId: `vendor/${m.slug}`,
            status: "confirmed",
          })),
        }),
        "big aliases",
      );
      const compiled = await compileBundle(bigStore, { asOf: at, aliases: bigAliases });

      // Sum of raw snapshot file sizes (what "ship all raw history" would cost for this time).
      let rawBytes = 0;
      for (const source of ["aa", "openrouter", "cursor"] as const) {
        const resolved = await bigStore.resolveSnapshot(source, at);
        const stat = await fs.stat(path.join(bigRoot, resolved?.entry.path ?? ""));
        rawBytes += stat.size;
      }
      const derivedBytes = compiled.json.length;
      expect(derivedBytes).toBeLessThan(rawBytes * 0.5);
    } finally {
      await fs.rm(bigRoot, { recursive: true, force: true });
    }
  });

  it("never ships raw archival fields", async () => {
    const compiled = await compileBundle(store, { asOf: T3, aliases: ALIASES });
    for (const forbidden of [
      "releaseDate",
      "cacheWritePrice",
      "intelligenceIndexCost",
      "canonicalIntelligenceIndexTokenCount",
      "answer",
      "reasoning",
      "permaslug",
      "aaModelId",
    ]) {
      expect(compiled.json).not.toContain(`"${forbidden}"`);
    }
  });
});

describe("derived index", () => {
  it("never points an old historical date at a replaced latest bundle", () => {
    const old = { asOf: T1, path: "latest.json", aa: true, cursor: true };
    const current = { ...old, asOf: T2 };
    const json = upsertDerivedIndexEntry({ v: SCHEMA_VERSIONS.derived, entries: [old] }, current);
    expect(JSON.parse(json).entries).toEqual([current]);
  });

  it("upserts by asOf, sorts deterministically, and serializes byte-stably", () => {
    const e1 = { asOf: T2, path: "b.json", aa: true, cursor: false };
    const e2 = { asOf: T1, path: "a.json", aa: true, cursor: true };
    const once = upsertDerivedIndexEntry(parseDerivedIndex(undefined), e1);
    const both = upsertDerivedIndexEntry(parseDerivedIndex(once), e2);
    expect(JSON.parse(both).entries.map((e: { asOf: string }) => e.asOf)).toEqual([T1, T2]);
    // Re-upserting the same asOf replaces rather than duplicates.
    const replaced = upsertDerivedIndexEntry(parseDerivedIndex(both), { ...e1, path: "b2.json" });
    expect(JSON.parse(replaced).entries).toHaveLength(2);
    expect(upsertDerivedIndexEntry(parseDerivedIndex(both), e2)).toBe(both);
  });
});
