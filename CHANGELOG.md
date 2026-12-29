# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- The source runs in plain Node (22.18 and later) from a checkout: relative
  imports carry their `.ts`, and `headlines.json` is imported with its type.
  **Breaking:** a TypeScript project that checks the source sets
  `allowImportingTsExtensions`.
- Gemini client (`clients/gemini-llm.ts`): `createRing` gives the SDK's clients,
  one a key, to a host that sends its own requests through `createRotation`; two
  processes that write the day ledger at once no longer share a temporary file.
- `validateHeadline` and `validateDek` take an empty `personaName` where no
  columnist signs the story.
- News desk: every scraped page that clears the content floor is cut down to its
  article by a Flash-Lite call (`presets/clean.ts`, `rules/clean.md`) before any
  later step reads it. A page the model says holds no article, whose cleaning
  fails, or whose cleaned text falls under the floor is dropped like any other
  failed source, logged and recorded.
- Firecrawl client (`clients/firecrawl-search.ts`): pages are requested with
  `onlyMainContent` and ARIA-role `excludeTags`, and a new `proxy` option takes
  `"basic"` for a self-hosted Firecrawl, which has no enhanced proxies for the
  default `auto`. A page answering HTTP 400 or above throws `ScrapeRefusedError`
  from `scrape()` and has no `content` in `search()`, so a block page never passes
  as an article. Scraped text reaches the models without link addresses or images
  (`withoutLinks` in `text.ts`), and the content floor measures that text; the
  client still returns links, because the primary-source chase reads them.
- Covered-check (`presets/covered.ts`, `rules/covered.md`): the model gives facts
  (the column on the same story, whether each of the two tells of something that
  has happened, whether they are one) and code the verdict, so that an event is
  NEW whatever the paper wrote of what led to it; it reads the outlets' own
  headlines too. **Breaking:** `judgeCovered` takes `reports`.
- Covered-check (`presets/covered.ts`, `rules/covered.md`): the recent columns
  are listed newest first with each column's age, the index is the newest
  column on the story, and a FOLLOWUP of a column younger than
  `followupCooldownMs` (`FOLLOWUP_COOLDOWN_MS`, 24 hours) files as developing
  through `onCovered` instead of writing a new column. **Breaking:** the knob
  is required, and `judgeCovered` takes `now`.
