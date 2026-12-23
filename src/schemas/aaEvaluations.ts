/**
 * Artificial Analysis evaluations the AA chart can plot instead of the
 * Intelligence Index.
 *
 * `id` is the score field AA publishes on every model record of its model
 * pages, so the AA collector reads these with the Intelligence Index and no
 * extra source is needed. AA has changed the letter case of these fields
 * (`frontierCode20` became `frontiercode20` in December 2026), so the collector
 * ignores case and stores the ids below. The list holds the current evaluations that AA
 * scores across the whole model set; each was checked against the
 * leaderboard leader on its AA evaluation page (2026-11-18).
 *
 * `rate` scores are published as 0-1 pass rates and plotted as percentages;
 * `index` scores are published in their own points (AA-Omniscience runs from
 * -100 to 100). Add an entry here to offer another evaluation. When AA
 * replaces an evaluation, keep the old entry for older snapshots and name its
 * replacement in `supersededBy`; scores of the two are never mixed.
 */
interface AaEvaluationEntry {
  readonly id: string;
  readonly label: string;
  readonly unit: "rate" | "index";
  readonly page: string;
  readonly supersededBy?: string;
}

export const AA_EVALUATIONS = [
  { id: "frontierCode20", label: "FrontierCode-AA 2.0", unit: "rate", page: "frontiercode-2-0" },
  { id: "terminalBench40", label: "Terminal-Bench 4.0", unit: "rate", page: "terminalbench-4-0", supersededBy: "terminalBench41" },
  { id: "terminalBench41", label: "Terminal-Bench 4.1", unit: "rate", page: "terminalbench-4-1" },
  { id: "terminalBenchScience", label: "Terminal-Bench-Science", unit: "rate", page: "terminal-bench-science" },
  { id: "automationBenchPartialScore", label: "AutomationBench-AA", unit: "rate", page: "automationbench-aa" },
  { id: "hleDiamond", label: "HLE-Diamond", unit: "rate", page: "hle-diamond" },
  { id: "gdpPdfAllPass", label: "GDP.pdf All-pass", unit: "rate", page: "gdp-pdf" },
  { id: "mlcrOverall", label: "MLCR-AA", unit: "rate", page: "mlcr-aa" },
  { id: "omniscience", label: "AA-Omniscience", unit: "index", page: "omniscience" },
] as const satisfies readonly AaEvaluationEntry[];

export type AaEvaluation = (typeof AA_EVALUATIONS)[number];
export type AaEvaluationId = AaEvaluation["id"];

export const AA_EVALUATION_IDS = AA_EVALUATIONS.map((evaluation) => evaluation.id) as [
  AaEvaluationId,
  ...AaEvaluationId[],
];

/** Scores keyed by evaluation; an evaluation AA has not run is absent. */
export type AaEvaluationScores = Partial<Record<AaEvaluationId, number>>;

/**
 * Evaluations worth offering for these records: ones with a score, leaving out
 * an evaluation whose replacement has scores too.
 */
export function availableAaEvaluations(
  records: readonly { readonly evaluations?: AaEvaluationScores }[],
): AaEvaluation[] {
  const scored = new Set<string>(records.flatMap((record) => Object.keys(record.evaluations ?? {})));
  return AA_EVALUATIONS.filter((evaluation) =>
    scored.has(evaluation.id) && !("supersededBy" in evaluation && scored.has(evaluation.supersededBy)));
}

/** Current evaluations no record has a score for: AA likely renamed or retired the field. */
export function missingAaEvaluations(
  records: readonly { readonly evaluations?: AaEvaluationScores }[],
): AaEvaluation[] {
  const scored = new Set<string>(records.flatMap((record) => Object.keys(record.evaluations ?? {})));
  return AA_EVALUATIONS.filter((evaluation) => !("supersededBy" in evaluation) && !scored.has(evaluation.id));
}

export function aaEvaluationPageUrl(evaluation: AaEvaluation): string {
  return `https://artificialanalysis.ai/evaluations/${evaluation.page}`;
}
