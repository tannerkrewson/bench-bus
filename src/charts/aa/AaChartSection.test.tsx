import { describe, expect, it } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import type { JSX } from "solid-js";
import AaChartSection from "./AaChartSection";
import { AA_FIXTURE_RECORDS, AA_RECORD_PLOTTABLE_CHEAPEST, AA_RECORD_UNPLOTTABLE } from "./fixtures";
import { chartStateFromParams, chartStateToParams } from "../urlState";
import { aaAdapter } from "./adapter";
import {
  AA_DEFAULT_AUTO_RELEASE_FAMILY_POLICIES,
  AA_DEFAULT_COST_MODE,
  AA_DEFAULT_MODEL_SLUGS,
} from "./constants";

const AA_SUBTITLE = "Compare Artificial Analysis scores and measured workload costs using AA listed prices or the cheapest regular OpenRouter provider. Data is refreshed daily; see the update time.";

function mount(ui: () => JSX.Element) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dispose = render(ui, container);
  return { container, dispose: () => { dispose(); container.remove(); } };
}

describe("AaChartSection", () => {
  it("renders the AA chart with pricing controls and disabled unplottable models", () => {
    const { container, dispose } = mount(() => (
      <AaChartSection records={() => AA_FIXTURE_RECORDS} />
    ));

    expect(container.querySelector("section[data-benchmark='aa']")).not.toBeNull();
    const title = container.querySelector("h2#chart-title-aa") as HTMLHeadingElement;
    const titleLink = title?.querySelector("a[data-testid='chart-title-link']") as HTMLAnchorElement;
    expect(title?.textContent).toBe("Best value models on OpenRouter");
    expect(titleLink?.getAttribute("href")).toBe("#chart-title-aa");
    expect(titleLink?.textContent).toBe("Best value models on OpenRouter");
    const subtitle = container.querySelector("[data-testid='chart-subtitle']") as HTMLElement;
    expect(subtitle.textContent).toBe(AA_SUBTITLE);
    expect(subtitle.classList.contains("whitespace-pre-line")).toBe(true);
    const links = [...subtitle.querySelectorAll<HTMLAnchorElement>("a")];
    expect(links).toHaveLength(0);
    links.forEach((link) => {
      expect(link.target).toBe("_blank");
      expect(link.rel).toBe("noopener noreferrer");
    });
    expect(container.textContent).not.toContain("Intelligence Index score versus estimated benchmark workload cost per task.");
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(
      container.querySelector("input#chart-aa-control-pricingMode, #chart-aa-control-pricingMode"),
    ).not.toBeNull();
    // The benchmark picker sits beside the title, outside the Settings popover.
    const scoreSource = container.querySelector("[data-testid='aa-benchmark-select']") as HTMLSelectElement;
    expect(scoreSource.id).toBe("chart-aa-control-scoreSource");
    expect(scoreSource.closest("[data-testid='chart-settings']")).toBeNull();
    expect(container.querySelectorAll("#chart-aa-control-scoreSource")).toHaveLength(1);
    expect([...scoreSource.options].map((option) => option.textContent)).toEqual([
      "Intelligence Index",
      // Only benchmarks the records have scores for are offered.
      "FrontierCode-AA 2.0",
      "AA-Omniscience",
    ]);
    expect(scoreSource.value).toBe("intelligenceIndex");
    // 3 plotted + 1 unplottable (no providers) in the default mode.
    const checkboxes = container.querySelectorAll("[data-testid='model-list'] input[type='checkbox']");
    expect(checkboxes).toHaveLength(3);
    expect(container.textContent).toContain("Mystery Model");
    expect(container.textContent).toContain("no pricing");
    expect(container.textContent).toContain("Unavailable with the current pricing settings.");
    expect(container.querySelector("[data-testid='model-list'] .cursor-not-allowed")).not.toBeNull();
    expect(container.querySelector("[data-testid='methodology-button-aa']")).not.toBeNull();
    expect(container.querySelector("[data-testid='chart-methodology-modal']")).not.toBeNull();
    expect(container.querySelector("[data-testid='aa-unplottable-count']")).toBeNull();

    // The cache-hit control is relevant only to AA listed pricing.
    expect(container.querySelector("#chart-aa-control-cacheHitRate")).toBeNull();
    const pricingMode = container.querySelector("#chart-aa-control-pricingMode") as HTMLSelectElement;
    pricingMode.value = "listed";
    pricingMode.dispatchEvent(new Event("change", { bubbles: true }));
    expect(container.querySelector("#chart-aa-control-cacheHitRate")).not.toBeNull();
    expect(
      (container.querySelector("#chart-aa-control-cacheHitRate") as HTMLInputElement).value,
    ).toBe("0.9");
    dispose();
  });

  it("plots the selected AA evaluation and marks unscored models", () => {
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { container, dispose } = mount(() => (
      <AaChartSection records={() => AA_FIXTURE_RECORDS} onStateChange={(state) => states.push(state)} />
    ));
    const scoreSource = container.querySelector("[data-testid='aa-benchmark-select']") as HTMLSelectElement;
    scoreSource.value = "frontierCode20";
    scoreSource.dispatchEvent(new Event("change", { bubbles: true }));

    // Pricing is independent of the benchmark.
    expect((container.querySelector("#chart-aa-control-pricingMode") as HTMLSelectElement).value).toBe("cheapest");
    expect(states[states.length - 1]?.controls.scoreSource).toBe("frontierCode20");
    // Only the fixture record with a FrontierCode score stays selectable.
    expect(container.querySelectorAll("[data-testid='model-list'] input[type='checkbox']")).toHaveLength(1);
    expect(container.textContent).toContain("no score");
    expect(container.textContent).toContain("No FrontierCode-AA 2.0 score from Artificial Analysis");
    expect(container.querySelector("[aria-label^='Scatter chart of']")?.getAttribute("aria-label")).toContain(
      "FrontierCode-AA 2.0 score (%)",
    );
    dispose();
  });

  it("offers a replaced benchmark only when selected or when its replacement has no scores", () => {
    const labels = (evaluations: Record<string, number>, scoreSource?: string) => {
      const { container, dispose } = mount(() => (
        <AaChartSection
          records={() => [{ ...AA_RECORD_PLOTTABLE_CHEAPEST, evaluations }]}
          {...(scoreSource ? { initialState: { controls: { scoreSource } } } : {})}
        />
      ));
      const select = container.querySelector<HTMLSelectElement>("[data-testid='aa-benchmark-select']")!;
      const result = { options: [...select.options].map((option) => option.textContent), value: select.value };
      dispose();
      return result;
    };
    expect(labels({ terminalBench40: 0.5 }).options).toEqual(["Intelligence Index", "Terminal-Bench 4.0"]);
    expect(labels({ terminalBench40: 0.5, terminalBench41: 0.6 }).options).toEqual(["Intelligence Index", "Terminal-Bench 4.1"]);
    expect(labels({ terminalBench40: 0.5, terminalBench41: 0.6 }, "terminalBench40")).toEqual({
      options: ["Intelligence Index", "Terminal-Bench 4.0", "Terminal-Bench 4.1"], value: "terminalBench40",
    });
  });

  it("explains an empty evaluation view from snapshots without evaluation scores", () => {
    const unscored = AA_FIXTURE_RECORDS.map((record) => ({ ...record, evaluations: {} }));
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => unscored}
        initialState={{ controls: { scoreSource: "hleDiamond" } }}
      />
    ));
    expect(container.querySelector("[data-testid='aa-no-points']")?.textContent).toContain(
      "No models in this view have a HLE-Diamond score.",
    );
    dispose();
  });

  it("renders freshness as the shared accessible badge", () => {
    const timestamp = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => AA_FIXTURE_RECORDS}
        lastUpdated={() => timestamp}
      />
    ));

    const badge = container.querySelector("[data-testid='relative-last-updated']") as HTMLElement;
    expect(badge.textContent).toContain("Last updated");
    expect(badge.getAttribute("aria-label")).toContain("Last updated");
    expect(container.textContent).not.toContain(" · Last updated");
    dispose();
  });

  it("labels the AA chart with its active x-axis scale", async () => {
    const { container, dispose } = mount(() => <AaChartSection records={() => AA_FIXTURE_RECORDS} />);

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const chart = container.querySelector("[data-testid='benchmark-scatter']")!;
    expect(chart.getAttribute("aria-label")).toContain("(log scale)");

    const linearBtn = [...container.querySelectorAll("button")].find((button) => button.textContent === "Linear")!;
    linearBtn.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(chart.getAttribute("aria-label")).toContain("(linear scale)");
    dispose();
  });

  it("emphasizes the model family when its AA-baseline endpoint is hovered", async () => {
    const discounted = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "gpt-5.6-sol-high",
      name: "GPT-5.6 Sol high",
      shortName: "GPT-5.6 Sol high",
      canonicalTokens: { input: 1_000_000, output: 1_000_000 },
      providers: [{
        providerName: "Provider A",
        providerSlug: "provider-a",
        effectiveInputPrice: 40,
        effectiveOutputPrice: 52.465,
        listedInputPrice: 80,
        listedOutputPrice: 104.93,
        discountPercentage: 50,
      }],
      listed: { price1mInputTokens: 80, price1mOutputTokens: 104.93, cacheHitPrice: 80 },
    };
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => [discounted]}
        initialState={{ selectedIds: [discounted.slug], selectionSpecified: true }}
      />
    ));

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const endpoint = container.querySelector<HTMLElement>("[data-testid='discount-endpoint-hit']");
    expect(endpoint).not.toBeNull();
    endpoint?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    expect(container.querySelector("[data-testid='chart-tooltip']")).toBeNull();
    expect(container.querySelector("[data-testid='hovered-dot']")).toBeNull();
    expect(container.querySelector("[data-hovered-label-id='gpt-5.6-sol-high']")).not.toBeNull();
    expect(container.querySelectorAll("[data-testid='discount-line-connector']")).toHaveLength(1);
    dispose();
  });

  it("uses the provider-qualified model name in the detail modal", async () => {
    const discounted = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "claude-opus-5",
      name: "Claude Opus 5",
      shortName: "Opus 5",
      canonicalTokens: { input: 1_000_000, output: 1_000_000 },
      providers: [{
        providerName: "Provider A",
        providerSlug: "provider-a",
        effectiveInputPrice: 40,
        effectiveOutputPrice: 52.465,
        listedInputPrice: 80,
        listedOutputPrice: 104.93,
        discountPercentage: 50,
      }],
      listed: { price1mInputTokens: 80, price1mOutputTokens: 104.93, cacheHitPrice: 80 },
    };
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => [discounted]}
        initialState={{ selectedIds: [discounted.slug], selectionSpecified: true }}
      />
    ));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const endpoint = container.querySelector<HTMLElement>("[data-testid='discount-endpoint-hit']");
    endpoint?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const dialog = container.querySelector<HTMLDialogElement>("[data-testid='chart-detail-modal']")!;
    expect(dialog.querySelector("h3")?.textContent).toBe("Anthropic Claude Opus 5");
    dispose();
  });

  it("flags hour-varying off-peak discounts for DeepSeek-like models in the detail modal", async () => {
    const deepSeek = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "deepseek-r1-0528",
      name: "DeepSeek R1 0528",
      shortName: "DeepSeek R1",
      canonicalTokens: { input: 1_000_000, output: 1_000_000 },
      providers: [{
        providerName: "DeepSeek (fp8)",
        providerSlug: "deepseek-fp8",
        effectiveInputPrice: 40,
        effectiveOutputPrice: 52.465,
        listedInputPrice: 80,
        listedOutputPrice: 104.93,
        discountPercentage: 50,
      }],
      listed: { price1mInputTokens: 80, price1mOutputTokens: 104.93, cacheHitPrice: 80 },
    };
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => [deepSeek]}
        initialState={{ selectedIds: [deepSeek.slug], selectionSpecified: true }}
      />
    ));

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const endpoint = container.querySelector<HTMLElement>("[data-testid='discount-endpoint-hit']");
    expect(endpoint).not.toBeNull();
    endpoint?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const dialog = container.querySelector<HTMLDialogElement>("[data-testid='chart-detail-modal']")!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("[data-testid='chart-detail-discount-note']")?.textContent).toBe(
      "Effective provider prices change by the hour. Off-peak rates often end during working hours in China and on weekends.",
    );
    dispose();
  });

  it("does not flag unaffected models with the time-varying-discount note", async () => {
    const discounted = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "gpt-5.6-sol-high",
      name: "GPT-5.6 Sol high",
      shortName: "GPT-5.6 Sol high",
      canonicalTokens: { input: 1_000_000, output: 1_000_000 },
      providers: [{
        providerName: "Provider A",
        providerSlug: "provider-a",
        effectiveInputPrice: 40,
        effectiveOutputPrice: 52.465,
        listedInputPrice: 80,
        listedOutputPrice: 104.93,
        discountPercentage: 50,
      }],
      listed: { price1mInputTokens: 80, price1mOutputTokens: 104.93, cacheHitPrice: 80 },
    };
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => [discounted]}
        initialState={{ selectedIds: [discounted.slug], selectionSpecified: true }}
      />
    ));

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const endpoint = container.querySelector<HTMLElement>("[data-testid='discount-endpoint-hit']");
    expect(endpoint).not.toBeNull();
    endpoint?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const dialog = container.querySelector<HTMLDialogElement>("[data-testid='chart-detail-modal']")!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("Savings vs AA listed");
    expect(dialog.querySelector("[data-testid='chart-detail-discount-note']")).toBeNull();
    dispose();
  });

  it("opens the AA methodology from the chart header", () => {
    const { container, dispose } = mount(() => <AaChartSection records={() => AA_FIXTURE_RECORDS} />);
    const trigger = container.querySelector<HTMLButtonElement>("[data-testid='methodology-button-aa']")!;
    const dialog = container.querySelector<HTMLDialogElement>("[data-testid='chart-methodology-modal']")!;
    trigger.click();
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("Price source");
    expect(dialog.textContent).not.toContain("cursor.com/evals");
    dispose();
  });

  it("renders canonical labels for verbose DeepSeek and excludes non-reasoning Luna sources", () => {
    const deepSeek = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "deepseek-v4-flash-0731",
      name: "DeepSeek V4 Flash 0731 (Reasoning, Max Effort)",
      shortName: "DeepSeek V4 Flash 0731 (Reasoning, Max Effort)",
    };
    const luna = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "gpt-5-6-luna-non-reasoning",
      name: "GPT-5.6 Luna (Non-reasoning)",
      shortName: "GPT-5.6 Luna (Non-reasoning)",
    };
    const { container, dispose } = mount(() => (
      <AaChartSection records={() => [deepSeek, luna]} />
    ));

    expect(container.textContent).toContain("DeepSeek v4 Flash 0731 max");
    expect(container.textContent).not.toContain("GPT-5.6 Luna");
    expect(container.textContent).not.toContain("Reasoning, Max Effort");
    expect(container.textContent).not.toContain("Non-reasoning");
    expect([...container.querySelectorAll<HTMLInputElement>("[data-testid='model-list'] input")]
      .map((input) => input.getAttribute("aria-label")))
      .toEqual(["Filter models by name", "Show DeepSeek v4 Flash 0731 max"]);
    dispose();
  });

  it("plots listed pricing after switching from the default OpenRouter mode", async () => {
    const listedOnly = {
      ...AA_RECORD_UNPLOTTABLE,
      slug: "listed-only",
      name: "Listed Only",
      listed: { price1mInputTokens: 2, price1mOutputTokens: 8, cacheHitPrice: 0.2 },
    };
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => [listedOnly]}
        initialState={{ selectedIds: [listedOnly.slug], selectionSpecified: true }}
      />
    ));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(container.querySelector("[data-testid='aa-unplottable-count']")).toBeNull();
    const pricingMode = container.querySelector("#chart-aa-control-pricingMode") as HTMLSelectElement;
    pricingMode.value = "listed";
    pricingMode.dispatchEvent(new Event("change", { bubbles: true }));
    expect(container.querySelector("[data-testid='aa-unplottable-count']")).toBeNull();
    expect(container.querySelector("canvas")).not.toBeNull();
    dispose();
  });

  it("selects the requested curated defaults and keeps missing upstream models harmless", () => {
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] =
      [];
    const { container, dispose } = mount(() => (
      <AaChartSection records={() => AA_FIXTURE_RECORDS} onStateChange={(state) => states.push(state)} />
    ));

    expect(states[states.length - 1]?.selectedIds).toEqual(expect.arrayContaining([
      ...AA_DEFAULT_MODEL_SLUGS,
    ]));
    expect(AA_DEFAULT_MODEL_SLUGS).toEqual(expect.arrayContaining([
      "gpt-6-luna", "gpt-6-1-terra", "gpt-6-2-sol", "gpt-6-2-astra",
      "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5",
      "grok-4-7", "deepseek-v4-1-flash-1017",
      "mimo-v2-6-flash", "kimi-k3-1-pro",
    ]));
    for (const retiredDefault of [
      "gpt-5-6-luna", "gpt-5-6-sol", "gpt-6-1-sol", "gpt-6-astra", "claude-opus-5", "muse-spark-1-3-xhigh",
      "deepseek-v4-flash", "deepseek-v4-1-flash", "glm-5-3-flash", "minimax-m3",
      "minimax-m3-1-flash", "mimo-v2-6-pro",
    ]) {
      expect(AA_DEFAULT_MODEL_SLUGS).not.toContain(retiredDefault);
    }
    expect(AA_DEFAULT_MODEL_SLUGS.some((slug) => slug.includes("non-reasoning"))).toBe(false);
    expect(container.querySelector("[data-testid='aa-no-points']")).toBeNull();
    expect(AA_DEFAULT_COST_MODE).toBe("intelligence-vs-cost-per-task");
    dispose();
  });

  it("keeps Gemini's own score and cost frontier even when another vendor wins overall", () => {
    const model = (slug: string, name: string, price: number, index: number, frontierCode20: number) => ({
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug,
      name,
      intelligenceIndex: index,
      evaluations: { frontierCode20 },
      providers: [],
      listed: { price1mInputTokens: price, price1mOutputTokens: price, cacheHitPrice: price },
    });
    const records = [
      model("gemini-4-hydrogen", "Gemini 4 Hydrogen (Xhigh)", 1, 54, 0.39),
      model("gemini-4-argon", "Gemini 4 Argon (High)", 2, 50, 0.25),
      model("gemini-4-neon-high", "Gemini 4 Neon (High)", 3, 59, 0.43),
      model("gpt-6-2-sol", "GPT-6.2 Sol", 0.5, 62, 0.46),
      model("gemini-4-carbon", "Gemini 4 Carbon (High)", 4, 58, 0.45),
      model("gemini-4-neon", "Gemini 4 Neon (Xhigh)", 5, 61, 0.44),
    ];
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { container, dispose } = mount(() => (
      <AaChartSection records={() => records} onStateChange={(state) => states.push(state)} />
    ));
    const selectedGeminis = () => states.at(-1)?.selectedIds.filter((id) => id.startsWith("gemini-")).sort();
    expect(selectedGeminis()).toEqual(["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-neon-high"]);
    expect(container.querySelector("[data-testid='model-list']")?.textContent).toContain("Gemini 4 Carbon");

    const scoreSource = container.querySelector<HTMLSelectElement>("[data-testid='aa-benchmark-select']")!;
    scoreSource.value = "frontierCode20";
    scoreSource.dispatchEvent(new Event("change", { bubbles: true }));
    // Neon Xhigh is outscored by cheaper Carbon on FrontierCode, but Neon High
    // earns the model a place, so both Neon efforts stay visible.
    expect(selectedGeminis()).toEqual(["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-neon-high"]);
    dispose();
  });

  it("expands a partial URL selection and lets the picker toggle only the entire model", () => {
    const records = [
      { ...AA_RECORD_PLOTTABLE_CHEAPEST, slug: "gemini-4-neon", name: "Gemini 4 Neon (Xhigh)" },
      { ...AA_RECORD_PLOTTABLE_CHEAPEST, slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    ];
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => records}
        initialState={{ selectedIds: ["gemini-4-neon-low"] }}
        onStateChange={(state) => states.push(state)}
      />
    ));
    expect(container.querySelector("[data-testid='model-effort-mode']")).toBeNull();
    const checkbox = container.querySelector<HTMLInputElement>("input[aria-label='Show Gemini 4 Neon']")!;
    const ids = () => [...(states.at(-1)?.selectedIds ?? [])].sort();
    expect(checkbox.checked).toBe(true);
    expect(ids()).toEqual(["gemini-4-neon", "gemini-4-neon-low"]);
    checkbox.click();
    expect(ids()).toEqual([]);
    checkbox.click();
    expect(ids()).toEqual(["gemini-4-neon", "gemini-4-neon-low"]);
    dispose();
  });

  it("hides configured current releases while following future family releases", () => {
    const releaseScores: Record<string, number> = {
      "minimax-m3": 50,
      "minimax-m4": 61,
      "mimo-v2-5-0424": 50,
      "mimo-v2-5-pro": 55,
      "mimo-v2-6-pro": 60,
    };
    const release = (slug: string, name: string) => ({
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      id: `vendor/${slug}`,
      slug,
      name,
      shortName: name,
      intelligenceIndex: releaseScores[slug] ?? 50,
    });
    const records = [
      release("minimax-m3", "MiniMax-M3"),
      release("minimax-m4", "MiniMax-M4"),
      release("mimo-v2-5-0424", "MiMo-V2.5"),
      release("mimo-v2-5-pro", "MiMo-V2.5-Pro"),
      release("mimo-v2-6-pro", "MiMo-V2.6-Pro"),
    ];
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => records} onStateChange={(state) => states.push(state)} />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).not.toContain("minimax-m3");
    expect(selected).toContain("minimax-m4");
    expect(selected).not.toContain("mimo-v2-5-0424");
    expect(selected).not.toContain("mimo-v2-5-pro");
    // MiMo's newest release is its lab's best model, so it is shown.
    expect(selected).toContain("mimo-v2-6-pro");
    expect(AA_DEFAULT_AUTO_RELEASE_FAMILY_POLICIES).toEqual(expect.arrayContaining([
      { seedSlug: "gpt-6-luna", hiddenSlugs: [] },
      { seedSlug: "gpt-6-2-sol", hiddenSlugs: [] },
      { seedSlug: "claude-opus-5-5", hiddenSlugs: [] },
      { seedSlug: "grok-4-7", hiddenSlugs: [] },
      { seedSlug: "minimax-m3", hiddenSlugs: ["minimax-m3"] },
    ]));
    dispose();
  });

  it("keeps a cheaper older DeepSeek frontier model despite newer releases", () => {
    const records = [
      {
        ...AA_RECORD_PLOTTABLE_CHEAPEST,
        slug: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash 0731 (Reasoning, Max Effort)",
        shortName: "DeepSeek V4 Flash 0731 (max)",
        intelligenceIndex: 70,
        providers: [{
          providerName: "Low-cost provider",
          providerSlug: "low-cost",
          effectiveInputPrice: 0.5,
          effectiveOutputPrice: 0.5,
        }],
      },
      {
        ...AA_RECORD_PLOTTABLE_CHEAPEST,
        slug: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro 0813 (Reasoning, Max Effort)",
        shortName: "DeepSeek V4 Pro 0813 (max)",
        intelligenceIndex: 80,
        providers: [{
          providerName: "Higher-cost provider",
          providerSlug: "higher-cost",
          effectiveInputPrice: 3,
          effectiveOutputPrice: 15,
        }],
      },
      {
        ...AA_RECORD_PLOTTABLE_CHEAPEST,
        slug: "deepseek-v4-1-flash",
        name: "DeepSeek V4.1 Flash (Reasoning, Max Effort)",
        shortName: "DeepSeek V4.1 Flash (max)",
        intelligenceIndex: 90,
      },
    ];
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => records} onStateChange={(state) => states.push(state)} />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toContain("deepseek-v4-flash");
    expect(selected).toContain("deepseek-v4-1-flash");
    expect(selected).not.toContain("deepseek-v4-pro");
    dispose();
  });

  it("keeps newly discovered models off the defaults unless they lead their lab or qualify for a frontier", () => {
    const astra = {
      ...AA_RECORD_UNPLOTTABLE,
      slug: "gpt-6-astra",
      name: "GPT-6 Astra (max)",
      shortName: "GPT-6 Astra (max)",
      intelligenceIndex: 61,
      providers: [{ providerName: "OpenAI", providerSlug: "openai", effectiveInputPrice: 1, effectiveOutputPrice: 5 }],
      listed: { price1mInputTokens: 10, price1mOutputTokens: 50, cacheHitPrice: 1 },
    };
    const astraLow = {
      ...AA_RECORD_UNPLOTTABLE,
      slug: "gpt-6-astra-low",
      name: "GPT-6 Astra (low)",
      shortName: "GPT-6 Astra (low)",
      intelligenceIndex: 56.7,
      listed: { price1mInputTokens: 10, price1mOutputTokens: 50, cacheHitPrice: 1 },
    };
    const astraHigh = {
      ...astraLow,
      slug: "gpt-6-astra-high",
      name: "GPT-6 Astra (high)",
      shortName: "GPT-6 Astra (high)",
      intelligenceIndex: 60.3,
    };
    const anthropic = {
      ...astraLow,
      slug: "claude-new-model",
      name: "Claude New Model",
      shortName: "Claude New Model",
      intelligenceIndex: 55,
    };
    const gemini = {
      ...astraLow,
      slug: "gemini-new-model",
      name: "Gemini New Model",
      shortName: "Gemini New Model",
      intelligenceIndex: 54,
    };
    const anthropicRunnerUp = {
      ...astraLow,
      slug: "claude-runner-up",
      name: "Claude Runner Up",
      shortName: "Claude Runner Up",
      intelligenceIndex: 50,
    };
    const unrelated = {
      ...astraLow,
      slug: "unrelated-model",
      name: "Unrelated Model",
      shortName: "Unrelated Model",
      intelligenceIndex: 1,
      listed: { price1mInputTokens: 100, price1mOutputTokens: 100, cacheHitPrice: 10 },
    };
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection
        records={() => [astra, astraLow, astraHigh, anthropic, anthropicRunnerUp, gemini, unrelated]}
        onStateChange={(state) => states.push(state)}
      />
    ));

    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toContain("gpt-6-astra");
    expect(selected).toContain("gpt-6-astra-low");
    expect(selected).toContain("gpt-6-astra-high");
    // Anthropic's best current model is shown; its weaker sibling is not.
    expect(selected).toContain("claude-new-model");
    expect(selected).not.toContain("claude-runner-up");
    expect(selected).toContain("gemini-new-model");
    // A lab whose best model scores under half the leader's stays opt-in.
    expect(selected).not.toContain("unrelated-model");
    dispose();
  });

  it("removes superseded Grok releases from the implicit defaults", () => {
    const oldRelease = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "grok-4-6",
      name: "Grok 4.6 (max)",
      shortName: "Grok 4.6 (max)",
      intelligenceIndex: 46,
    };
    const newRelease = {
      ...oldRelease,
      slug: "grok-4-7",
      name: "Grok 4.7 (max)",
      shortName: "Grok 4.7 (max)",
      intelligenceIndex: 47,
    };
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => [oldRelease, newRelease]} onStateChange={(state) => states.push(state)} />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toContain("grok-4-7");
    expect(selected).not.toContain("grok-4-6");
    dispose();
  });

  it("automatically switches to the newest Grok release and its efforts", () => {
    const release = (slug: string, name: string) => ({
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug,
      name,
      shortName: name,
      intelligenceIndex: Number(slug.match(/grok-(\d+)-(\d+)/)?.slice(1).join(".") ?? 0),
    });
    const [records, setRecords] = createSignal([
      release("grok-4-5", "Grok 4.5 (high)"),
      release("grok-4-6", "Grok 4.6 (high)"),
      release("grok-4-6-low", "Grok 4.6 (low)"),
      release("grok-4-7", "Grok 4.7 (xhigh)"),
      release("grok-4-7-high", "Grok 4.7 (high)"),
    ]);
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={records} onStateChange={(state) => states.push(state)} />
    ));

    const initial = states[states.length - 1]?.selectedIds ?? [];
    expect(initial).toEqual(expect.arrayContaining(["grok-4-7", "grok-4-7-high"]));
    expect(initial).not.toContain("grok-4-5");
    expect(initial).not.toContain("grok-4-6");
    expect(initial).not.toContain("grok-4-6-low");

    setRecords([
      ...records(),
      release("grok-4-8", "Grok 4.8 (xhigh)"),
      release("grok-4-8-high", "Grok 4.8 (high)"),
    ]);
    const updated = states[states.length - 1]?.selectedIds ?? [];
    expect(updated).toEqual(expect.arrayContaining(["grok-4-8", "grok-4-8-high"]));
    expect(updated).not.toContain("grok-4-7");
    expect(updated).not.toContain("grok-4-7-high");
    expect(updated).not.toContain("grok-4-6");
    dispose();
  });

  it("keeps uncompetitive Qwen, Kimi, and non-Flash GLM rows selector-only", () => {
    // Below half the leader's score, so no lab-leader exception applies.
    const release = (slug: string, name: string) => ({
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug,
      name,
      shortName: name,
      intelligenceIndex: slug === "glm-5-3-flash" ? 90 : 40,
    });
    const records = [
      release("qwen3-7-max", "Qwen3.7 Max"),
      release("qwen3-8-flash-next", "Qwen3.8-Flash-Next"),
      release("qwen3-8-max", "Qwen3.8 Max"),
      release("kimi-k2-6", "Kimi K2.6"),
      release("kimi-k2-7-code", "Kimi K2.7 Code"),
      release("kimi-k3", "Kimi K3 (max)"),
      release("glm-5-1", "GLM-5.1 (max)"),
      release("glm-5-2", "GLM-5.2 (max)"),
      release("glm-5-3", "GLM-5.3 (max)"),
      release("glm-5-3-flash", "GLM 5.3 Flash"),
    ];
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => records} onStateChange={(state) => states.push(state)} />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toContain("glm-5-3-flash");
    for (const hiddenSlug of [
      "qwen3-7-max",
      "qwen3-8-flash-next",
      "qwen3-8-max",
      "kimi-k2-6",
      "kimi-k2-7-code",
      "kimi-k3",
      "glm-5-1",
      "glm-5-2",
      "glm-5-3",
    ]) {
      expect(selected).not.toContain(hiddenSlug);
    }
    dispose();
  });

  it("does not let an unpriced newer release hide an older priced default", () => {
    const priced = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "muse-spark-1-3-xhigh",
      name: "Muse Spark 1.3 (xhigh)",
      shortName: "Muse Spark 1.3 (xhigh)",
    };
    const unpriced = {
      ...priced,
      slug: "muse-spark-1-4-xhigh",
      name: "Muse Spark 1.4 (xhigh)",
      shortName: "Muse Spark 1.4 (xhigh)",
      providers: [],
      weighted: { weightedInputPrice: 0, weightedOutputPrice: 0, },
      listed: { price1mInputTokens: 0, price1mOutputTokens: 0, cacheHitPrice: 0 },
    };
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => [priced, unpriced]} onStateChange={(state) => states.push(state)} />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toContain("muse-spark-1-3-xhigh");
    expect(selected).not.toContain("muse-spark-1-4-xhigh");
    dispose();
  });

  it("keeps all Luna and Sol reasoning variants while excluding non-reasoning rows", () => {
    const variants = [
      ["gpt-5-6-luna-low", "GPT-5.6 Luna (low)"],
      ["gpt-5-6-luna-medium", "GPT-5.6 Luna (medium)"],
      ["gpt-5-6-luna-high", "GPT-5.6 Luna (high)"],
      ["gpt-5-6-luna-xhigh", "GPT-5.6 Luna (xhigh)"],
      ["gpt-5-6-luna", "GPT-5.6 Luna (max)"],
      ["gpt-5-6-sol-low", "GPT-5.6 Sol (low)"],
      ["gpt-5-6-sol-medium", "GPT-5.6 Sol (medium)"],
      ["gpt-5-6-sol-high", "GPT-5.6 Sol (high)"],
      ["gpt-5-6-sol-xhigh", "GPT-5.6 Sol (xhigh)"],
      ["gpt-5-6-sol", "GPT-5.6 Sol (max)"],
    ] as const;
    const records = variants.map(([slug, name]) => ({
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug,
      name,
      shortName: name,
    }));
    const nonReasoning = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "gpt-5-6-luna-non-reasoning",
      name: "GPT-5.6 Luna (Non-reasoning)",
      shortName: "GPT-5.6 Luna (Non-reasoning)",
    };
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { dispose } = mount(() => (
      <AaChartSection
        records={() => [...records, nonReasoning]}
        onStateChange={(state) => states.push(state)}
      />
    ));
    const selected = states[states.length - 1]?.selectedIds ?? [];
    expect(selected).toEqual(expect.arrayContaining(variants.map(([slug]) => slug)));
    expect(selected).not.toContain("gpt-5-6-luna-non-reasoning");
    dispose();
  });

  it("automatically shows frontier discoveries and preserves explicit selections", () => {
    const frontierRecord = {
      ...AA_RECORD_PLOTTABLE_CHEAPEST,
      slug: "frontier-not-curated",
      name: "Frontier Not Curated",
      shortName: "Frontier",
      intelligenceIndex: 99,
      canonicalTokens: { input: 100_000_000, output: 10_000_000 },
      listed: { price1mInputTokens: 0.1, price1mOutputTokens: 1, cacheHitPrice: 0.01 },
    };
    const replacementFrontierRecord = {
      ...frontierRecord,
      slug: "frontier-from-new-snapshot",
      name: "Frontier From New Snapshot",
      intelligenceIndex: 100,
    };
    const [records, setRecords] = createSignal<readonly typeof frontierRecord[]>([
      ...AA_FIXTURE_RECORDS,
      frontierRecord,
    ]);
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { container, dispose } = mount(() => (
      <AaChartSection records={records} onStateChange={(state) => states.push(state)} />
    ));

    expect(container.querySelectorAll("[data-testid='model-list'] input[type='checkbox']")).toHaveLength(4);
    expect(states[states.length - 1]?.selectedIds).toContain("frontier-not-curated");
    expect(AA_DEFAULT_MODEL_SLUGS).not.toContain("frontier-not-curated");
    setRecords([...AA_FIXTURE_RECORDS, replacementFrontierRecord]);
    expect(states[states.length - 1]?.selectedIds).toContain("frontier-from-new-snapshot");
    expect(states[states.length - 1]?.selectedIds).not.toContain("frontier-not-curated");
    const frontierCheckbox = container.querySelector(
      "input[aria-label='Show Frontier From New Snapshot']",
    ) as HTMLInputElement;
    frontierCheckbox.click();
    expect(states[states.length - 1]?.selectedIds).not.toContain("frontier-from-new-snapshot");
    const reset = [...container.querySelectorAll("[data-testid='model-list'] button")].find(
      (button) => button.textContent === "Reset to default",
    );
    reset?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(states[states.length - 1]?.selectedIds).toContain("frontier-from-new-snapshot");
    dispose();

    const explicitStates: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const [explicitRecords, setExplicitRecords] = createSignal(AA_FIXTURE_RECORDS);
    const explicit = mount(() => (
      <AaChartSection
        records={explicitRecords}
        initialState={{ selectedIds: ["gpt-5.6-sol"], selectionSpecified: true }}
        onStateChange={(state) => explicitStates.push(state)}
      />
    ));
    setExplicitRecords([...AA_FIXTURE_RECORDS, replacementFrontierRecord]);
    expect(explicitStates[explicitStates.length - 1]?.selectedIds).toEqual(["gpt-5.6-sol"]);
    explicit.dispose();
  });

  it("keeps an explicitly cleared URL selection empty instead of restoring curated defaults", () => {
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] = [];
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => AA_FIXTURE_RECORDS}
        initialState={{ selectedIds: [], selectionSpecified: true }}
        onStateChange={(state) => states.push(state)}
      />
    ));
    expect(states[states.length - 1]?.selectedIds).toEqual([]);
    expect(container.querySelector("[data-testid='aa-no-points']")).not.toBeNull();
    dispose();
  });

  it("preserves an explicit URL/session selection instead of replacing it", () => {
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] =
      [];
    const { container, dispose } = mount(() => (
      <AaChartSection
        records={() => AA_FIXTURE_RECORDS}
        initialState={{ selectedIds: ["gpt-5.6-sol"] }}
        onStateChange={(state) => states.push(state)}
      />
    ));

    expect(states[states.length - 1]?.selectedIds).toEqual(["gpt-5.6-sol"]);
    expect(container.querySelector("[data-testid='aa-filter-count']")).toBeNull();
    const selected = [...container.querySelectorAll("[data-testid='model-list'] input[type='checkbox']")]
      .filter((input) => (input as HTMLInputElement).checked);
    expect(selected).toHaveLength(1);
    expect((selected[0] as HTMLInputElement).ariaLabel).toBe("Show GPT-5.6 Sol");
    dispose();
  });

  it("shows an empty state when there is no data", () => {
    const { container, dispose } = mount(() => <AaChartSection records={() => []} />);
    expect(container.querySelector("[data-testid='aa-empty']")).not.toBeNull();
    dispose();
  });

  it("round-trips pricing mode and cache slider through URL state", () => {
    const states: Parameters<NonNullable<Parameters<typeof AaChartSection>[0]["onStateChange"]>>[0][] =
      [];
    const { dispose } = mount(() => (
      <AaChartSection records={() => AA_FIXTURE_RECORDS} onStateChange={(s) => states.push(s)} />
    ));
    expect(states.length).toBeGreaterThan(0);
    const state = states[states.length - 1]!;
    state.controls["pricingMode"] = "listed";
    state.controls["cacheHitRate"] = 0.75;

    const qs = chartStateToParams(state, aaAdapter.benchmarkId).toString();
    expect(qs).toContain("chart.aa.c.pricingMode=listed");
    expect(qs).toContain("chart.aa.c.cacheHitRate=0.75");

    const restored = chartStateFromParams(
      new URLSearchParams(qs),
      aaAdapter.benchmarkId,
      aaAdapter.controlSpecs,
      { scale: "log", controls: { pricingMode: "cheapest", cacheHitRate: 0.9 } },
    );
    expect(restored.controls["pricingMode"]).toBe("listed");
    expect(restored.controls["cacheHitRate"]).toBe(0.75);
    dispose();
  });

  it("ignores invalid URL control values and falls back to defaults", () => {
    const restored = chartStateFromParams(
      new URLSearchParams("chart.aa.c.pricingMode=hypothetical&chart.aa.c.cacheHitRate=7"),
      aaAdapter.benchmarkId,
      aaAdapter.controlSpecs,
      { scale: "log", controls: { pricingMode: "cheapest", cacheHitRate: 0.9 } },
    );
    expect(restored.controls["pricingMode"]).toBe("cheapest");
    expect(restored.controls["cacheHitRate"]).toBe(0.9);
  });
});