- MLX embedder (`clients/mlx-embedder.ts` + `clients/mlx_embed.py`): one runner
  process per `embed` call (the model loads once, not once per 64 texts), and a
  batch holds texts of one token length, so nothing is padded —
  mlx-embeddings 0.1.0 leaks padding into quantized checkpoints
  (https://github.com/Blaizzy/mlx-embeddings/issues/72). Replies up to 512 MB.
- Dossier (`presets/dossier-research.ts`): the time budget also stops a
  document mid-open — the download, the retry waits and every pdfinfo,
  pdftotext, pdftoppm and tesseract process. **Breaking:** `openDoc` takes an
  `AbortSignal`.
- Parallels (`parallels.ts`): `ParallelCandidate` checks shape only; an empty
  actor, event, era or similarity is dropped by `shapeCandidates` instead of
  failing the parse, which ended the run.

- News-desk embedder (`clients/mlx-embedder.ts` + `clients/mlx_embed.py`):
  EmbeddingGemma 300M 4-bit through mlx-embeddings (`load` + the model card's
  `model(input_ids, attention_mask)` forward), replacing the Gemini embed ring
  on the Lorien news desk. A runner failure is `EmbeddingUnavailable`.

- Query hygiene (`sanitizeQuery`/`relaxQuery` in `research.ts`): normalizes
  typographic quotes, rejects ideation-scaffold lines and empty query slots,
  and strips leading interrogatives that make search backends return
  dictionary junk; `relaxQuery` strips site:/intitle:/negation/quote operators
  for the empty-result retry form. Opt-in; defaults unchanged.
- Source tiering (`sourceTier`/`hostOf` in `research.ts`): classifies
  wire/.gov/.edu/major-outlet hosts as tier 1 and content-farm patterns as
  tier 3 for research-corpus ranking; skip-hosts reused from `news.ts`.
  Opt-in; defaults unchanged.
- Throttled search + breaker (`createResearchStack`'s `throttledSearch`): a
  gap-gated search wrapper with a relaxed-query empty-retry and a
  consecutive-empty circuit breaker against a suspected-blocked upstream.
  Opt-in; defaults unchanged.
- `gatherResearch` + primary-source chase (`createResearchStack`): a
  tier-ranked scraped research corpus with one-hop primary-source chase
  (re-tell blocks fetch the original tier-1 article), a dropped-URL pool, and
  `retryThin` thin-section backfill. Opt-in; defaults unchanged.
- Extractive research (`createExtractiveResearch`/`extractEvidence` in
  `research.ts`): full-page scrape + chunked LLM extraction of dense evidence
  bullets, small-model friendly; degrades to the snippet line below
  `minContentChars` or on scrape failure. Opt-in; defaults unchanged.
- Firecrawl `searchDefaults` (`createFirecrawlSearch`): construction-wide
  `scrape`/`sources`/`tbs` merged under each call's own opts (per-call wins)
  — the port's `search(query, {limit})` alone cannot request scraped content
  per call. Opt-in; defaults unchanged.

- Ollama client construction defaults (`clients/ollama-llm.ts` `options`):
  `numCtx`/`keepAlive` forwarded as `num_ctx`/`keep_alive` on both call
  sites; omitted keys are sent absent so server env stays authoritative.
  Opt-in; defaults unchanged.
- Preset `research` option + gate input-cap knobs
  (`createDefaultInternals({ research })`): late-binds the factory's
  `withRetry`/`recordArtifact` into the stack, defaults `gatherResearch` to
  the stack's, wires `retryThin` thin-section backfill; new knobs
  `auditInputChars`/`seoInputChars`/`editWordFloor` mirror the gates'
  internal defaults (120000/24000/1200). Opt-in; defaults unchanged.
- npm subpath exports added: `./research`, `./testing/replay`,
  `./clients/ollama-llm`.

- Google News trending source (`sources/google-news.ts` `fetchTrendingStories`):
  ranked, pre-clustered top stories parsed from the GN RSS `<description>`
  coverage list (cheerio); item links are JS-redirect stubs and are NEVER
  decoded or scraped — resolution happens by headline-matching against your
  own outlet feeds instead. Opt-in; defaults unchanged.
- Newswire outlet index (`sources/newswire.ts` `createNewswire`): a parallel
  (p-limit), per-feed best-effort headline→URL index over a curated
  `OutletFeed[]` allowlist — one dead feed logs and drops, it never kills the
  run. Opt-in; defaults unchanged.
- Headline matcher (`matching.ts` `createHeadlineMatcher`): mechanical
  trending/outlet-headline similarity for covered-story dedup and coverage
  resolution — embeddings via the `Embedder` port when configured, trigram
  fallback otherwise; the model never ranks. Opt-in; defaults unchanged.
- Historical parallels (`parallels.ts` `proposeParallels`/`selectParallel`):
  the LLM proposes schema-constrained candidates, Wikipedia's keyless REST API
  verifies (opensearch → summary), and a mechanical token-overlap score
  selects; none surviving verification is reported as honest absence, never
  fabricated. Opt-in; defaults unchanged.
- News-desk analysis contract + persona port (`gates.ts`
  `checkAnalysisContract`, `ports.ts` `PersonaProfile`): mechanical acceptance
  for a persona-written Analysis section — the required opening label, ≥2
  named-outlet citations, and either the verified parallel with its
  disanalogy paragraph or the verbatim honest-absence phrase; failing drafts
  retry with the failures fed back into the prompt. Opt-in; defaults unchanged.
- News-desk preset + runner + probe (`presets/news-desk.ts`
  `createNewsDesk`/`PERSONAS`, `examples/run-news-desk.ts`,
  `examples/probe-feeds.ts`): trending → cross-outlet resolution (≥`minSources`
  scrapable floor) → full-scrape chunked evidence extraction → the FIXED
  three-section retell → verified-parallel + contract-gated persona Analysis →
  `## Sources`, with per-stage provenance artifacts under `out/runs/<runId>/`
  and a covered-story ledger. The feed-probe script scrapes one article per
  candidate outlet through Firecrawl to gate the runner's `FEEDS` allowlist
  before it ships. Opt-in; defaults unchanged.
- Ollama embedder client (`clients/ollama-embedder.ts` `createOllamaEmbedder`):
  `Embedder` port via the official `ollama` npm client (model of record
  `embeddinggemma`) for headline matching and covered-story dedup.
- Teaser/paywall content-quality floor (`research.ts` `isTeaserContent`): a
  stub-page marker regex (subscribe/sign-in/paywall language) joins the
  existing length floor so a scraped teaser or paywall page never enters the
  evidence corpus. Opt-in; defaults unchanged.
- New dependencies: `ollama` (official client, `clients/ollama-embedder.ts`)
  and `cheerio` (Google News RSS `<description>` parsing).
- npm subpath exports added: `./matching`, `./parallels`,
  `./presets/news-desk`, `./clients/ollama-embedder`.

- DataGod integration (`clients/datagod.ts` + `DATA_PLAYS`/`gatherPrimaryData`
  in the news-desk preset): a generic envelope client for a self-hosted
  [DataGod](https://github.com/mishafyi/datagod) instance; per story, one
  narrow schema-constrained call picks 0-2 plays from a fixed menu (FRED
  macro series, USAspending awards, Nasdaq price, Treasury debt) and the
  fetched figures join the evidence as authoritative primary data. New
  `datagod-drift.checks.ts` + weekly CI validate the menu against datagod's
  published endpoint index. Opt-in (`datagod` option); defaults unchanged.

## 0.8.2

- Discovery query-gen prompt: operator guidance inverted — plain natural-language
  queries, at most ONE quoted phrase, no site:/intitle:/negations. The old
  "use operators where they sharpen" line produced operator-stuffed queries that
  zero out on DDG-class search backends (measured: whole discovery rounds
  returned no signal), while plain queries hit.

## 0.8.1

- `GateDeps.auditInputChars?` (default 120000) — runFactCheckAudit's ground-truth
  slice is now host-configurable. A 2026-07-09 containment audit of a live run
  found a 490K-char corpus sliced to 120K (~24%), with the corpus assembled
  research-first — so first-party data and late-section material sat exactly in
  the cut-off region, rating well-grounded claims NOT FOUND and inflating
  audit-forced DRAFTs.
- The audit call now receives the pool FIRST-PARTY-FIRST (board truth + gov data
  ahead of web research) so the highest-authority ground truth is always inside
  the audit window. Fact-guard keeps the unsliced pool (order irrelevant there).

## 0.8.0

- **Universality: publication identity fully externalized.** The last
  host-flavored prompt literals (a "frontier-tech hiring publication" desk
  line, a job-board signal descriptor, an audience list, and a hardcoded
  story-category taxonomy) now thread through new optional `BrandProfile`
  fields — `desk`, `signalDescriptor`, `signalHeading`, `audience`,
  `categories` — resolved to neutral, `beat`-derived defaults by the preset.
  The AST purity guard now bans the phrases that leaked ("frontier-tech",
  "hiring publication", host brand names), and AGENTS.md carries the standing
  invariant: if a different publication couldn't ship a prompt line unchanged,
  it belongs in `BrandProfile`.
- Publish workflow now creates a GitHub Release (with the version's CHANGELOG
  section) for every npm publish — npm and GitHub stay in lockstep from the
  same tag.
- README rewritten: value-first, current npm install (the "not yet published"
  note was stale), compact quickstart.

## 0.7.5

- runTitle membership gate: the structured `{candidates, best}` schema
  guarantees shape, not semantics — a model returned `best: "candidate_2"`
  (a reference into its own list, not the verbatim text) and it published as a
  live title (2026-07-08). "best" now must be one of the candidates: numeric
  references resolve against the list, anything else falls back to the first
  candidate, and the swap is recorded in the title gate trace
  (`best-not-in-candidates`).

## 0.7.4

- runEdit: the "cut about 10%" instruction is GONE — models read any percentage
  as license to condense (measured 43–54% keeps). The pass now cuts only what
  the craft bullets name (line-fat, repetition, filler) and states it is a line
  edit, not a condensation; the editWordFloor stays as the guardrail.
- Section write prompt: the word target is now a floor, not a range —
  "at least min words (max is a guide, not a ceiling — run past it whenever the
  grounded material supports more)". Sections should never be capped by prompt
  when the reporting supports depth.

## 0.7.3

- `GateDeps.editWordFloor?` (default 1200) — runEdit/runFinalEdit prompts now
  carry an explicit word floor. "cut about 10%" alone measured 43–54% keeps and
  the "surgical" final read ~55% (2026-07-08); with fact-guard stripping ~30%
  after them, finals fell under the pipeline's 800-word shape assertion even
  with in-target sections. Fact-guard deliberately gets NO floor — integrity
  strips must never be traded for length.

## 0.7.2

- `SectionWriterDeps.sectionWordTarget?: { min, max }` (default 350–550) — the section
  write prompt now carries an explicit numeric length target (main instruction +
  restated block). Without one, section length tracked evidence volume: Part C's
  digest-composed prompts (~1.5k chars of extractive spans vs ~6–10k raw research)
  halved sections and final bodies fell under the pipeline's 800-word shape floor —
  every 2026-07-08 run ended `Final body is not article-shaped` (337–652 words).
  Digest-active prompts additionally say the digests are compressed evidence to
  reconstruct from, not a brevity model to mirror.

## [0.7.1] - 2026-07-08

### Added

- **Deterministic editorial gates (Part D, record-only pure functions in
  `gates.ts`).** `corroborationBlockers(article, rawCorpus)` — every figure in
  the H1 + first three paragraphs needs ≥2 independent source domains OR
  first-party board data (years and sub-10 figures skipped).
  `structureBlockers(article, theme, opts?)` — early-nut presence via
  trigramSimilarity (default threshold 0.18, calibrated), cluttered-lead
  (≥3 numbers in the opening paragraph), and load-bearing-ending (a figure
  appearing only in the final two paragraphs).
- **`GateDeps.seoInputChars` (Part E1):** `runSeo` reads up to this many
  article chars (default 24000; was a hard-coded 6000 slice), so SEO metadata
  sees the whole piece, not just the lede.

## [0.7.0] - 2026-07-08

### Added

- **Research-digest architecture (Part C engine half: C1/C2/C4).**
  - `digest.ts`: `buildDigest(raw, label, deps)` — extractive six-box research
    index (HISTORY/SCOPE/REASONS/IMPACTS/COUNTERMOVES/FUTURES) of verbatim
    spans + URL + normalized date; instructions restated after the payload.
  - Optional `SectionWriterDeps` fields `generalDigest` / `digestSection` /
    `retryThin` and `DiscoveryDeps.onCorpus`: when active, section prompts
    compose MAIN THEME → plan → general digest (background) → section digest
    (primary grounding) → board data → restatement; thin sections call
    `retryThin` before the qualitative fallback; the RAW research always pools
    for the guards. Absent deps ⇒ byte-identical legacy behavior.
  - `recastTheme(theme, generalDigest, deps)`: structured (schema-constrained)
    post-research theme recast with keep/adjust/kill verdicts +
    `newestSourceDate`; staleness (`stale-story: …`) and `theme-killed`
    warnings flow through the existing gate-warnings channel; kill throws for
    the host's fail-soft. Window/now/ctx arrive via optional deps
    (`maxStoryAgeDays` default 14) — the engine still reads no env.

## [0.6.1] - 2026-07-07

### Added

- **Main theme statement lifecycle (Part B).** `Plan` gains optional
  `themeStatement` (1-2 action sentences of what the story SAYS), produced by
  the plan prompts; `themeOf(plan)` is the single accessor (falls back to
  `title — angle`, so pre-0.6.1 plans/fixtures stay valid). The theme is
  threaded as a MAIN THEME anchor into the section-writer prompt (+ a
  serve-the-theme line in the restatement block) and, via the new optional
  `GateDeps.theme`, into the managing-editor (with an early-nut rule) ,
  fact-guard, and headline prompts. Prompt/schema additions only — no
  breaking API changes.

## [0.6.0] - 2026-07-07

### Changed

- **Editorial prompt mechanics (Part A of the editorial-pipeline upgrade).**
  Long-context prompts now restate the task AFTER the data payload
  (section-writer, fact-guard, fact-check-audit — lost-in-the-middle
  mitigation), with a recency rule (prefer the newest dated source,
  date-qualify older claims). Section 1 gains lead-craft rules; the line-edit
  pass teaches pictorial numbers, blob-hunting, abstract↔concrete movement,
  and surface-and-conclude; the managing-editor pass gains character economy,
  proof variety, natural transitions, and the three newspaper close types
  (no unique load-bearing facts in the kicker). Discovery: queries spread
  across the six story boxes with the five ideation techniques
  (extrapolate/synthesize/localize/project/switch-viewpoint); story-plan
  demands a cause-and-effect map with an explicit fence, a deliberate
  roundup-vs-profile approach choice, and block-progression section ordering.
  The audit pass appends a "MISSING:" completeness line. Prompt-text only —
  no API changes.

## [0.5.2] - 2026-07-07

### Changed

- Release-infrastructure validation: first release published via npm
  **trusted publishing** (OIDC from GitHub Actions, tokenless). No code
  changes.

## [0.5.1] - 2026-07-06

### Added

- **`LlmCallStat`: optional `model` + `generationId` fields for adapter-side
  per-call provenance.** `model` is the model id that served the successful call
  (as reported by the provider response); `generationId` is the provider's
  generation id (OpenRouter `response.id`), joinable to
  `GET /api/v1/generation` for per-call provider-side metadata. Both are
  optional — existing callers passing the base
  `{label, attempts, ms, promptTokens, completionTokens}` set remain type-valid
  with zero changes.

## [0.5.0] - 2026-07-04

### Added

- **9 deep-import subpaths + the headline corpus asset in `exports`.** Added
  `./gates`, `./discovery`, `./section-writer`, `./assembly`, `./run-context`,
  `./text`, `./news`, `./primitives`, `./gate`, and the `./headlines.json` asset
  to the `exports` map. The files already shipped in the tarball (via
  `files: ["*.ts", "*.json"]`) but were not addressable as package subpaths, so a
  rich host that hand-builds `EngineInternals` (rather than using
  `createDefaultInternals`) could not import the gate/discovery/section-writer
  types and helpers it needs. This unblocks a first-party consumer that imports
  the engine's internals directly.
- **Publish-on-tag GitHub Action (`.github/workflows/publish.yml`).** Pushing a
  `v*` tag runs `npm publish` (needs an `NPM_TOKEN` repo secret). The package
  ships raw `.ts` with no build step, so publish just packs.

### Changed

- **First-party board data is now the PREFERRED source for a figure it carries.**
  Generalized the section-writer's `FIRST-PARTY BOARD DATA` prompt from
  "cite ONE figure if relevant, otherwise omit" to: PREFER a first-party board
  figure over any web-scraped second-hand report of the same figure, and cite the
  specific board item by name. The fact-guard's `TABLE-CELL attribution` rule
  gains a matching EXCEPTION — a table cell whose figure is present in the
  `FIRST-PARTY BOARD DATA` block is authoritative and preferred over any
  web-scraped figure for that entity. Both stay domain-agnostic (figure-generic,
  not tied to any one content vertical). Byte-locked in `gates.checks.ts`.

## [0.4.2] - 2026-07-03

### Changed

- **Set the SDK timeout ONCE at client construction, not per-call.** The
  `@openrouter/sdk` resolves a request's timeout as `options?.timeoutMs ||
  client._options.timeoutMs || -1`, so a client-level `SDKOptions.timeoutMs`
  (set in the two `new OpenRouter({...})` constructors) is inherited by every
  `chat.send`, and the two calls return to the documented single-arg
  `{ chatRequest }` envelope. Same env knob (`OPENROUTER_CALL_TIMEOUT_MS`, 120s
  default) and behaviour as 0.4.1 — just DRYer, and it covers any future call
  site automatically instead of relying on each one to pass the option.

## [0.4.1] - 2026-07-03

### Changed

- **Use the SDK's native per-call `timeoutMs` instead of a hand-rolled
  `Promise.race`.** `@openrouter/sdk`'s `chat.send(request, { timeoutMs })`
  (`RequestOptions`) turns the value into an `AbortSignal.timeout` on the
  underlying `fetch` (`lib/sdks`), so a timed-out call ABORTS the request and
  releases the socket — where the 0.4.0 `Promise.race` wrapper left the hung
  `fetch` reading in the background (a socket leak plus the later floating
  rejection). Same env knob (`OPENROUTER_CALL_TIMEOUT_MS`, default 120s) and the
  same per-model retry/advance behaviour; strictly cleaner teardown of a hung
  free-model call, and no longer hand-rolls what the SDK provides.

## [0.4.0] - 2026-07-03

### Fixed

- **Bounded a hang on the OpenRouter free-tier.** `@openrouter/sdk`'s response
  matcher `JSON.parse`s the body with no empty-body guard (still true in the
  latest `0.13.22`), so an intermittently-empty free-provider response throws a
  *floating* rejection while the awaited `chat.send` never settles — hanging the
  whole pipeline. `createOpenRouterLlm` now wraps every `chat.send` in a hard
  per-call timeout (`OPENROUTER_CALL_TIMEOUT_MS`, default 120s): on timeout the
  call rejects, so the per-model retry advances to the next ranked free model
  instead of hanging. No behavior change on the happy path.

## [0.3.0] - 2026-07-02

### Added

- `DefaultInternalsOptions.embedder?` (`ai-journalist/presets`) — pass any
  `Embedder` (`ports.ts`) and `createDefaultInternals` upgrades its
  `embedDedupSurvivors` from the trigram-only `null` fallback to real
  embedding-grade near-paraphrase dedup (cosine over a per-factory cache),
  bound into both the discovery topic pass and the title-candidate gate.
  Omitted → today's `null` behavior, unchanged.

## [0.2.0] - 2026-07-02

### Added

- `createDefaultInternals()` (`ai-journalist/presets`) — a complete, working
  `EngineInternals` from four inputs (`llm`, `search`, `brand`, `source`);
  binds the REAL gate chain, proven by an offline full-pipeline check.
- `presets/text-defaults.ts` — generic pure text/format helpers for
  `PipelineDeps` (host-free defaults).
- `createSearxngSearch()` (`ai-journalist/clients/searxng-search`) — SearXNG
  reference `SearchClient`.
- Docs: `AGENTS.md` (agents.md format), `CUSTOMIZING.md` (the decision table),
  `examples/live-minimal.ts` (real-Phase-2 live example); README quick-start
  rewritten around the preset.

### Changed

- **Breaking:** the 12 domain functions + `linkNameStoplist` + 6 knobs moved
  off `PipelineDeps` into the optional `PipelineEnrichment` group
  (`enrichment?:`); omitted → `neutralEnrichment()` and the core pipeline
  writes with zero domain data. Full-enrichment callers are byte-identical,
  except the first-party site-inventory ground-truth block is now omitted when
  site data is all-zeros (previously injected a false "0 open roles" fact).
- `@openrouter/sdk` dynamic model selection ships in the default preset
  (`model` omitted → top-weekly free ranking).

## [0.1.0] - 2026-06-19

Initial public release — extracted engine, ports contract, reference
sources/clients, byte-lock + purity CI.

[0.5.0]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.5.0
[0.4.2]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.4.2
[0.4.1]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.4.1
[0.4.0]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.4.0
[0.3.0]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.3.0
[0.2.0]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.2.0
[0.1.0]: https://github.com/mishafyi/ai-journalist/releases/tag/v0.1.0
