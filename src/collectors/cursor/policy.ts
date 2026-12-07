/**
 * Cursor Token Rate exemptions. Browser-safe and shared by collection and
 * chart pricing.
 *
 * Since December 2026 Cursor's docs exempt any third-party model whose
 * cache-read price is strictly below $0.10/M on every tier. The collector
 * reads that rule and the rate list from the docs and stores the result on
 * each record (`rates.tokenRateExempt`), so new releases need no code change.
 *
 * Snapshots collected before then carry no rates and use the explicit
 * excluded-model list verified on 2026-10-29. Keep those release identities
 * exact; an exemption for Haiku 5.5 says nothing about a future Haiku release.
 */
export const CURSOR_PRICING_SOURCE = "https://cursor.com/docs/models-and-pricing#cursor-token-rate";
export const CURSOR_PRICING_VERIFIED_AT = "2026-10-29";

/** Canonical release identity with only a published reasoning-effort suffix removed. */
export function cursorModelReleaseId(modelId: string): string {
  return modelId.toLowerCase().replace(/[.\s_]+/g, "-")
    .replace(/^claude-/, "")
    .replace(/-(?:extra-high|xhigh|low|medium|high|max|minimal|none)$/, "");
}

export function isCursorFirstPartyModel(modelId: string): boolean {
  const release = cursorModelReleaseId(modelId);
  return /^composer(?:-|$)/.test(release) || /^grok-4-(?:5|6|7)(?:-|$)/.test(release);
}

const TOKEN_RATE_EXCLUDED_RELEASES = new Set([
  "haiku-5-5",
  "gemini-2-5-flash", "gemini-3-flash", "gemini-3-1-flash-lite", "gemini-3-5-flash-lite",
  "gemini-3-7-flash", "gemini-3-8-flash", "glm-5-3-flash",
  "gpt-4-1-nano", "gpt-4o-mini", "gpt-5-mini", "gpt-5-1-codex-mini",
  "gpt-5-4-mini", "gpt-5-4-nano", "gpt-5-6-luna",
]);

export type CursorTokenRateExemption = "cursor-model" | "excluded-model" | "low-cache-read";

/** A model id alone, or a record whose collected rates decide the exemption. */
export type CursorTokenRateSubject = string | {
  modelId: string;
  rates?: { tokenRateExempt: boolean } | undefined;
};

export function cursorTokenRateExemption(subject: CursorTokenRateSubject): CursorTokenRateExemption | null {
  const modelId = typeof subject === "string" ? subject : subject.modelId;
  if (isCursorFirstPartyModel(modelId)) return "cursor-model";
  if (typeof subject !== "string" && subject.rates) {
    return subject.rates.tokenRateExempt ? "low-cache-read" : null;
  }
  return TOKEN_RATE_EXCLUDED_RELEASES.has(cursorModelReleaseId(modelId)) ? "excluded-model" : null;
}
