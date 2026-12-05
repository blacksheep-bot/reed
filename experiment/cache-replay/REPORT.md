# Prompt-cache replay: does least-recently-changed fragment order pay off?

Model `claude-sonnet-5-5`, Messages API, 5-minute cache TTL. Data: the saved turn snapshots of
`experiment/results/concept-fragments/{1,2,3}` (required), plus `concept-note-votes` and `concept-combined`
(simulated only). Total API spend for the whole experiment: **$2.86** (live requests; count_tokens is free).

## Headline

- **Least-recently-changed (LRC) ordering does not beat document order on concept-fragments.** Both use one block per
  fragment and the best marker policy for each. Measured over 3 runs x 10 resets at real size, document order
  (L2, even markers) read **12,750** document tokens from cache. LRC (L3, recency markers) read **10,660**. The
  document is 68,300 tokens in total over the 10 requests. In dollars that is $0.1401 vs $0.1451 of document input
  per 10-turn run, so LRC is 3.6% *more* expensive. The oracle (a marker at every block boundary) agrees:
  17,442 tokens could be reused in document order and only 14,028 in LRC order.
- On the two other fragment-based arms (simulated, 3 runs each) LRC wins: note-votes reads 10,314 vs 6,393, combined
  11,306 vs 5,452 (L3 best vs L2 best). **So the sign of "LRC vs document order" depends on the run. The size is about
  +/-5-10% of document input cost either way.** It is not a robust win.
- **What any per-fragment layout buys is small.** At best about 15-18% of the document's input cost on the first
  request of each reset, compared with one undivided block (L1). L1 reuses nothing, because every turn changes
  something. Real size: about $0.03 per 10-turn run. 10x size: about $0.25-0.30 per run.
- **Caching the document across resets is net-negative on its own.** Every layout costs more than sending the
  document uncached: 103-125% of the no-cache price for the document portion. Only 15-25% of the document survives
  from one reset to the next, so the 1.25x write premium on the other 75-85% outweighs the 0.05x reads. The
  writes pay off only if the same session makes further requests that read them (real agent sessions do, see
  caveats). In that case L1 is the right baseline, and the saving is the 15-18% above.
- **Whole-document edits (multi-tenancy, rename, soft deletes) leave almost nothing to reuse in any layout.** The
  oracle is 0-3% of the document. On local edits, block layouts with a good policy capture 70-100% of the oracle.
- **Marker policy matters more than ordering.** L2 with only an end marker reads 0. With even markers it reads 12.7k.
  With "recency" markers it reads 2.8k. L3 is less sensitive: end 3.3k, even 10.5k, recency 10.7k.
  Policy settled on: **3 document markers**. For document order, use the even spread (after blocks
  round(n/3), round(2n/3), n). For LRC, use recency (before the fragments changed in the last turn, before those
  changed in the last two turns, end). For LRC, even spread is within 2% of recency on concept-fragments and combined.
  It is worse on note-votes (6.9k vs 10.3k).

## Documented caching facts relied on

Source: https://platform.claude.com/docs/en/build-with-claude/prompt-caching (fetched 2026-12-05), plus the
claude-api skill's prompt-caching notes, which agree.
- A cache entry is written only at a `cache_control` breakpoint. On a miss, each breakpoint walks back **at most 20
  positions (block boundaries), itself included**, looking for an entry an earlier request *wrote*. It does not look
  for "stable content". Hits need a byte-identical prefix up to and including the marked block.
- **Max 4 breakpoints** per request.
- **Minimum cacheable prefix for Claude Sonnet 5.5: 512 tokens.** It never binds here, because the system prompt
  alone is about 6.9k tokens.
