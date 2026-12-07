import { z } from "zod";
import { finiteNumber, isoUtcTimestamp, nonEmptyString, optionalFiniteNumber } from "./primitives";

/**
 * Canonical Cursor eval record, parsed from the single benchmark table at
 * https://cursor.com/evals (the authoritative source for CursorBench).
 *
 * DESIGN ASSUMPTIONS (documented because the table's published columns may
 * evolve; the collector parser must map the live table onto these fields and
 * fail closed if it cannot):
 *
 * - `score` is the published CursorBench score (0-100 scale as displayed).
 * - `inputTokens` is an optional workload input count from enriched records;
 *   `outputTokens` is an optional completion/output count.
 * - `tokensPerTask` is CursorBench's published completion/output token count,
 *   not total processed tokens. It is preserved as published and must never
 *   be used as a total-token or fee-only fallback.
 * - When only published cost and completion tokens are available, downstream
 *   estimation must infer hidden non-output tokens from valid model rates.
 * - `provider` is the serving provider shown in the table (e.g. "cursor",
 *   "openai", "anthropic"); `modelId` is the table's row identity.
 * - `isThirdParty` marks models Cursor serves via a third-party API rather
 *   than first-party infra. The optional $0.25/M-token Cursor surcharge is
 *   applied downstream ONLY to these rows; it is never baked into raw values.
 * - RAW vs DERIVED: raw scraped values live in the fields below; any computed
 *   cost (surcharge included or not) is derived at chart build time and must
 *   not be written back into these records.
 */
/**
 * Standard model rates (USD per million tokens) and Token Rate exemption,
 * collected from Cursor's pricing docs alongside the evals table. Older
 * snapshots predate this and fall back to the chart's legacy rate table.
 */
export const cursorModelRatesSchema = z
  .object({
    input: finiteNumber.refine((v) => v > 0, { message: "input rate must be positive" }),
    cacheRead: finiteNumber.refine((v) => v > 0, { message: "cache-read rate must be positive" }),
    cacheWrite: finiteNumber.refine((v) => v > 0, { message: "cache-write rate must be positive" }).optional(),
    output: finiteNumber.refine((v) => v > 0, { message: "output rate must be positive" }),
    /** True when Cursor's published policy exempts this release from the Token Rate. */
    tokenRateExempt: z.boolean(),
  })
  .strict();

export type CursorModelRates = z.infer<typeof cursorModelRatesSchema>;

export const cursorEvalRecordSchema = z
  .object({
    /** Row identity from the cursor.com/evals table. */
    modelId: nonEmptyString,
    /** Display name as published. */
    modelName: nonEmptyString,
    provider: nonEmptyString,
    /** True when Cursor serves this model via a third-party API. */
    isThirdParty: z.boolean(),
    /** Published CursorBench score (0-100). */
    score: finiteNumber.refine((v) => v >= 0 && v <= 100, {
      message: "score must be within [0, 100]",
    }),
    inputTokens: optionalFiniteNumber,
    outputTokens: optionalFiniteNumber,
    /** Cost per benchmark task as published by Cursor, USD, when present. */
    publishedCostUsd: optionalFiniteNumber,
    /** Published completion/output tokens per task (not total tokens), when present. */
    tokensPerTask: optionalFiniteNumber,
    /** Published aggregate steps per task (raw display value), when present. */
    stepsPerTask: optionalFiniteNumber,
    /** Published model rates from Cursor's pricing docs, when listed there. */
    rates: cursorModelRatesSchema.optional(),
  })
  .strict();

export type CursorEvalRecord = z.infer<typeof cursorEvalRecordSchema>;

/** Identity key used for deterministic dedup of Cursor eval records. */
export function cursorEvalIdentityKey(record: Pick<CursorEvalRecord, "modelId">): string {
  return record.modelId;
}

/**
 * Validate a full Cursor eval table parse: every row individually valid, no
 * duplicate identity keys, sorted by modelId for deterministic serialization.
 */
export function validateCursorEvalCollection(records: unknown): CursorEvalRecord[] {
  if (!Array.isArray(records)) {
    throw new TypeError("Cursor eval collection must be an array");
  }
  const seen = new Map<string, number>();
  const parsed = records.map((record, index) => {
    const result = cursorEvalRecordSchema.safeParse(record);
    if (!result.success) {
      throw new Error(`Invalid Cursor eval record at index ${index}: ${result.error.message}`);
    }
    const key = cursorEvalIdentityKey(result.data);
    const firstAtIndex = seen.get(key);
    if (firstAtIndex !== undefined) {
      throw new Error(
        `Duplicate Cursor eval identity "${key}" at indices ${firstAtIndex} and ${index}`,
      );
    }
    seen.set(key, index);
    return result.data;
  });
  return parsed.sort((a, b) => cursorEvalIdentityKey(a).localeCompare(cursorEvalIdentityKey(b)));
}

/** Source metadata stamped onto every Cursor snapshot. */
export const cursorSourceMetadataSchema = z
  .object({
    source: z.literal("cursor"),
    pageUrl: z.literal("https://cursor.com/evals"),
  })
  .strict();

export type CursorSourceMetadata = z.infer<typeof cursorSourceMetadataSchema>;

/** Full Cursor snapshot payload as persisted by the collector. */
export const cursorSnapshotPayloadSchema = z.object({
  observedAt: isoUtcTimestamp,
  source: cursorSourceMetadataSchema,
  records: z.array(cursorEvalRecordSchema),
});

export type CursorSnapshotPayload = z.infer<typeof cursorSnapshotPayloadSchema>;
