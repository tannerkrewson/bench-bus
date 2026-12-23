# Deployment to benchb.us

The `Daily refresh` workflow (`.github/workflows/refresh.yml`) collects, stores,
builds and publishes once a day at 5:07 PM Eastern. A code change on `main`
reaches the site on the next run; dispatch the workflow to publish it sooner:
`gh workflow run refresh.yml`. See [the collection docs](ci-collection.md).
The manual steps below remain the fallback. `ci.yml` stays disabled.

Production uses GitHub Pages **Deploy from a branch**, `gh-pages`, `/`.
`public/.nojekyll` bypasses GitHub's Jekyll build.
The custom domain remains `benchb.us`; HTTPS is served by Cloudflare.
**Hosting follow-up (`bench-bus-4xi`):** GitHub already reported certificate
`bad_authz` before this deploy. Switching publishing modes reset its
`https_enforced` setting, and restoring it currently fails with HTTP 404,
"The certificate has not finished being issued". HTTP does not redirect yet.
A Cloudflare administrator should enable Always Use HTTPS and repair origin
certificate issuance, then restore GitHub Pages HTTPS enforcement.

## Collect and validate locally

Use Node 24 LTS (`mise install`, then `mise exec node@24 -- npm …` if your
shell PATH overrides mise). Node 26's native localStorage currently conflicts
with the jsdom test environment. No dependency upgrade is required.

Create a disk-backed scratch directory and check out `origin/bench-bus-data`
there, **not over the source working tree**. Fetch before collecting and avoid
force-pushing this branch. Substitute absolute paths below:

```bash
npm ci
npm run collect:aa -- --out <scratch>/aa.json
npm run collect:openrouter -- --frontier-aa <scratch>/aa.json --out <scratch>/openrouter.json
npm run collect:cursor -- --out <scratch>/cursor.json

for source in aa openrouter cursor; do
  npm run snapshot -- write --dir <data-checkout> --input <scratch>/$source.json
done
npm run derive -- --data-dir <data-checkout> --out-dir public/derived-data
npm run typecheck
npm test
node .github/scripts/validate-workflows.mjs
npm run build
```

Collectors and snapshot storage validate and fail closed. Do not publish a
failed collection or fabricate missing benchmark scores/provider prices.
AA's index generation is retained in the snapshots and the derived bundle;
the chart displays it when known. V4 scores and token workloads cannot fill
missing V5 rows. The default selection includes curated releases and the
score and cost frontier for the selected benchmark and pricing settings.
The default also includes the frontier within the Gemini lineup, and each
lab's best current model when it scores at least half the top score
(`labLeaderPoints` in `src/charts/plotData.ts`), so a new maker's model
appears without a curated entry. Once any
effort level qualifies a model for the default view, the chart shows every
plottable effort for that model. The picker and shared URLs select whole
models as well.
Historical aliases stay in the mapping for archived snapshots.

The OpenRouter collector also links an AA model with no alias when exactly
one OpenRouter model has the same name and its listed input and output prices
are within 10% of AA's (`nameMatchedAliases` in
`src/collectors/openrouter/mapping.ts`). The derived build re-checks those
links and drops any that no longer match. A frontier or name-matched link that
fails to collect is skipped and reported instead of failing the refresh. Same-name
models at different prices are reported for review, not linked. Rows with a
"none" reasoning effort are treated like non-reasoning rows and never charted.

AA moves an undated slug to the newest dated release (`deepseek-v4-1-flash`
became V4.1 Flash 1214), so every link also checks the AA model id. When the
id no longer matches an alias, the alias is ignored and the name match finds
the new release. If both ids are the same product, list the second one in the
alias's `otherAaModelIds`. The chart's OpenRouter link always comes from the
model that supplied the prices. Mapped models OpenRouter has delisted are
skipped and reported; the refresh fails only if over 20% are missing. The AA
collector also reads one page for each model family it sees that has no page
in `AA_SOURCE_PAGE_SLUGS`, so new releases get all their effort levels.

The Cursor collector also reads Cursor's pricing docs
(`https://cursor.com/docs/models-and-pricing.md`, parsed in
`src/collectors/cursor/pricingDocs.ts`) and stores each third-party row's
standard rates and Token Rate exemption on the snapshot. Since December 2026
the docs exempt models whose cache-read price is below $0.10/M on every tier;
Cursor's own models are exempt too. New releases therefore need no code
change. Collection fails, keeping the last snapshot, if the fee amount, the
exemption wording or the rate list format changes. Snapshots from before
December 2026 have no collected rates and use the legacy rate cards in
`src/charts/cursor/pricing.ts` and the named exemption list in
`src/collectors/cursor/policy.ts`. Missing estimates are unavailable with the
fee enabled, never plotted as fee-free. The default view shows the newest
release of each priced family unless another family beats it at every effort,
and always shows each lab's best current family (same rule as the AA chart).
A frozen 81-row fixture tests legacy pricing coverage.

The AA chart's Benchmark picker offers the Intelligence Index and the AA
evaluations in `src/schemas/aaEvaluations.ts`. Scores come from the same AA
model records, so adding an evaluation means adding an entry there, after
checking its field against the leader on its AA evaluation page. Snapshots
before 2026-11-18 have no evaluation scores, so older views plot only the
Intelligence Index. DeepSWE is no longer collected; its old snapshots remain
on `bench-bus-data` but nothing reads them.

## Preserve history

The daily job rebuilds every view listed in the published `index.json` from
`bench-bus-data` (see `docs/ci-collection.md`), so dated bundles always match
the current derived format. To rebuild them by hand, run `derive` once per
dated entry with its `--as-of` and file name, then once without `--as-of` for
`latest.json`. `upsertDerivedIndexEntry` replaces reused paths as well as
reused dates, so an old date never points at a newly overwritten
`latest.json`. Old bundles without a known index version are not labeled V5.

## Publish the validated build

1. Save the validated snapshots/manifests in a commit on `bench-bus-data` and
   push that branch normally (after checking the remote has not advanced).
2. Preview `dist/` with `npm run preview`; check desktop/mobile, model selection,
   settings, methodology, time travel, and browser errors.
3. Copy **only** `dist/` (including `.nojekyll` and `CNAME`) to an isolated
   `gh-pages` checkout. Commit the static assets there and push normally.
   Never copy `.git`, source files, credentials, or raw snapshots into it.
4. For the initial switch from artifact deployment, update Pages without
   changing the domain. Check HTTPS enforcement separately after switching:

   ```bash
   gh api -X PUT repos/{owner}/{repo}/pages --input - <<'JSON'
   {"build_type":"legacy","source":{"branch":"gh-pages","path":"/"}}
   JSON
   ```

5. Confirm `https://benchb.us/` serves the new hashed JS/CSS and
   `derived-data/latest.json` matches the local build. Inspect the live site,
   not just the preview.

Keep source/data/asset provenance in the deployment commit message, including a
`Source: <main sha>` line: the daily job skips typecheck and tests when that sha
still matches `main`. For rollback, revert the last asset commit on `gh-pages`
and push, then disable the workflow if the next run would republish the problem.
