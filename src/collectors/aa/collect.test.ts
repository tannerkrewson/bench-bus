import { missingAaEvaluations } from "../../schemas/aaEvaluations";
import { describe, expect, it } from "vitest";
import {
  AA_SOURCE_PAGE_SLUGS,
  undiscoveredFamilyPages,
  aaModelPageUrl,
  collectAa,
  collectFromHtml,
  collectFromPages,
} from "./collector";
import {
  buildRscEndpoint,
  discoverIntelligenceIndexVersion,
  discoverRscParam,
  extractFlightText,
} from "./flight";
import { buildAaCollection } from "./normalize";
import { parseFlightRows } from "./flight";
import { realGlm53FlashRawModel } from "./fixtures/aa-glm-5-3-flash";
import aaPageHtml from "./fixtures/aa-page.html?raw";
import brokenInvariantHtml from "./fixtures/aa-page-broken-invariant.html?raw";
import noModelsHtml from "./fixtures/aa-page-no-models.html?raw";
import notFlightHtml from "./fixtures/aa-page-not-flight.html?raw";

const OBSERVED_AT = "2026-08-21T00:00:00.000Z";
const START_URL = "https://artificialanalysis.ai/models/claude-opus-5";

describe("extractFlightText", () => {
  it("concatenates split self.__next_f.push fragments in document order", () => {
    const html = aaPageHtml;
    const flight = extractFlightText(html);
    // The models row is split across three push fragments mid-JSON; after
    // concatenation it must parse as a complete row.
    expect(flight).toContain('"canonicalIntelligenceIndexTokenCount"');
    expect(() => extractFlightText("<html><body>none</body></html>")).toThrow(
      /No Next.js Flight payloads/,
    );
  });
});

describe("discoverRscParam", () => {
  it("dynamically discovers the current _rsc value from page URLs (not hard-coded)", () => {
    const html = aaPageHtml;
    expect(discoverRscParam(html)).toBe("1x9kq2f");

    // A different deployed discriminator must be discovered, proving the
    // value comes from the page rather than a constant.
    const rotated = html.replace("_rsc=1x9kq2f", "_rsc=n3w7ok3n");
    expect(discoverRscParam(rotated)).toBe("n3w7ok3n");

    // First loads may ship no prefetch URLs; discovery degrades to null and
    // the collector falls back to the inline-payload path.
    expect(discoverRscParam("<html><head></head><body></body></html>")).toBeNull();
  });

  it("builds the RSC endpoint from the discovered param, or falls back to the start URL", () => {
    expect(buildRscEndpoint(START_URL, "1x9kq2f")).toBe(
      `${START_URL}?_rsc=1x9kq2f`,
    );
    expect(buildRscEndpoint(START_URL, null)).toBe(START_URL);
  });
});

describe("discoverIntelligenceIndexVersion", () => {
  it("prefers the current footer generation and tolerates changelog wording", () => {
    expect(
      discoverIntelligenceIndexVersion(
        "Updated to Intelligence Index v4.1. Artificial Analysis Intelligence Index v4.2 incorporates 10 evaluations",
      ),
    ).toBe("4.2");
    expect(discoverIntelligenceIndexVersion("Updated to Intelligence Index v4.3")).toBe("4.3");
    expect(discoverIntelligenceIndexVersion("no version marker")).toBeNull();
  });
});

describe("parseFlightRows", () => {
  it("parses JSON rows and skips text chunks and module references", () => {
    const rows = parseFlightRows(
      [
        '4:"$Sreact.fragment"',
        '5:I[44924,["60048","static/chunks/60048.js"],"Providers"]',
        'ab:T2a,Some descriptive text chunk',
        'aa:[{"slug":"a"}]',
      ].join("\n"),
    );
    // Kept: only the aa:[...] models row. Module-reference rows (5:I[...])
    // start with an "I" prefix (not JSON) and are correctly skipped, as are
    // the 4: string row and the ab: text chunk.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toEqual([{ slug: "a" }]);
  });
});