- **TTL 5 minutes** by default. A read refreshes it at no cost. The lifetime is measured from request start.
- Prices for Claude Sonnet 5.5, per MTok: base input **$2.00**, 5-minute cache write **$2.50 (1.25x)**, 1-hour
  write $4 (2x), cache read **$0.10 (0.05x; the docs' footnote for Opus 5.5 / Sonnet 5.5, not the generic 0.1x)**,
  output $10.
- Caches are isolated per organization and, on the Claude API, per workspace. Within the workspace they are shared,
  hence the nonces below.

## Method

**Request shape (all layouts).** The system prompt is one text block with a marker. It starts with
`[run nonce <24 hex>]`, generated freshly per (run, layout, policy, scale) sequence. The rest is `system-prompt.txt`:
reed's real fragments-variant session instructions plus the reed source at `8f98214d` as reference text, 17 KB,
6,846 tokens (6,872-6,875 with the nonce). Then one user message:
- the document blocks. Each fragment is rendered as `--- fragments/<kind>/<file> ---\n<trimmed content>`, the
  format reed's SessionStart hook uses.
- a final, never-cached text block. It holds the `reply order: ... / notes order: ...` lines and
  `User request: <prompt t>`.

The request at turn t carries the fragments as they stood after turn t-1. Turn 1 has none. `max_tokens: 1`, no
thinking parameter (the model default). The 10 requests of a sequence are sent strictly in order, back to back.
A whole sequence takes well under a minute.

**Layouts.** L1: all fragments in document order (reply by order.txt, then notes), joined into one block with a
marker at its end. L2: one block per fragment in document order. L3: one block per fragment, least-recently-changed
first, ties broken by key (`reply/...` < `notes/...` by localeCompare). This is exactly reed's `injectionOrder()`.

**Last-changed turn.** Derived by hashing raw fragment files across consecutive snapshots. It matches the
`.touch.json` saved in every snapshot exactly (0 mismatches in all 9 runs).

**Marker policies** (3 document markers + 1 system marker = 4):
- `end`: one marker after the last document block.
- `even`: after blocks round(n/3), round(2n/3) and n.
- `recency`: before the first block (in the layout's order) that last changed in the most recent turn k; before the
  first block that changed in turn k-1 or k; and at the end. For L3 these are exactly "the boundary before the
  fragments changed in the last turn / last two turns". For L2 it is the same rule applied in document order.

**Oracle.** Per request, the tokens of the longest run of leading document blocks that are byte-identical to the
previous request's blocks in the same layout. That is what a marker at every boundary would give. For L1 it is the
whole document or 0, and it was always 0.

**Token sizes.** Per block, from the `count_tokens` endpoint: count(user message with the block) - count(user message
"x") + 1, memoised by content hash (`results/tokens.json`). Sums of these estimates match the measured totals to
within 60 tokens per 10-request sequence.

**Simulator + live.** `simulate.ts` implements the documented mechanics: entries are written at markers, each marker
looks back up to 20 positions for a written entry, and the read is the furthest hit. It runs for every (arm, run,
layout, policy, scale). To keep spend low, I ran 10 sequences live (100 requests):
concept-fragments runs 1-3 x {L1/end, L2/even, L3/recency} at real size, and run 3 x L3/recency at 10x.
**Simulator and API agree on every one of the 100 requests.** Writes match exactly. Reads differ by 2 tokens per hit,
which is the block-count estimate error. Totals are in "Live measurements vs simulator" below. Numbers marked
SIMULATED are therefore mechanical consequences of the documented rules, validated, but not individually measured.

**Splitting system from document (live).** S = `cache_creation_input_tokens` of request 1, which has no document.
Document read = cache_read - S. Document written = cache_creation (S was always read from request 2 on). Document
uncached = input_tokens - estimated tail tokens. The ~4 tokens per request shown as "uncached" are the tail
estimate's error, not real document tokens: the end marker always covers the whole document.

**10x pass.** Each fragment gets a deterministic filler appended after its content: `\n\n` + lines of
`- Design log <key> r<lc>.<i>: <10-21 words>.`. The words are drawn with a PRNG seeded by sha1(run | fragment key |
turn the fragment last changed), from the fragment's own words plus a fixed schema vocabulary. The filler length is
1.3 x 9 x the fragment's character length (1.3 because the filler tokenizes denser than markdown). The filler is
therefore byte-identical while a fragment is unchanged and completely different once it changes. The
changed/unchanged pattern is identical to the real run, and document token totals come out at 10.0-10.5x. The L3 order
depends only on last-changed turn and key, so it is the same as at real size. 5 of the 10 live 10x
requests came back `stop_reason: refusal` (category reasoning_extraction, triggered by the word-salad filler). Usage
and cache accounting were still returned and matched the simulator exactly, so this does not affect the numbers.

## Edit kinds (concept-fragments, measured, real size, sums over 3-run means)

The request at turn t reuses what turn t-1 left unchanged, so "edit" means prompt t-1.

| requests | edit kind | doc tokens | L1 read | L2/even read | L2 oracle | L3/recency read | L3 oracle |
|---|---|---:|---:|---:|---:|---:|---:|
| 5, 6, 7 | whole-document: multi-tenant, rename, soft delete+audit | 22,297 | 0 | 622 (2.8%) | 847 | 0 (0%) | 456 |
| 3, 4, 8, 9, 10 | localised: payments, tags, drop tags, recurring, indexes | 42,866 | 0 | 12,128 (28%) | 16,595 | 10,659 (25%) | 13,571 |
| 2 | initial design -> first reset (whole doc new) | 3,131 | 0 | 0 | 0 | 0 | 0 |

On the whole-document turns, 69-96% of the document's tokens sit in fragments the previous turn changed. In both
block layouts the unchanged ones never form a long prefix, so nothing helps. On localised turns both block layouts
recover most of their oracle. The indexes turn (request 10) is where most of the reuse comes from: 6.4k of 12.5k
tokens are read in either layout.

Why document order does as well as LRC here: the always-changing notes fragment is already last in document order
(reply first, notes second), and new sections are usually inserted near the end. That makes document order close to
LRC already. LRC adds a cost of its own. A fragment edited in turn k jumps to the end of the order at k+1. If an
older fragment is then edited in turn k+1, the prefix breaks at that older fragment's position. The recency markers
only help when the same fragments keep changing.

## Caveats and what I did not verify

- **Real reed sessions make several API requests per reset** (2-5 per turn in the earlier experiment), and they read
  the first request's cache entries. So in practice the document writes are paid anyway, and "vs L1" (82-85% at real
  size, 83-86% at 10x) is the relevant comparison, not "vs no caching". The tool-use requests that follow append
  content after the document, so they read the end-of-document entry in every layout. I did not model those
  follow-up requests.
- The replay assumes the whole document is in the fresh session's prompt. In the real runs it was not after turn 2
  (the SessionStart hook output was persisted to a file instead; see `experiment/REPORT.md` finding 1).
- Only one live 10x sequence ($1.25). All other 10x numbers are simulated. Simulated numbers for note-votes and
  combined are never measured live.
- Requests in a sequence went back to back, so the 5-minute TTL never expired. In real use, a user who pauses more
  than 5 minutes between replies loses all document entries. LRC ordering cannot help then, and a 1-hour TTL doubles
  the write cost.
- I did not try the automatic top-level `cache_control`, the 1-hour TTL, or `max_tokens: 0` pre-warming. I did not
  try smarter policies, for example markers placed by token mass, or more document markers by dropping the system
  marker (the system prefix would still be found by lookback from the first document marker, within 20 positions).
  Concept-combined run 3 reaches 21 fragments (23 positions). The simulator enforces the 20-position lookback per
  marker. All live sequences have at most 16 positions.
- With n=3 runs per arm, the L2-vs-L3 difference (a few thousand tokens) is within run-to-run variation. In
  concept-fragments run 3, L3 beat L2 (12.8k vs 6.4k read). In runs 1-2, L2 won.
- The prices are list prices from the docs page as fetched. Batch/priority tiers were not considered.

## Files

- `lib.ts` (loading, rendering, policies, token counting, simulator), `count.ts`, `simulate.ts`, `replay.ts`, `analyze.ts`
- `system-prompt.txt` (fixed system prompt; the per-sequence nonce is prepended at request time)
- `results/live/*.json` (raw per-request usage, marker positions and nonce for each live sequence), `results/live/spend.json`
- `results/sim.json` (per-turn simulated + oracle for every arm/run/layout/policy/scale), `results/tokens.json`, `results/summary.json`, `results/tables.md`

Reproduce: `bun count.ts && bun simulate.ts && AAK=... bun replay.ts concept-fragments:1:1:L3:recency ... && bun analyze.ts`.

# Tables
## Live measurements vs simulator

| sequence | doc read live | doc read sim | doc written live | doc written sim | doc total live | doc total est | refusals |
|---|---:|---:|---:|---:|---:|---:|---:|
| concept-fragments#3 x10 L3/recency | 127,801 | 127,793 | 487,307 | 487,297 | 615,150 | 615,090 | 5 |
| concept-fragments#1 x1 L1/end | 0 | 0 | 70,294 | 70,276 | 70,336 | 70,276 | 0 |
| concept-fragments#2 x1 L1/end | 0 | 0 | 73,333 | 73,315 | 73,375 | 73,315 | 0 |
| concept-fragments#3 x1 L1/end | 0 | 0 | 61,365 | 61,347 | 61,407 | 61,347 | 0 |
| concept-fragments#1 x1 L2/even | 15,679 | 15,669 | 54,551 | 54,543 | 70,272 | 70,212 | 0 |
| concept-fragments#2 x1 L2/even | 16,131 | 16,121 | 57,132 | 57,124 | 73,305 | 73,245 | 0 |
| concept-fragments#3 x1 L2/even | 6,440 | 6,434 | 54,842 | 54,830 | 61,324 | 61,264 | 0 |
| concept-fragments#1 x1 L3/recency | 7,556 | 7,548 | 62,674 | 62,664 | 70,272 | 70,212 | 0 |
| concept-fragments#2 x1 L3/recency | 11,647 | 11,639 | 61,616 | 61,606 | 73,305 | 73,245 | 0 |
| concept-fragments#3 x1 L3/recency | 12,776 | 12,768 | 48,506 | 48,496 | 61,324 | 61,264 | 0 |

## Per turn, concept-fragments


#### L1 / end, real size, MEASURED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 6 | 0 | 0 | 6 | 0 | - |
| 2 | 1: initial design | 100% | 3,136 | 0 | 3,132 | 4 | 0 | - |
| 3 | 2: local (payments) | 53% | 5,055 | 0 | 5,051 | 4 | 0 | - |
| 4 | 3: local (tags) | 26% | 5,871 | 0 | 5,867 | 4 | 0 | - |
| 5 | 4: WHOLE (multi-tenant) | 74% | 6,463 | 0 | 6,459 | 4 | 0 | - |
| 6 | 5: WHOLE (rename) | 69% | 6,529 | 0 | 6,525 | 4 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 9,331 | 0 | 9,327 | 4 | 0 | - |
| 8 | 7: local (drop tags) | 41% | 8,373 | 0 | 8,369 | 4 | 0 | - |
| 9 | 8: local (recurring) | 60% | 11,116 | 0 | 11,112 | 4 | 0 | - |
| 10 | 9: local (indexes) | 15% | 12,491 | 0 | 12,487 | 4 | 0 | - |

#### L2 / even, real size, MEASURED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 6 | 0 | 0 | 6 | 0 | - |
| 2 | 1: initial design | 100% | 3,131 | 0 | 3,127 | 4 | 0 | - |
| 3 | 2: local (payments) | 53% | 5,049 | 2,339 | 2,706 | 4 | 2,337 | 100% |
| 4 | 3: local (tags) | 26% | 5,864 | 1,272 | 4,588 | 4 | 1,534 | 83% |
| 5 | 4: WHOLE (multi-tenant) | 74% | 6,455 | 622 | 5,829 | 4 | 621 | 100% |
| 6 | 5: WHOLE (rename) | 69% | 6,521 | 0 | 6,517 | 4 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 9,321 | 0 | 9,317 | 4 | 226 | 0% |
| 8 | 7: local (drop tags) | 41% | 8,365 | 707 | 7,654 | 4 | 1,813 | 39% |
| 9 | 8: local (recurring) | 60% | 11,107 | 1,368 | 9,734 | 4 | 1,930 | 71% |
| 10 | 9: local (indexes) | 15% | 12,481 | 6,442 | 6,034 | 4 | 8,981 | 72% |

#### L3 / recency, real size, MEASURED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 6 | 0 | 0 | 6 | 0 | - |
| 2 | 1: initial design | 100% | 3,131 | 0 | 3,127 | 4 | 0 | - |
| 3 | 2: local (payments) | 53% | 5,049 | 0 | 5,045 | 4 | 779 | 0% |
| 4 | 3: local (tags) | 26% | 5,864 | 2,374 | 3,486 | 4 | 2,923 | 81% |
| 5 | 4: WHOLE (multi-tenant) | 74% | 6,455 | 0 | 6,451 | 4 | 412 | 0% |
| 6 | 5: WHOLE (rename) | 69% | 6,521 | 0 | 6,517 | 4 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 9,321 | 0 | 9,317 | 4 | 44 | 0% |
| 8 | 7: local (drop tags) | 41% | 8,365 | 206 | 8,155 | 4 | 264 | 78% |
| 9 | 8: local (recurring) | 60% | 11,107 | 1,729 | 9,374 | 4 | 3,257 | 53% |
| 10 | 9: local (indexes) | 15% | 12,481 | 6,350 | 6,126 | 4 | 6,348 | 100% |

#### L1 / end, 10x, SIMULATED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 0 | 0 | 0 | 0 | 0 | - |
| 2 | 1: initial design | 100% | 30,943 | 0 | 30,943 | 0 | 0 | - |
| 3 | 2: local (payments) | 53% | 50,527 | 0 | 50,527 | 0 | 0 | - |
| 4 | 3: local (tags) | 26% | 58,434 | 0 | 58,434 | 0 | 0 | - |
| 5 | 4: WHOLE (multi-tenant) | 74% | 64,939 | 0 | 64,939 | 0 | 0 | - |
| 6 | 5: WHOLE (rename) | 69% | 65,697 | 0 | 65,697 | 0 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 94,746 | 0 | 94,746 | 0 | 0 | - |
| 8 | 7: local (drop tags) | 41% | 85,281 | 0 | 85,281 | 0 | 0 | - |
| 9 | 8: local (recurring) | 60% | 114,690 | 0 | 114,690 | 0 | 0 | - |
| 10 | 9: local (indexes) | 15% | 130,318 | 0 | 130,318 | 0 | 0 | - |

#### L2 / even, 10x, SIMULATED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 0 | 0 | 0 | 0 | 0 | - |
| 2 | 1: initial design | 100% | 30,938 | 0 | 30,938 | 0 | 0 | - |
| 3 | 2: local (payments) | 53% | 50,521 | 21,445 | 29,076 | 0 | 21,445 | 100% |
| 4 | 3: local (tags) | 26% | 58,426 | 11,764 | 46,662 | 0 | 14,149 | 83% |
| 5 | 4: WHOLE (multi-tenant) | 74% | 64,931 | 5,679 | 59,251 | 0 | 5,679 | 100% |
| 6 | 5: WHOLE (rename) | 69% | 65,689 | 0 | 65,689 | 0 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 94,736 | 0 | 94,736 | 0 | 2,297 | 0% |
| 8 | 7: local (drop tags) | 41% | 85,273 | 6,799 | 78,474 | 0 | 17,076 | 40% |
| 9 | 8: local (recurring) | 60% | 114,681 | 12,935 | 101,746 | 0 | 18,384 | 70% |
| 10 | 9: local (indexes) | 15% | 130,307 | 63,970 | 66,337 | 0 | 89,867 | 71% |

#### L3 / recency, 10x, SIMULATED (mean of 3 runs)

| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | (empty doc) |  | 0 | 0 | 0 | 0 | 0 | - |
| 2 | 1: initial design | 100% | 30,938 | 0 | 30,938 | 0 | 0 | - |
| 3 | 2: local (payments) | 53% | 50,521 | 0 | 50,521 | 0 | 7,060 | 0% |
| 4 | 3: local (tags) | 26% | 58,426 | 21,802 | 36,624 | 0 | 27,419 | 80% |
| 5 | 4: WHOLE (multi-tenant) | 74% | 64,931 | 0 | 64,931 | 0 | 3,801 | 0% |
| 6 | 5: WHOLE (rename) | 69% | 65,689 | 0 | 65,689 | 0 | 0 | - |
| 7 | 6: WHOLE (soft delete+audit) | 96% | 94,736 | 0 | 94,736 | 0 | 443 | 0% |
| 8 | 7: local (drop tags) | 41% | 85,273 | 2,045 | 83,228 | 0 | 2,730 | 75% |
| 9 | 8: local (recurring) | 60% | 114,681 | 17,124 | 97,557 | 0 | 31,778 | 54% |
| 10 | 9: local (indexes) | 15% | 130,307 | 63,230 | 67,077 | 0 | 63,230 | 100% |

## Totals


#### concept-fragments, real size, MEASURED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 68,373 | 0 | 68,331 | 42 | 0 | 61,848 | 6,872 | $0.1709 | 125.0% | 100.0% | $0.1965 | 71.1% |
| L2/even | 68,300 | 12,750 | 55,508 | 42 | 17,442 | 61,830 | 6,870 | $0.1401 | 102.6% | 82.0% | $0.1657 | 60.0% |
| L3/recency | 68,300 | 10,660 | 57,599 | 42 | 14,028 | 61,845 | 6,872 | $0.1451 | 106.3% | 84.9% | $0.1707 | 61.8% |

#### concept-fragments, real size, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 68,313 | 0 | 68,313 | 0 | 0 | 61,614 | 6,846 | $0.1708 | 125.0% | 100.0% | $0.1963 | 71.2% |
| L2/end | 68,240 | 0 | 68,240 | 0 | 17,442 | 61,614 | 6,846 | $0.1706 | 125.0% | 99.9% | $0.1961 | 71.1% |
| L2/even | 68,240 | 12,741 | 55,499 | 0 | 17,442 | 61,614 | 6,846 | $0.1400 | 102.6% | 82.0% | $0.1655 | 60.1% |
| L2/recency | 68,240 | 2,795 | 65,446 | 0 | 17,442 | 61,614 | 6,846 | $0.1639 | 120.1% | 96.0% | $0.1894 | 68.7% |
| L3/end | 68,240 | 3,262 | 64,979 | 0 | 14,028 | 61,614 | 6,846 | $0.1628 | 119.3% | 95.3% | $0.1883 | 68.3% |
| L3/even | 68,240 | 10,541 | 57,700 | 0 | 14,028 | 61,614 | 6,846 | $0.1453 | 106.5% | 85.1% | $0.1708 | 62.0% |
| L3/recency | 68,240 | 10,652 | 57,589 | 0 | 14,028 | 61,614 | 6,846 | $0.1450 | 106.3% | 84.9% | $0.1705 | 61.9% |

#### concept-fragments, 10x, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 695,575 | 0 | 695,575 | 0 | 0 | 61,614 | 6,846 | $1.7389 | 125.0% | 100.0% | $1.7644 | 115.3% |
| L2/end | 695,502 | 0 | 695,502 | 0 | 168,897 | 61,614 | 6,846 | $1.7388 | 125.0% | 100.0% | $1.7643 | 115.3% |
| L2/even | 695,502 | 122,592 | 572,910 | 0 | 168,897 | 61,614 | 6,846 | $1.4445 | 103.8% | 83.1% | $1.4700 | 96.1% |
| L2/recency | 695,502 | 26,779 | 668,723 | 0 | 168,897 | 61,614 | 6,846 | $1.6745 | 120.4% | 96.3% | $1.7000 | 111.1% |
| L3/end | 695,502 | 33,274 | 662,228 | 0 | 136,460 | 61,614 | 6,846 | $1.6589 | 119.3% | 95.4% | $1.6844 | 110.1% |
| L3/even | 695,502 | 102,199 | 593,304 | 0 | 136,460 | 61,614 | 6,846 | $1.4935 | 107.4% | 85.9% | $1.5190 | 99.3% |
| L3/recency | 695,502 | 104,201 | 591,301 | 0 | 136,460 | 61,614 | 6,846 | $1.4887 | 107.0% | 85.6% | $1.5142 | 99.0% |

#### concept-note-votes, real size, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 59,749 | 0 | 59,749 | 0 | 0 | 61,614 | 6,846 | $0.1494 | 125.0% | 100.0% | $0.1749 | 67.6% |
| L2/end | 59,679 | 0 | 59,679 | 0 | 7,831 | 61,614 | 6,846 | $0.1492 | 125.0% | 99.9% | $0.1747 | 67.6% |
| L2/even | 59,679 | 6,393 | 53,286 | 0 | 7,831 | 61,614 | 6,846 | $0.1339 | 112.1% | 89.6% | $0.1594 | 61.6% |
| L2/recency | 59,679 | 0 | 59,679 | 0 | 7,831 | 61,614 | 6,846 | $0.1492 | 125.0% | 99.9% | $0.1747 | 67.6% |
| L3/end | 59,679 | 3,256 | 56,423 | 0 | 10,560 | 61,614 | 6,846 | $0.1414 | 118.5% | 94.7% | $0.1669 | 64.6% |
| L3/even | 59,679 | 6,925 | 52,754 | 0 | 10,560 | 61,614 | 6,846 | $0.1326 | 111.1% | 88.8% | $0.1581 | 61.2% |
| L3/recency | 59,679 | 10,314 | 49,365 | 0 | 10,560 | 61,614 | 6,846 | $0.1244 | 104.3% | 83.3% | $0.1499 | 58.0% |

#### concept-note-votes, 10x, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 621,796 | 0 | 621,796 | 0 | 0 | 61,614 | 6,846 | $1.5545 | 125.0% | 100.0% | $1.5800 | 114.3% |
| L2/end | 621,726 | 0 | 621,726 | 0 | 78,887 | 61,614 | 6,846 | $1.5543 | 125.0% | 100.0% | $1.5798 | 114.3% |
| L2/even | 621,726 | 64,403 | 557,324 | 0 | 78,887 | 61,614 | 6,846 | $1.3997 | 112.6% | 90.0% | $1.4253 | 103.1% |
| L2/recency | 621,726 | 0 | 621,726 | 0 | 78,887 | 61,614 | 6,846 | $1.5543 | 125.0% | 100.0% | $1.5798 | 114.3% |
| L3/end | 621,726 | 34,356 | 587,370 | 0 | 105,160 | 61,614 | 6,846 | $1.4719 | 118.4% | 94.7% | $1.4974 | 108.3% |
| L3/even | 621,726 | 70,181 | 551,545 | 0 | 105,160 | 61,614 | 6,846 | $1.3859 | 111.5% | 89.2% | $1.4114 | 102.1% |
| L3/recency | 621,726 | 102,850 | 518,876 | 0 | 105,160 | 61,614 | 6,846 | $1.3075 | 105.1% | 84.1% | $1.3330 | 96.4% |

#### concept-combined, real size, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 73,753 | 0 | 73,753 | 0 | 0 | 61,614 | 6,846 | $0.1844 | 125.0% | 100.0% | $0.2101 | 73.2% |
| L2/end | 73,664 | 0 | 73,664 | 0 | 11,062 | 61,614 | 6,846 | $0.1842 | 125.0% | 99.9% | $0.2099 | 73.2% |
| L2/even | 73,664 | 5,452 | 68,212 | 0 | 11,062 | 61,614 | 6,846 | $0.1711 | 116.1% | 92.8% | $0.1968 | 68.6% |
| L2/recency | 73,664 | 493 | 73,171 | 0 | 11,062 | 61,614 | 6,846 | $0.1830 | 124.2% | 99.2% | $0.2087 | 72.8% |
| L3/end | 73,664 | 8,373 | 65,291 | 0 | 14,274 | 61,614 | 6,846 | $0.1641 | 111.4% | 89.0% | $0.1898 | 66.2% |
| L3/even | 73,664 | 11,306 | 62,358 | 0 | 14,274 | 61,614 | 6,846 | $0.1570 | 106.6% | 85.2% | $0.1828 | 63.7% |
| L3/recency | 73,664 | 11,211 | 62,453 | 0 | 14,274 | 61,614 | 6,846 | $0.1573 | 106.7% | 85.3% | $0.1830 | 63.8% |

#### concept-combined, 10x, SIMULATED - totals over 10 turns, mean of 3 runs

| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| L1/end | 754,528 | 0 | 754,528 | 0 | 0 | 61,614 | 6,846 | $1.8863 | 125.0% | 100.0% | $1.9121 | 116.0% |
| L2/end | 754,439 | 0 | 754,439 | 0 | 110,994 | 61,614 | 6,846 | $1.8861 | 125.0% | 100.0% | $1.9118 | 116.0% |
| L2/even | 754,439 | 52,859 | 701,580 | 0 | 110,994 | 61,614 | 6,846 | $1.7592 | 116.6% | 93.3% | $1.7850 | 108.3% |
| L2/recency | 754,439 | 4,733 | 749,707 | 0 | 110,994 | 61,614 | 6,846 | $1.8747 | 124.2% | 99.4% | $1.9005 | 115.3% |
| L3/end | 754,439 | 87,719 | 666,720 | 0 | 143,878 | 61,614 | 6,846 | $1.6756 | 111.0% | 88.8% | $1.7013 | 103.2% |
| L3/even | 754,439 | 115,544 | 638,896 | 0 | 143,878 | 61,614 | 6,846 | $1.6088 | 106.6% | 85.3% | $1.6345 | 99.2% |
| L3/recency | 754,439 | 114,974 | 639,466 | 0 | 143,878 | 61,614 | 6,846 | $1.6102 | 106.7% | 85.4% | $1.6359 | 99.3% |

## Per run, measured, real size (doc tokens read / written per turn)

| run | layout | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | t9 | t10 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | L1/end | 0/0 | 0/3149 | 0/5421 | 0/6094 | 0/6322 | 0/6383 | 0/9141 | 0/8333 | 0/12052 | 0/13399 |
| 1 | L2/even | 0/0 | 0/3144 | 2335/3080 | 1238/4849 | 1866/4449 | 0/6376 | 0/9133 | 0/8326 | 1984/10060 | 8256/5134 |
| 1 | L3/recency | 0/0 | 0/3144 | 0/5415 | 2335/3752 | 0/6315 | 0/6376 | 0/9133 | 210/8116 | 210/11834 | 4801/8589 |
| 2 | L1/end | 0/0 | 0/3387 | 0/5128 | 0/6026 | 0/7290 | 0/7369 | 0/10252 | 0/9241 | 0/11486 | 0/13154 |
| 2 | L2/even | 0/0 | 0/3382 | 2447/2675 | 975/5044 | 0/7282 | 0/7361 | 0/10243 | 2121/7112 | 2121/9356 | 8467/4677 |
| 2 | L3/recency | 0/0 | 0/3382 | 0/5122 | 2447/3572 | 0/7282 | 0/7361 | 0/10243 | 274/8959 | 4463/7014 | 4463/8681 |
| 3 | L1/end | 0/0 | 0/2861 | 0/4604 | 0/5482 | 0/5766 | 0/5824 | 0/8587 | 0/7534 | 0/9798 | 0/10909 |
| 3 | L2/even | 0/0 | 0/2856 | 2234/2363 | 1602/3871 | 0/5757 | 0/5815 | 0/8576 | 0/7525 | 0/9787 | 2604/8292 |
| 3 | L3/recency | 0/0 | 0/2856 | 0/4597 | 2340/3133 | 0/5757 | 0/5815 | 0/8576 | 135/7390 | 514/9273 | 9787/1109 |

## Per run, oracle (doc tokens of longest unchanged block prefix vs previous request), real size

| run | layout | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | t9 | t10 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | L2 | 0 | 0 | 2333 | 1236 | 1864 | 0 | 208 | 1408 | 2726 | 10400 |
| 1 | L3 | 0 | 0 | 0 | 2333 | 1236 | 0 | 0 | 208 | 4799 | 4799 |
| 2 | L2 | 0 | 0 | 2445 | 1766 | 0 | 0 | 272 | 2119 | 2865 | 8465 |
| 2 | L3 | 0 | 0 | 0 | 2445 | 0 | 0 | 0 | 272 | 4461 | 4461 |
| 3 | L2 | 0 | 0 | 2232 | 1600 | 0 | 0 | 199 | 1911 | 199 | 8077 |
| 3 | L3 | 0 | 0 | 2338 | 3990 | 0 | 0 | 133 | 313 | 512 | 9785 |
