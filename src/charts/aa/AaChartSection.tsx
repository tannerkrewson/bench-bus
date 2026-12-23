import { Crown } from "lucide-solid";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import BenchmarkScatterChart from "../BenchmarkScatterChart";
import ChartDetailModal from "../ChartDetailModal";
import ChartTooltip from "../ChartTooltip";
import ChartWatermark from "../../components/ChartWatermark";
import ChartSources from "../../components/ChartSources";
import { buildChartPlot, labLeaderPoints, paretoFrontier } from "../plotData";
import type {
  ChartViewState,
  PlottablePoint,
  PriceDiscountAnnotation,
  PricingControlState,
  TooltipLine,
} from "../types";
import { timeVaryingDiscountNote } from "../../content/discountNotes";
import ChartControlPanel from "../../components/ChartControlPanel";
import ModelList from "../../components/ModelList";
import { nearbyModelColor, nearbyModelColorSlots } from "../nearbyModelColors";
import { availableAaEvaluations, type DerivedAaChartRecord } from "../../schemas";
import {
  AA_SCORE_SOURCE_CONTROL,
  AA_SCORE_SOURCE_CONTROL_ID,
  aaAdapter,
  aaControlledTooltipLines,
  aaYAxisLabel,
  selectedAaEvaluation,
} from "./adapter";
import { AA_DEFAULT_CACHE_HIT_RATE } from "./pricing";
import {
  discountDetailLines,
  discountForPoint,
  discountHoverTitle,
  discountSummaryLines,
} from "../plotData";
import {
  AA_DEFAULT_AUTO_RELEASE_FAMILY_POLICIES,
  AA_DEFAULT_COST_MODE,
  AA_DEFAULT_MODEL_SLUGS,
} from "./constants";
import {
  expandedModelName,
  isNonReasoningModel,
  latestModelVersionIds,
  modelDisplayMetadata,
  modelReleaseFamilyKey,
} from "../modelMetadata";
import MethodologyModal from "../../methodology/MethodologyModal";
import { AaMethodologyContent } from "../../methodology/MethodologyPanel";
import RelativeLastUpdated from "../../components/RelativeLastUpdated";
import ChartSubtitleContent from "../../components/ChartSubtitle";

export interface AaChartSectionProps {
  records: () => readonly DerivedAaChartRecord[];
  /** Optional initial state, typically parsed from the current URL. */
  initialState?: Partial<ChartViewState>;
  /** Called on every interaction-state change for URL persistence. */
  onStateChange?: (state: Readonly<ChartViewState>) => void;
  /**
   * Optional observation timestamp (ISO UTC) of the freshest source dataset
   * backing this chart, rendered as a relative freshness badge.
   */
  lastUpdated?: () => string | null;
  intelligenceIndexVersion?: () => string | undefined;
}

/**
 * Artificial Analysis chart section: the selected AA benchmark score versus
 * estimated canonical-workload cost, with the three pricing modes and
 * cache-hit slider. Composes the shared chart primitives directly so hover tooltips
 * can include control-dependent rows (pricing mode, winning provider).
 */
