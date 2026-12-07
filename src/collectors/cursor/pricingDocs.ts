import { CURSOR_THIRD_PARTY_SURCHARGE_PER_1M_TOKENS, type CursorModelRates } from "../../schemas";
import { cursorModelReleaseId } from "./policy";
import { cursorModelId } from "./normalize";
import { CursorParseError } from "./types";

/**
 * Parser for Cursor's published model rate list and Token Rate policy, read
 * from the Markdown export of the docs page. Cursor adds models to this list
 * when it ships them, so collecting it keeps fee estimates current without a
 * hand-kept rate table. Fails closed: if the list or the policy wording
 * changes, collection stops rather than guessing.
 */
export const CURSOR_PRICING_DOCS_URL = "https://cursor.com/docs/models-and-pricing.md";

/** Fewer parsed rows than this means the list format changed. */
const MINIMUM_RATE_ROWS = 10;

const PRICE = String.raw`(-|\$\d+(?:\.\d+)?\/M)`;
const RATE_LINE = new RegExp(
  String.raw`^\*\s+(.+?)\s+\(([^()]+)\):\s+input\s+${PRICE},\s+cache write\s+${PRICE},\s+cache read\s+${PRICE},\s+output\s+${PRICE}\s*$`,
  "i",
);
const TOKEN_RATE_SENTENCE = /Token Rate of \$(\d+(?:\.\d+)?) per million tokens/i;
const EXEMPTION_SENTENCE =
  /cache-read price is strictly below \$(\d+(?:\.\d+)?) per million tokens across every pricing tier/i;
/** Tier markers on a rate row: a parenthetical such as "(Fast)", or a context size such as "1M"/"500k". */
const TIER_SUFFIX = /\s*\([^)]*\)\s*$|\s+\d+(?:\.\d+)?[km]\s*$/i;

export interface CursorRateRow {
  name: string;
  provider: string;
  /** Release identity shared with CursorBench rows, e.g. `gpt-6-1-sol`. */
  releaseId: string;
  /** False for Fast, long-context, and other non-standard tiers. */
  standardTier: boolean;
  input: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
}

export interface CursorPricingDocs {
  tokenRatePerMillion: number;
  /** Models whose cache-read rate is strictly below this on every tier are exempt. */
  exemptionCacheReadBelow: number;
  rows: CursorRateRow[];
}

function parsePrice(value: string): number | null {
  if (value === "-") return null;
  const parsed = Number(value.replace(/^\$/, "").replace(/\/M$/i, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function releaseIdForRateName(name: string): { releaseId: string; standardTier: boolean } {
  let base = name.trim();
  let standardTier = true;
  while (TIER_SUFFIX.test(base)) {
    base = base.replace(TIER_SUFFIX, "").trim();
    standardTier = false;
  }
  return { releaseId: cursorModelReleaseId(cursorModelId(base)), standardTier };
}

export function parseCursorPricingDocs(markdown: string): CursorPricingDocs {
  const tokenRate = markdown.match(TOKEN_RATE_SENTENCE)?.[1];
  if (tokenRate === undefined) {
    throw new CursorParseError("Cursor pricing docs no longer state the Token Rate; the policy wording changed");
  }
  const tokenRatePerMillion = Number(tokenRate);
  if (tokenRatePerMillion !== CURSOR_THIRD_PARTY_SURCHARGE_PER_1M_TOKENS) {
    throw new CursorParseError(
      `Cursor Token Rate is now $${tokenRate}/M (expected $${CURSOR_THIRD_PARTY_SURCHARGE_PER_1M_TOKENS}/M); ` +
        "update CURSOR_THIRD_PARTY_SURCHARGE_PER_1M_TOKENS",
    );
  }
  const threshold = markdown.match(EXEMPTION_SENTENCE)?.[1];
  if (threshold === undefined) {
    throw new CursorParseError("Cursor pricing docs no longer state the cache-read Token Rate exemption; the policy changed");
  }

  const rows: CursorRateRow[] = [];
  for (const line of markdown.split("\n")) {
    const match = line.trim().match(RATE_LINE);
    if (!match) continue;
    const [, name, provider, input, cacheWrite, cacheRead, output] = match as unknown as string[];
    rows.push({
      name: name!,
      provider: provider!,
      ...releaseIdForRateName(name!),
      input: parsePrice(input!),
      cacheWrite: parsePrice(cacheWrite!),
      cacheRead: parsePrice(cacheRead!),
      output: parsePrice(output!),
    });
  }
  if (rows.length < MINIMUM_RATE_ROWS) {
    throw new CursorParseError(
      `Parsed only ${rows.length} model rate rows from the Cursor pricing docs; the list format changed`,
    );
  }
  return { tokenRatePerMillion, exemptionCacheReadBelow: Number(threshold), rows };
}

/**
 * Standard rates for one release plus its Token Rate exemption, or null when
 * the docs do not list a usable standard rate. The exemption needs a cache-read
 * rate below the threshold on every listed tier of that release.
 */
export function cursorRatesForRelease(docs: CursorPricingDocs, releaseId: string): CursorModelRates | null {
  const tiers = docs.rows.filter((row) => row.releaseId === releaseId);
  const standard = tiers.find((row) => row.standardTier);
  if (!standard || standard.input === null || standard.cacheRead === null || standard.output === null) return null;
  if (standard.input <= 0 || standard.cacheRead <= 0 || standard.output <= 0) return null;
  const tokenRateExempt = tiers.every((row) => row.cacheRead !== null && row.cacheRead < docs.exemptionCacheReadBelow);
  return {
    input: standard.input,
    cacheRead: standard.cacheRead,
    ...(standard.cacheWrite !== null && standard.cacheWrite > 0 ? { cacheWrite: standard.cacheWrite } : {}),
    output: standard.output,
    tokenRateExempt,
  };
}