describe("collectFromHtml", () => {
  it("extracts, dedupes, and normalizes the complete model set from a fixture page", async () => {
    const html = aaPageHtml;
    const { payload, stats, frontier } = collectFromHtml(html, START_URL, OBSERVED_AT);

    // 3 complete models survive: incomplete (null counts, missing price) and
    // the duplicate claude-opus-5 entry are discarded.
    expect(payload.records.map((r) => r.slug)).toEqual([
      "claude-opus-5",
      "gpt-5-6-luna-low",
      "gpt-5-6-sol-low",
    ]);
    // rawCount: 3 complete + missing-price + duplicate (the null-counts
    // "estimated index" model is not even a raw candidate — the detector
    // requires non-null canonicalIntelligenceIndexTokenCount).
    expect(stats).toEqual({ rawCount: 5, incompleteCount: 1, duplicateCount: 1 });

    // Source metadata records the dynamically discovered RSC endpoint.
    expect(payload.source).toEqual({
      source: "aa",
      startUrl: START_URL,
      rscEndpoint: `${START_URL}?_rsc=1x9kq2f`,
    });
    expect(payload.observedAt).toBe(OBSERVED_AT);
    expect(frontier).toEqual(collectFromHtml(html, START_URL, OBSERVED_AT).frontier);
  });

  it("persists the detected Intelligence Index generation in source metadata", () => {
    const versionedHtml = aaPageHtml.replace(
      "Some descriptive text chunk",
      "Artificial Analysis Intelligence Index v4.2 incorporates 10 evaluations",
    );
    const { payload } = collectFromHtml(versionedHtml, START_URL, OBSERVED_AT);
    expect(payload.source.intelligenceIndexVersion).toBe("4.2");
  });

  it("preserves upstream numeric values exactly (no rounding or recomputation)", async () => {
    const html = aaPageHtml;
    const { payload } = collectFromHtml(html, START_URL, OBSERVED_AT);
    const claude = payload.records.find((r) => r.slug === "claude-opus-5")!;
    expect(claude.intelligenceIndex).toBe(63.0532452071291);
    expect(claude.price1mInputTokens).toBe(5);
    expect(claude.price1mOutputTokens).toBe(25);
    expect(claude.cacheHitPrice).toBe(0.5);
    expect(claude.cacheWritePrice).toBe(6.25);
    expect(claude.intelligenceIndexCost.total).toBe(3836.05454152768);
    const tokens = claude.canonicalIntelligenceIndexTokenCount;
    expect(tokens.input).toBe(1_775_990_851);
    expect(tokens.output).toBe(101_179_533);
    expect(tokens.answer).toBe(16_969_565);
    expect(tokens.reasoning).toBe(84_209_968);

    // Second model: fractional prices and token counts also round-trip exactly.
    const luna = payload.records.find((r) => r.slug === "gpt-5-6-luna-low")!;
    expect(luna.price1mInputTokens).toBe(0.2);
    expect(luna.intelligenceIndexCost.total).toBe(13.73935755422428);
    expect(luna.canonicalIntelligenceIndexTokenCount.input).toBe(108_471_271);
    expect(luna.canonicalIntelligenceIndexTokenCount.output).toBe(
      luna.canonicalIntelligenceIndexTokenCount.answer +
        luna.canonicalIntelligenceIndexTokenCount.reasoning,
    );
  });

  it("produces byte-identical JSON for identical inputs (deterministic output)", async () => {
    const html = aaPageHtml;
    const first = collectFromHtml(html, START_URL, OBSERVED_AT).payload;
    const second = collectFromHtml(html, START_URL, OBSERVED_AT).payload;
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

describe("fail-closed behavior", () => {
  it("rejects a page whose model violates output === answer + reasoning", async () => {
    const html = brokenInvariantHtml;
    expect(() => collectFromHtml(html, START_URL, OBSERVED_AT)).toThrow(
      /failed validation[\s\S]*canonicalIntelligenceIndexTokenCount[\s\S]*output/,
    );
  });

  it("fails closed when the payload shape changes and no models are found", async () => {
    const html = noModelsHtml;
    expect(() => collectFromHtml(html, START_URL, OBSERVED_AT)).toThrow(
      /No complete Artificial Analysis models/,
    );
  });

  it("fails closed when the page has no Flight payload at all", async () => {
    const html = notFlightHtml;
    expect(() => collectFromHtml(html, START_URL, OBSERVED_AT)).toThrow(
      /No Next.js Flight payloads/,
    );
  });
});

describe("buildAaCollection", () => {
  it("retains the real GLM 5.3 Flash record with its source-null cache-write price", () => {
    const result = buildAaCollection([realGlm53FlashRawModel]);
    const model = result.records[0]!;
    expect(model.id).toBe("19496b81-9f41-4214-a77a-1df803b3c5ae");
    expect(model.slug).toBe("glm-5-3-flash");
    expect(model.intelligenceIndex).toBe(57.4592004791323);
    expect(model.price1mInputTokens).toBe(0.15);
    expect(model.price1mOutputTokens).toBe(0.5);
    expect(model.cacheHitPrice).toBe(0.026);
    expect(model.cacheWritePrice).toBeNull();
    expect(model.intelligenceIndexCost.total).toBe(138.0208940822332);
    expect(model.canonicalIntelligenceIndexTokenCount).toEqual({
      input: 2083518446,
      output: 148780822,
      answer: 14330281,
      reasoning: 134450541,
    });
  });

  it("stores an omitted cache-write price as null, since AA now omits the key", () => {
    const missingCacheWrite = { ...realGlm53FlashRawModel };
    delete missingCacheWrite.cacheWritePrice;
    const result = buildAaCollection([missingCacheWrite]);
    expect(result.records[0]!.cacheWritePrice).toBeNull();
  });

  it("stores published evaluation scores and leaves unrun evaluations out", () => {
    const result = buildAaCollection([{
      ...realGlm53FlashRawModel,
      frontierCode20: 0.443797727272727,
      omniscience: -12.5,
      terminalBench40: null,
      critptAgenticHard: 0.6,
    }]);
    expect(result.records[0]!.evaluations).toEqual({
      frontierCode20: 0.443797727272727,
      omniscience: -12.5,
    });
    expect(buildAaCollection([realGlm53FlashRawModel]).records[0]).not.toHaveProperty("evaluations");
  });

  it("reads evaluation fields after AA changes their letter case", () => {
    const { records } = buildAaCollection([{
      ...realGlm53FlashRawModel, frontiercode20: 0.5, automationbenchPartialScore: 0.9, terminalBench40: null, terminalBench41: 0.7,
    }]);
    expect(records[0]!.evaluations).toEqual({
      frontierCode20: 0.5, terminalBench41: 0.7, automationBenchPartialScore: 0.9,
    });
    const missing = missingAaEvaluations(records).map((evaluation) => evaluation.id);
    expect(missing).toContain("hleDiamond");
    expect(missing).not.toContain("frontierCode20");
    expect(missing).not.toContain("terminalBench40");
  });

  it("fails closed when an evaluation score is not a number", () => {
    expect(() =>
      buildAaCollection([{ ...realGlm53FlashRawModel, frontierCode20: "44%" }]),
    ).toThrow(/failed validation/);
  });

  it("fails closed for missing or null fields other than cacheWritePrice", () => {

    for (const field of ["id", "cacheHitPrice", "intelligenceIndex"] as const) {
      expect(() =>
        buildAaCollection([{ ...realGlm53FlashRawModel, [field]: null }]),
      ).toThrow(/No complete Artificial Analysis models/);
    }

    expect(() =>
      buildAaCollection([{
        ...realGlm53FlashRawModel,
        intelligenceIndexCost: { total: null },
      }]),
    ).toThrow(/No complete Artificial Analysis models/);
  });

  it("keeps the first occurrence when deduplicating by identity key", () => {
    const complete = (id: string) => ({
      id,
      slug: "same-slug",
      name: "Model",
      shortName: "M",
      releaseDate: "2026-01-01",
      price1mInputTokens: 1,
      price1mOutputTokens: 2,
      cacheHitPrice: 0.1,
      cacheWritePrice: 1.1,
      intelligenceIndex: 50,
      intelligenceIndexCost: { total: 3 },
      canonicalIntelligenceIndexTokenCount: { input: 10, output: 6, answer: 2, reasoning: 4 },
    });
    const result = buildAaCollection([complete("id-a"), complete("id-b")]);
    expect(result.records).toHaveLength(1);
    expect(result.duplicateCount).toBe(1);
  });
});

describe("collectAa (end-to-end with injected fetch)", () => {
  it("produces a schema-valid snapshot payload from a fixture response", async () => {
    const html = aaPageHtml;
    const fetchImpl = (async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
    const { payload } = await collectAa({ startUrl: START_URL, observedAt: OBSERVED_AT, fetchImpl });
    expect(payload.records).toHaveLength(3);
    expect(payload.source.rscEndpoint).toContain("_rsc=1x9kq2f");
  });

  it("fails closed (throws) when the upstream fetch returns an HTTP error", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 503 })) as typeof fetch;
    await expect(
      collectAa({ startUrl: START_URL, fetchImpl }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it("reads and merges every default model page when no slugs are given", async () => {
    const requested: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(aaPageHtml, { status: 200 });
    }) as typeof fetch;
    const result = await collectAa({ observedAt: OBSERVED_AT, fetchImpl });
    const extra = undiscoveredFamilyPages(result.payload.records, AA_SOURCE_PAGE_SLUGS);
    expect(requested).toEqual([...AA_SOURCE_PAGE_SLUGS, ...extra].map(aaModelPageUrl));
    expect(result.startUrls).toEqual(requested);
    expect(result.payload.records).toHaveLength(3);
  });

  it("keeps the default pages when an extra family page fails", async () => {
    const known = new Set<string>(AA_SOURCE_PAGE_SLUGS.map(aaModelPageUrl));
    const fetchImpl = (async (url: string | URL | Request) =>
      new Response(aaPageHtml, { status: known.has(String(url)) ? 200 : 404 })) as typeof fetch;
    const result = await collectAa({ observedAt: OBSERVED_AT, fetchImpl });
    expect(result.startUrls).toEqual([...known]);
    expect(result.payload.records).toHaveLength(3);
  });

  it("finds one page per family that has none yet", () => {
    const model = (slug: string, name: string) => ({ slug, name });
    expect(undiscoveredFamilyPages([
      model("claude-opus-5-6-low", "Claude Opus 5.6 (Low)"),
      model("claude-opus-5-6", "Claude Opus 5.6 (Max)"),
      model("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
      model("claude-opus-5-5", "Claude Opus 5.5 (Max)"),
      model("acme-1-non-reasoning", "Acme 1 (Non-reasoning)"),
    ], ["claude-opus-5-5"])).toEqual(["claude-opus-5-6"]);
  });
});

describe("collectFromPages (merging AA model pages)", () => {
  const OTHER_URL = "https://artificialanalysis.ai/models/gpt-6-2-sol";
  const versionMarker = (version: string) =>
    `<script>self.__next_f.push([1,"Artificial Analysis Intelligence Index v${version} incorporates 10 evaluations"])</script>`;

  it("keeps each model identity once when several pages list it", () => {
    const result = collectFromPages(
      [
        { startUrl: START_URL, html: aaPageHtml },
        { startUrl: OTHER_URL, html: aaPageHtml },
      ],
      OBSERVED_AT,
    );
    expect(result.payload.records).toHaveLength(3);
    // Each copy of the fixture has one internal duplicate, plus the three
    // models that the second copy lists again.
    expect(result.stats.duplicateCount).toBe(5);
    expect(result.payload.source.startUrl).toBe(START_URL);
    expect(result.startUrls).toEqual([START_URL, OTHER_URL]);
  });

  it("refuses to merge pages that report different Intelligence Index versions", () => {
    expect(() =>
      collectFromPages(
        [
          { startUrl: START_URL, html: `${aaPageHtml}${versionMarker("5.0.1")}` },
          { startUrl: OTHER_URL, html: `${aaPageHtml}${versionMarker("4.2")}` },
        ],
        OBSERVED_AT,
      ),
    ).toThrow(/different Intelligence Index versions/);
  });

  it("requires at least one page", () => {
    expect(() => collectFromPages([], OBSERVED_AT)).toThrow(/No Artificial Analysis pages/);
  });
});