export default function AaChartSection(props: AaChartSectionProps) {
  let watermarkRegion: HTMLDivElement | undefined;
  const defaultControls = (): PricingControlState =>
    Object.fromEntries(aaAdapter.controlSpecs.map((spec) => [spec.id, spec.default]));
  const initialControls = {
    ...defaultControls(),
    ...props.initialState?.controls,
  };

  const [scale, setScale] = createSignal(props.initialState?.scale ?? aaAdapter.defaultXScale);
  const [query, setQuery] = createSignal(props.initialState?.query ?? "");
  // An absent selection is the data-driven AA default view. A non-empty initial
  // selection is explicit URL/session state and must win over the defaults.
  const [selectionSpecified, setSelectionSpecified] = createSignal(
    props.initialState?.selectionSpecified ?? (props.initialState?.selectedIds?.length ?? 0) > 0,
  );
  const [showLabels, setShowLabels] = createSignal(props.initialState?.showLabels ?? true);
  const [showFrontier, setShowFrontier] = createSignal(props.initialState?.showFrontier ?? false);
  const [showCrowns, setShowCrowns] = createSignal(props.initialState?.showCrowns ?? true);
  const [showDiscounts, setShowDiscounts] = createSignal(props.initialState?.showDiscounts ?? true);
  const [controls, setControls] = createSignal<PricingControlState>(initialControls);

  const [hovered, setHovered] = createSignal<{
    id: string;
    left: number;
    top: number;
    discount?: PriceDiscountAnnotation;
  } | null>(null);
  const [selectedPointId, setSelectedPointId] = createSignal<string | null>(null);
  const visibleRecords = createMemo(() =>
    props.records().filter((record) => !isNonReasoningModel(record.name, record.slug)),
  );
  const effortGroupById = createMemo(() => new Map(visibleRecords().map(({ name, slug }) =>
    [slug, modelDisplayMetadata(name, slug).groupKey] as const,
  )));
  const expandEffortGroups = (ids: readonly string[]): string[] => {
    const groupsById = effortGroupById();
    const groups = new Set(ids.map((id) => groupsById.get(id)));
    return [...new Set([
      ...ids,
      ...[...groupsById].filter(([, group]) => groups.has(group)).map(([id]) => id),
    ])];
  };

  const allBuild = createMemo(() =>
    buildChartPlot(visibleRecords(), aaAdapter, controls(), ""),
  );
  const curatedDefaultIds = createMemo(() => {
    const listedBuild = buildChartPlot(
      visibleRecords(),
      aaAdapter,
      { ...defaultControls(), pricingMode: "listed", cacheHitRate: AA_DEFAULT_CACHE_HIT_RATE },
      "",
    );
    // Keep the initial graph intentionally curated. Configured release
    // families discover all matching source rows, then latestModelVersionIds
    // keeps only the newest plottable release while unrelated discoveries
    // remain available in the selector only.
    const curatedIds: ReadonlySet<string> = new Set<string>(
      AA_DEFAULT_MODEL_SLUGS.filter((id) => !isNonReasoningModel("", id)),
    );
    const hiddenIds = new Set<string>(
      AA_DEFAULT_AUTO_RELEASE_FAMILY_POLICIES.flatMap((policy) => policy.hiddenSlugs),
    );
    const autoReleaseFamilies = new Set(
      AA_DEFAULT_AUTO_RELEASE_FAMILY_POLICIES.flatMap((policy) => {
        const family = modelReleaseFamilyKey("", policy.seedSlug);
        return family ? [family] : [];
      }),
    );
    const curatedFamilies = new Set([
      ...AA_DEFAULT_MODEL_SLUGS.map((id) => modelDisplayMetadata("", id).groupKey),
      ...visibleRecords()
        .filter((record) => curatedIds.has(record.slug))
        .map((record) => modelDisplayMetadata(record.name, record.slug).groupKey),
    ]);
    // Keep the curated seed stable, then include any effort variants that
    // arrive for one of those families. New model families remain opt-in.
    const discoveredVariants = visibleRecords()
      .filter((record) => {
        const metadata = modelDisplayMetadata(record.name, record.slug);
        return !curatedIds.has(record.slug) && metadata.effort !== undefined && curatedFamilies.has(metadata.groupKey);
      })
      .map((record) => record.slug);
    // These families follow newer releases automatically. Known hidden IDs
    // stay opt-in, while the newest plottable release is selected once it
    // appears in the current source snapshot.
    const discoveredReleases = visibleRecords()
      .filter((record) => {
        const family = modelReleaseFamilyKey(record.name, record.slug);
        return (
          family !== null &&
          autoReleaseFamilies.has(family) &&
          !hiddenIds.has(record.slug) &&
          !curatedIds.has(record.slug)
        );
      })
      .map((record) => record.slug);
    const candidateIds = [...curatedIds, ...discoveredVariants, ...discoveredReleases];
    return latestModelVersionIds(
      listedBuild.entries.map(({ point }) => ({ id: point.id, label: point.label })),
      candidateIds,
    );
  });
  const dynamicDefaultIds = createMemo(() => {
    // Frontier membership takes precedence over release-family hiding. Use
    // every plottable record with the current benchmark and pricing settings.
    const points = allBuild().entries.map(({ point }) => point);
    const frontier = paretoFrontier(points);
    // Keep the best Gemini choices visible even when another vendor wins overall.
    const geminiFrontier = paretoFrontier(points.filter(({ id }) => id.startsWith("gemini-")));
    // Every competitive lab keeps its best current release in view, so a new
    // maker's model appears without a hand-curated entry.
    const currentIds = new Set(latestModelVersionIds(points, points.map(({ id }) => id)));
    const labLeaders = labLeaderPoints(points.filter(({ id }) => currentIds.has(id)));
    return expandEffortGroups([
      ...curatedDefaultIds(),
      ...frontier.map(({ id }) => id),
      ...geminiFrontier.map(({ id }) => id),
      ...labLeaders.map(({ id }) => id),
    ]);
  });
  const [explicitIds, setExplicitIds] = createSignal<readonly string[]>(props.initialState?.selectedIds ?? []);
  const selectedIds = createMemo(() =>
    selectionSpecified() ? expandEffortGroups(explicitIds()) : dynamicDefaultIds(),
  );
  // Keep the selector filter independent from chart visibility: the selector
  // searches all records that are plottable under the active pricing settings,
  // while the chart contains only selected models.
  // Missing default slugs simply have no matching entry and cannot break plot.
  const build = createMemo(() => {
    const candidate = allBuild();
    const selected = new Set(selectedIds());
    return {
      entries: candidate.entries.filter((entry) => selected.has(entry.point.id)),
      // Unplottable records remain visible in the selector regardless of
      // selection so missing upstream pricing is explained, never estimated.
      unplottable: candidate.unplottable,
    };
  });
  const plottedPoints = createMemo(() => build().entries.map(({ point }) => point));
  const colorSlots = createMemo(() => nearbyModelColorSlots(plottedPoints(), scale()));
  const modelColor = (groupKey: string, dark: boolean) => nearbyModelColor(colorSlots(), groupKey, dark);

  // Visibility filtering is handled by `build`; unselected models are omitted
  // from the chart rather than painted as a second selection layer.

  type ChartEntry = ReturnType<typeof build>["entries"][number];
  const discountFor = (entry: ChartEntry) =>
    showDiscounts() ? discountForPoint(entry.point) : null;
  const summaryLinesFor = (
    entry: ChartEntry,
    discount = discountFor(entry),
  ): readonly TooltipLine[] => {
    const lines = aaControlledTooltipLines(entry.record, entry.point, controls()).slice(0, 2);
    return discount ? [...lines, ...discountSummaryLines(entry.point, discount)] : lines;
  };
  const detailLinesFor = (entry: ChartEntry): readonly TooltipLine[] => {
    const lines = [...aaControlledTooltipLines(entry.record, entry.point, controls())];
    const discount = discountFor(entry);
    return discount ? [...lines, ...discountDetailLines(entry.point, discount)] : lines;
  };
  /** Caveat for providers whose off-peak discount windows move around. */
  const discountNoteFor = (point: PlottablePoint, discount: PriceDiscountAnnotation | null) =>
    discount
      ? timeVaryingDiscountNote({
          id: point.id,
          label: point.label,
          providers: [point.brand, discount.providerName],
        })
      : null;

  const hoveredInfo = createMemo<{ title: string; lines: readonly TooltipLine[] } | null>(() => {
    const h = hovered();
    if (!h) return null;
    const entry = build().entries.find((e) => e.point.id === h.id);
    if (!entry) return null;
    const discount = h.discount ?? discountFor(entry);
    return {
      title: discount ? discountHoverTitle(entry.point, discount) : entry.point.label,
      lines: summaryLinesFor(entry, discount),
    };
  });
  const selectedInfo = createMemo<{
    title: string;
    lines: readonly TooltipLine[];
    openRouterUrl: string | undefined;
    discountNote: string | null;
  } | null>(() => {
    const id = selectedPointId();
    if (!id) return null;
    const entry = build().entries.find((e) => e.point.id === id);
    return entry
      ? {
          title: expandedModelName(entry.record.name, entry.record.slug),
          lines: detailLinesFor(entry),
          openRouterUrl: aaAdapter.openRouterUrl?.(entry.record),
          discountNote: discountNoteFor(entry.point, discountFor(entry)),
        }
      : null;
  });

  const emitState = () => {
    props.onStateChange?.({
      scale: scale(),
      query: query(),
      selectedIds: selectedIds(),
      ...(selectionSpecified() ? { selectionSpecified: true } : {}),
      controls: controls(),
      showLabels: showLabels(),
      showFrontier: showFrontier(),
      showCrowns: showCrowns(),
      showDiscounts: showDiscounts(),
    });
  };
  createEffect(emitState);

  const setSelection = (ids: readonly string[], selected: boolean) => {
    const members = new Set(expandEffortGroups(ids));
    const current = selectedIds();
    setExplicitIds(selected ? [...new Set([...current, ...members])] : current.filter((id) => !members.has(id)));
    setSelectionSpecified(true);
  };

  const resetDefault = () => {
    setSelectionSpecified(false);
    setQuery("");
  };

  const setControl = (id: string, value: number | boolean | string) => {
    setControls((prev) => ({ ...prev, [id]: value }));
  };
  const scoreSourceId = `chart-${aaAdapter.benchmarkId}-control-${AA_SCORE_SOURCE_CONTROL_ID}`;
  /** Benchmarks this view has scores for, plus the selected one (it may come from a shared link). */
  const scoreSourceOptions = createMemo(() => {
    const available = new Set<string>(availableAaEvaluations(props.records()).map((evaluation) => evaluation.id));
    const selected = controls()[AA_SCORE_SOURCE_CONTROL_ID];
    return AA_SCORE_SOURCE_CONTROL.options.filter((option) =>
      option.value === AA_SCORE_SOURCE_CONTROL.default || option.value === selected || available.has(option.value));
  });
  const unscoredLabel = () => (selectedAaEvaluation(controls()) ? "no score" : undefined);
  const unscoredDescription = () => {
    const evaluation = selectedAaEvaluation(controls());
    return evaluation
      ? `No ${evaluation.label} score from Artificial Analysis, or no price with the current pricing settings.`
      : undefined;
  };

  return (
    <section
      class="card bg-base-100 border-base-300 border shadow-sm"
      data-benchmark={aaAdapter.benchmarkId}
      aria-label={`Artificial Analysis ${AA_DEFAULT_COST_MODE}`}
    >
      <div class="card-body">
        <header class="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div class="min-w-0 flex-1">
            <h2 id={`chart-title-${aaAdapter.benchmarkId}`} class="card-title text-2xl">
              <a
                href={`#chart-title-${aaAdapter.benchmarkId}`}
                class="link link-hover"
                data-testid="chart-title-link"
              >
                {aaAdapter.title}
              </a>
            </h2>
            <div class="mt-1 flex flex-wrap items-center gap-2">
              <p class="whitespace-pre-line text-sm text-base-content/70" data-testid="chart-subtitle">
                <ChartSubtitleContent content={aaAdapter.subtitle} />
              </p>
              <Show when={props.intelligenceIndexVersion?.()}>
                {(version) => <span class="badge badge-outline badge-sm" data-testid="aa-index-version">AA Index V{version()}</span>}
              </Show>
              <RelativeLastUpdated timestamp={props.lastUpdated} />
            </div>
          </div>
          <div class="flex flex-wrap items-center justify-end gap-2">
            {/* The benchmark changes what the whole graph measures, so it stays
                visible instead of living inside Settings. */}
            <label class="flex items-center gap-2 text-sm font-medium" for={scoreSourceId}>
              <span>{AA_SCORE_SOURCE_CONTROL.label}</span>
              <select
                id={scoreSourceId}
                class="select select-sm select-bordered"
                data-testid="aa-benchmark-select"
                title={AA_SCORE_SOURCE_CONTROL.description}
                value={String(controls()[AA_SCORE_SOURCE_CONTROL_ID] ?? AA_SCORE_SOURCE_CONTROL.default)}
                onChange={(event) => setControl(AA_SCORE_SOURCE_CONTROL_ID, event.currentTarget.value)}
              >
                <For each={scoreSourceOptions()}>
                  {(option) => (
                    <option
                      value={option.value}
                      selected={option.value === (controls()[AA_SCORE_SOURCE_CONTROL_ID] ?? AA_SCORE_SOURCE_CONTROL.default)}
                    >
                      {option.label}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <ChartControlPanel
              benchmarkId={aaAdapter.benchmarkId}
              scale={scale}
              onScaleChange={setScale}
              specs={aaAdapter.controlSpecs}
              controls={controls}
              onControlChange={setControl}
              showLabels={showLabels}
              onShowLabelsChange={setShowLabels}
              showFrontier={showFrontier}
              onShowFrontierChange={setShowFrontier}
              showCrowns={showCrowns}
              onShowCrownsChange={setShowCrowns}
              showDiscounts={showDiscounts}
              onShowDiscountsChange={setShowDiscounts}
              isControlVisible={(spec) =>
                spec.id !== AA_SCORE_SOURCE_CONTROL_ID &&
                (spec.id !== "cacheHitRate" || controls().pricingMode === "listed") &&
                (spec.id !== "includeFlex" || controls().pricingMode === "cheapest")
              }
            />
            <Show when={visibleRecords().length > 0}>
              <ModelList
                points={() => allBuild().entries.map((e) => e.point)}
                selectedIds={selectedIds}
                defaultSelectedIds={dynamicDefaultIds}
                searchId={`chart-${aaAdapter.benchmarkId}-model-search`}
                onResetDefault={resetDefault}
                query={query}
                onQueryChange={setQuery}
                onSetSelection={setSelection}
                groupEffortsOnly
                modelColor={modelColor}
                unplottable={() => allBuild().unplottable.map((u) => aaAdapter.identity(u.record))}
                unplottableLabel={unscoredLabel}
                unplottableDescription={unscoredDescription}
              />
            </Show>
            <MethodologyModal
              benchmarkId={aaAdapter.benchmarkId}
              title="Artificial Analysis and OpenRouter methodology"
            >
              <AaMethodologyContent />
            </MethodologyModal>
          </div>
        </header>
        <div class="relative min-h-[560px] sm:min-h-[740px]" data-testid="chart-area">
          <Show
            when={visibleRecords().length > 0}
            fallback={
              <p class="rounded-box bg-base-200 p-8 text-center" role="status" data-testid="aa-empty">
                No Artificial Analysis data available yet. Snapshots are collected automatically;
                check back soon.
              </p>
            }
          >
            <Show
              when={build().entries.length > 0}
              fallback={
                <p
                  class="rounded-box bg-base-200 p-8 text-center"
                  role="status"
                  data-testid="aa-no-points"
                >
                  {selectedAaEvaluation(controls())
                    ? `No models in this view have a ${selectedAaEvaluation(controls())?.label} score. ` +
                      "Evaluation scores are stored from 2026-11-18 onward."
                    : "No models have computable costs for the current pricing settings."}
                </p>
              }
            >
              {/* Keep the plot readable on portrait screens. The scroll viewport
                  is intentionally narrower than this minimum plot width; at
                  sm and above the chart returns to its normal fluid width. */}
              <div class="w-full overflow-x-auto overscroll-x-contain" data-testid="chart-scroll">
                <div class="relative min-w-[720px] sm:min-w-0" data-testid="chart-scroll-content">
                  <BenchmarkScatterChart
                    points={plottedPoints}
                    modelColor={modelColor}
                    scale={scale}
                    showLabels={showLabels}
                    labelExclusionElements={() => watermarkRegion ? [watermarkRegion] : []}
                    showFrontier={showFrontier}
                    showCrowns={showCrowns}
                    showDiscounts={showDiscounts}
                    subtleEffortConnections
                    compactDiscountLabels
                    xAxisLabel={() => aaAdapter.xAxisLabel}
                    yAxisLabel={() => aaYAxisLabel(controls())}
                    onHover={(id, pos, details) =>
                      setHovered(id && pos ? { id, left: pos.left, top: pos.top, discount: details?.discount } : null)
                    }
                    onSelectPoint={setSelectedPointId}
                  />
                  <ChartTooltip
                    left={() => hovered()?.left ?? 0}
                    top={() => hovered()?.top ?? 0}
                    title={() => hoveredInfo()?.title ?? null}
                    lines={() => hoveredInfo()?.lines ?? []}
                  />
                  <div ref={watermarkRegion} class="absolute bottom-20 left-32 z-10">
                    <ChartWatermark />
                  </div>
                </div>
              </div>
            </Show>
            <div class="mt-2 flex flex-wrap items-center justify-center gap-4 text-sm text-base-content/70">
              <span>Hover or tap to highlight a model’s effort levels.</span>
              <Show when={showFrontier()}>
                <div class="flex items-center gap-2" role="img" aria-label="Pareto frontier (dotted line)">
                  <span class="w-6 border-t-2 border-dashed border-primary" aria-hidden="true" />
                  <span>Frontier line</span>
                </div>
              </Show>
              <Show when={showCrowns()}>
                <div class="flex items-center gap-2" role="img" aria-label="Pareto crown (best value frontier model)">
                  <span class="text-base-content" aria-hidden="true" data-testid="legend-crown">
                    <Crown size={18} stroke-width={2.5} />
                  </span>
                  <span>Frontier crown</span>
                </div>
              </Show>
            </div>
            <ChartSources
              benchmarkId={aaAdapter.benchmarkId}
              content={aaAdapter.subtitle}
              sourceLinks={aaAdapter.sourceLinks}
            />
          </Show>
        </div>
        <ChartDetailModal
          benchmarkId={aaAdapter.benchmarkId}
          open={() => selectedInfo() !== null}
          title={() => selectedInfo()?.title ?? null}
          lines={() => selectedInfo()?.lines ?? []}
          openRouterUrl={() => selectedInfo()?.openRouterUrl}
          discountNote={() => selectedInfo()?.discountNote ?? null}
          onClose={() => setSelectedPointId(null)}
        />
      </div>
    </section>
  );
}
