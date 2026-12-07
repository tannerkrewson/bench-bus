import { describe, expect, it } from "vitest";
import { attachCursorRates } from "./normalize";
import { cursorRatesForRelease, parseCursorPricingDocs } from "./pricingDocs";
import type { CursorEvalRecord } from "../../schemas";
import { cursorTokenRateExemption } from "./policy";
import markdown from "./fixtures/models-and-pricing.md?raw";
const docs = parseCursorPricingDocs(markdown);

describe("Cursor pricing docs (2026-12-06)", () => {
  it("reads the fee, the cache-read exemption threshold, and every rate row", () => {
    expect(docs.tokenRatePerMillion).toBe(0.25);
    expect(docs.exemptionCacheReadBelow).toBe(0.1);
    expect(docs.rows.length).toBeGreaterThan(50);
    expect(docs.rows.find((row) => row.name === "GPT-6.1 Terra")).toMatchObject({
      releaseId: "gpt-6-1-terra", standardTier: true, input: 1, cacheWrite: 1.25, cacheRead: 0.05, output: 5,
    });
    expect(docs.rows.find((row) => row.name === "Composer 2.5 (Fast)")).toMatchObject({
      releaseId: "composer-2-5", standardTier: false, cacheWrite: null,
    });
    expect(docs.rows.find((row) => row.name === "Claude 4 Sonnet 1M")).toMatchObject({ releaseId: "4-sonnet", standardTier: false });
  });

  it("prices releases from their standard tier and applies the exemption rule", () => {
    expect(cursorRatesForRelease(docs, "gpt-6-2-sol")).toEqual({ input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10, tokenRateExempt: false });
    expect(cursorRatesForRelease(docs, "gpt-6-luna")).toMatchObject({ tokenRateExempt: true });
    expect(cursorRatesForRelease(docs, "fable-5-2")).toMatchObject({ input: 8, tokenRateExempt: false });
    expect(cursorRatesForRelease(docs, "gemini-4-hydrogen")).toEqual({ input: 1.5, cacheRead: 0.075, output: 7.5, tokenRateExempt: true });
    // GPT-5.6 Sol is no longer listed; older snapshots keep the legacy table.
    expect(cursorRatesForRelease(docs, "gpt-5-6-sol")).toBeNull();
  });

  it("denies the exemption when any tier's cache-read rate reaches the threshold", () => {
    const tiered = parseCursorPricingDocs(markdown.replace(
      "* Claude Haiku 5.5 (Anthropic):",
      "* Claude Haiku 5.5 (Fast) (Anthropic): input $1/M, cache write -, cache read $0.1/M, output $5/M\n* Claude Haiku 5.5 (Anthropic):",
    ));
    expect(cursorRatesForRelease(tiered, "haiku-5-5")).toMatchObject({ input: 0.1, tokenRateExempt: false });
  });

  it("fails closed when the policy or list format changes", () => {
    expect(() => parseCursorPricingDocs(markdown.replace("Token Rate of $0.25", "Token Rate of $0.30"))).toThrow(/0\.30/);
    expect(() => parseCursorPricingDocs(markdown.replace(/strictly below/g, "below"))).toThrow(/exemption/);
    expect(() => parseCursorPricingDocs(markdown.replace(/^\* /gm, "- "))).toThrow(/rate rows/);
  });

  it("attaches rates to listed third-party rows only", () => {
    const row = (modelId: string, isThirdParty = true): CursorEvalRecord => ({
      modelId, modelName: modelId, provider: "x", isThirdParty, score: 50, publishedCostUsd: 1, tokensPerTask: 1000,
    });
    const [terra, none, grok, old] = attachCursorRates(
      [row("gpt-6-1-terra-high"), row("gpt-6-1-terra-none"), row("grok-4-7-high", false), row("gpt-5-6-sol-high")],
      docs,
    );
    expect(terra!.rates?.tokenRateExempt).toBe(true);
    expect(none!.rates).toEqual(terra!.rates);
    expect(grok!.rates).toBeUndefined();
    expect(old!.rates).toBeUndefined();
    // Collected rates decide the exemption, not the legacy named list.
    expect(cursorTokenRateExemption(terra!)).toBe("low-cache-read");
    expect(cursorTokenRateExemption({ modelId: "haiku-5-5-high", rates: { tokenRateExempt: false } })).toBeNull();
    expect(cursorTokenRateExemption("haiku-5-5-high")).toBe("excluded-model");
    expect(cursorTokenRateExemption(grok!)).toBe("cursor-model");
  });
});
