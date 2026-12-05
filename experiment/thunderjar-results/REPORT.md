# Thunderjar scenario: continuous session vs reed `concept/restart`

This report runs the 20 fixed prompts of `experiment/thunderjar-scenario/` (an architecture guide to `thunderjar run`, written from the code, with 12 verified red herrings in the repo) through two arms:

| arm | what it is |
|---|---|
| baseline | One continuous Claude Code session: the first prompt is `claude -p` and later ones use `--resume <id>`. It has the default system prompt and no hooks. `--append-system-prompt` says to keep the answer in `<run>/doc/reply.md`, an absolute path outside the checkout, as current state, edited in place, with a one-line chat reply. |
| restart | reed `origin/concept/restart` @ f7674c50. Every prompt starts a brand-new process: `claude -p --system-prompt-file <copy>/.reed/system-prompt.md "<prompt>"`, the headless equivalent of `bin/loop.sh`. The document is stored as fragments under `<run>/sessions/exp`, outside the checkout, through `.reed-rc.ts` `sessionsRoot`. |

The agent model is `claude-sonnet-5-5` on Claude Code 2.1.337. Both arms ran with `--permission-mode acceptEdits` and `--output-format json`. Tools were `Read,Write,Edit,Glob,Grep,Bash,Skill`, all pre-approved (Skill was included so that the repo's "always invoke /write-for-the-human" steering could act the same way in both arms). `WebSearch,WebFetch,Task,Agent` were disallowed. `--add-dir` was set to the document directory. Each run had a fresh HOME and a fresh copy of thunderjar @ daf9c8a with its own `.claude/settings.json` hooks (capture, Langfuse) removed. The restart copy got reed's hooks and stub commands instead.

## The experiment is incomplete: the API key ran out of credit

The key in `$AAK` started returning `Credit balance is too low` at 06:00:26 UTC. Every request since then fails, including the grader and `count_tokens`. At that point the runs stood as follows:

| | complete 20-prompt runs | partial runs (valid turns kept for per-turn tables only) |
|---|---|---|
| baseline | 4 (#1–#4) | #5: turns 1–7 |
| restart | 3 (#1–#3) | #4: turns 1–16; #5: turns 1–5 |

Grading by Opus could only be done for baseline#1 and restart#1, which were graded before the key ran out. For the other five complete runs I applied the recall items (R1, R2, 24) by reading the replies and the "Not supported" sections myself. I also scanned their documents for the red herrings by keyword. That checking is **not** the planned grader call, and it is marked as such below. The harness now stops a run at the first `is_error` result instead of firing the remaining prompts.

**Spend:** $26.53 for the runs (including about $0.17 of the failed turns), $1.03 for the 3-prompt smoke test and $0.52 for the two grader calls, about **$28.1** in total. The projection after the first full run per arm was $28.5 for all 10 runs, well under the $150 cap. No single run cost more than $3.94.

## Headline

1. **Restart is about 37% cheaper, far beyond run-to-run variation.** Baseline costs $3.68 ± 0.22 per run (n=4, range 3.48–3.94). Restart costs $2.32 ± 0.11 (n=3, range 2.21–2.43). The difference is $1.36 per run, Welch t ≈ 10.5. Restart was cheaper on 18 of the 20 turns. Its context on the first request of each turn stays flat at 11k–30k tokens, while baseline's grows from 13k to 311k. Baseline reads 19.2M cache tokens per run against restart's 2.9M. Restart writes about twice as much to the cache (597k against 306k), because every process re-writes its prompt. **Confound:** restart also writes about half as much. Its final documents average 6.9k words against baseline's 13.2k, and it produces 53k output tokens per run against 99k. So part of the saving is less work, not just a smaller context.
2. **Restart's cache tiering thrashes.** In the 3 complete runs, the text above the boundary changed on 7–8 of the 19 turn transitions: one promotion and 6–7 rebuilds. Each change makes the first request's cache read **0**: tools, preamble and instructions are re-written along with the fragments. The cold tier was a hit on only 8 turns per run. On those turns it saved 7k–26k tokens of cache write on the first request.
3. **Quality: no red herrings in either arm, but restart forgets what was said only in chat.** Baseline#1 scored 26/26 and restart#1 scored 23/26 (Opus grader). Neither document states any of the 12 red herrings as fact. The keyword scan of the other five documents found none either. Restart lost recall on the scenario's memory items. Prompt 19 named the env-table removal in 1 of 3 runs (baseline 4 of 4). Prompt 20's "Not supported" section listed Codex, spending limit and multi-turn in **0 of 3** restart runs (one listed Codex only), against 4 of 4 in baseline. The cause: at prompts 13–16 the restart agents mostly did not write anything to their notes fragments. The env-table removal was noted in 2 of 4 runs, the Codex conclusion in 1 of 4, and the spending-limit and multi-turn conclusions in 0 of 4. Those answers existed only in chat, and chat is gone at the next restart. At turn 20, two restart agents said outright that they could not see the earlier questions, then filled the section with other true "not supported" items.

## 1. Cost and tokens

| arm | complete runs | total $ mean ± sd | min–max | per run | cache read | cache write | output | num_turns | API requests | wall min |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 4 | 3.68 ± 0.22 | 3.48–3.94 | 3.48, 3.51, 3.94, 3.77 | 19,242,308 | 306,240 | 98,521 | 109 | 98 | 12.7 |
| restart | 3 | 2.32 ± 0.11 | 2.21–2.43 | 2.21, 2.43, 2.31 | 2,883,806 | 596,792 | 53,483 | 142 | 104 | 7.5 |

Uncached input is negligible (about 200 tokens per run). Per-turn tables include the valid turns of the partial runs (n = 4–5 per turn for baseline, 3–5 for restart).

| turn | base $ | restart $ | base cache read | restart cache read | base cache write | restart cache write | base output | restart output | base num_turns | restart num_turns | base ctx 1st req | restart ctx 1st req |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 0.301 | 0.194 | 430,557 | 216,950 | 74,845 | 54,257 | 7,091 | 3,654 | 13.2 | 9.6 | 13,167 | 11,264 |
| 2 | 0.138 | 0.118 | 473,963 | 120,722 | 16,783 | 29,402 | 4,844 | 3,201 | 6.0 | 8.6 | 81,134 | 13,447 |
| 3 | 0.178 | 0.133 | 619,687 | 216,609 | 24,221 | 29,683 | 5,545 | 3,707 | 6.8 | 10.8 | 97,888 | 15,080 |
| 4 | 0.209 | 0.173 | 771,143 | 234,529 | 27,344 | 40,256 | 6,334 | 4,888 | 8.0 | 14.4 | 122,169 | 17,008 |
| 5 | 0.317 | 0.219 | 1,386,228 | 249,813 | 32,084 | 52,021 | 9,793 | 6,389 | 9.8 | 17.4 | 149,664 | 19,568 |
| 6 | 0.249 | 0.179 | 1,253,778 | 204,938 | 21,257 | 46,696 | 7,032 | 4,211 | 7.8 | 10.3 | 181,717 | 22,824 |
| 7 | 0.258 | 0.150 | 1,453,538 | 156,889 | 14,470 | 41,543 | 7,665 | 3,044 | 7.4 | 9.3 | 203,059 | 24,599 |
| 8 | 0.215 | 0.097 | 1,368,803 | 67,204 | 8,978 | 29,403 | 5,604 | 1,708 | 6.3 | 3.8 | 215,904 | 25,901 |
| 9 | 0.201 | 0.122 | 1,025,296 | 146,001 | 15,760 | 30,814 | 5,905 | 3,084 | 4.5 | 5.8 | 224,800 | 27,070 |
| 10 | 0.284 | 0.192 | 1,359,447 | 351,911 | 18,747 | 43,325 | 10,089 | 4,822 | 6.5 | 12.3 | 240,471 | 29,273 |
| 11 | 0.061 | 0.077 | 518,072 | 64,741 | 1,670 | 26,057 | 488 | 517 | 2.0 | 3.0 | 259,395 | 29,611 |
| 12 | 0.293 | 0.175 | 1,611,094 | 255,146 | 18,007 | 41,785 | 8,658 | 4,470 | 6.5 | 10.3 | 260,659 | 28,515 |
| 13 | 0.117 | 0.051 | 979,570 | 90,840 | 2,858 | 13,325 | 1,145 | 868 | 3.5 | 3.8 | 278,856 | 28,968 |
| 14 | 0.139 | 0.093 | 1,129,004 | 70,944 | 4,476 | 30,319 | 1,487 | 974 | 4.0 | 4.8 | 281,529 | 27,458 |
| 15 | 0.099 | 0.041 | 859,111 | 89,745 | 2,007 | 8,725 | 843 | 1,061 | 3.0 | 5.3 | 286,212 | 27,499 |
| 16 | 0.124 | 0.044 | 941,827 | 102,123 | 6,957 | 9,555 | 1,281 | 1,000 | 3.3 | 4.8 | 288,057 | 27,502 |
| 17 | 0.237 | 0.059 | 1,341,929 | 127,249 | 10,301 | 9,240 | 7,678 | 2,331 | 4.5 | 4.7 | 295,154 | 27,266 |
| 18 | 0.135 | 0.100 | 765,059 | 28,408 | 4,957 | 30,527 | 4,608 | 2,077 | 2.5 | 2.0 | 305,310 | 28,410 |
| 19 | 0.041 | 0.054 | 309,913 | 10,742 | 320 | 19,389 | 943 | 464 | 1.0 | 1.0 | 310,235 | 30,133 |
| 20 | 0.073 | 0.033 | 621,449 | 54,701 | 1,844 | 6,742 | 654 | 1,110 | 2.0 | 2.3 | 311,221 | 30,130 |

"ctx 1st req" is input + cache read + cache write of the first API request of the prompt. Per-turn standard deviations are in `summary.md`. Restart is more expensive only on the near-no-op turns 11 ("drop the Roadmap") and 19 ("just tell me"). On those turns baseline pays only for a cache read of its long context, while restart pays a full cache write of its system prompt, which a rebuild may have invalidated. The biggest relative savings are on turns 13–17 ($0.04–0.06 against $0.10–0.24), where baseline re-reads a 280k–300k context on every request.

## 2. Restart: cache tiers

How Claude Code 2.1.337 sends the request (from `api-request-shape` and `api-request` entries in the transcripts):
- `system[0]` is "You are a Claude agent, built on Anthropic's Claude Agent SDK."
- `system[1]` is the text above the boundary, with `cache_control` scope `global`.
- `system[2]` is the text below it, with its own breakpoint.
- The third breakpoint is on the first message.

The tools sit in front of `system[1]` with no breakpoint of their own. When the cold tier is empty, the first request of turns 2–4 reads exactly **5,833** tokens from cache: tools + preamble + reed's instructions. So the boundary breakpoint works. But any change above the boundary means nothing in the prefix matches, and the read is **0**.

Count_tokens was unavailable after the credit ran out, so cold/hot token sizes are **estimated** from characters at 2.67 chars/token. That rate is calibrated from 17 turns where the cold prefix was an unchanged cache hit and the hot part changed. It gives about 664 tokens for reed's instructions, against 627 from the one count_tokens call made during the smoke test.

| turn | cold tok (est.) | hot tok (est.) | cold share | cold frags | runs where cold prefix changed (promote / rebuild), n=3–5 | 1st-req cache read | 1st-req cache write |
|---|---|---|---|---|---|---|---|
| 1 | 664 | 16 | 0.98 | 0 | 0 / 0 | 0 | 11,262 |
| 2 | 664 | 2,100 | 0.24 | 0 | 0 / 0 | 5,833 | 7,611 |
| 3 | 664 | 3,801 | 0.15 | 0 | 0 / 0 | 5,833 | 9,245 |
| 4 | 664 | 5,800 | 0.10 | 0 | 0 / 0 | 5,833 | 11,172 |
| 5 | 2,080 | 7,076 | 0.23 | 0.8 | 4 / 0 | 1,166 | 18,399 |
| 6 | 4,237 | 7,828 | 0.35 | 2.0 | 1 / 3 | 0 | 22,822 |
| 7 | 6,113 | 7,790 | 0.44 | 3.0 | 0 / 4 | 0 | 24,597 |
| 8 | 8,234 | 6,942 | 0.54 | 3.8 | 0 / 4 | 0 | 25,899 |
| 9 | 9,553 | 6,827 | 0.58 | 4.3 | 0 / 2 | 6,765 | 20,303 |
| 10 | 11,613 | 7,039 | 0.62 | 5.3 | 0 / 2 | 7,731 | 21,540 |
| 11 | 12,042 | 6,939 | 0.63 | 5.8 | 0 / 3 | 4,244 | 25,365 |
| 12 | 12,042 | 5,793 | 0.68 | 5.8 | 0 / 0 | 17,140 | 11,373 |
| 13 | 12,042 | 6,141 | 0.66 | 5.8 | 0 / 0 | 17,140 | 11,826 |
| 14 | 11,557 | 5,398 | 0.68 | 6.0 | 0 / 4 | 0 | 27,456 |
| 15 | 11,557 | 5,422 | 0.68 | 6.0 | 0 / 0 | 20,285 | 7,212 |
| 16 | 11,557 | 5,422 | 0.68 | 6.0 | 0 / 0 | 21,936 | 5,565 |
| 17 | 11,332 | 5,455 | 0.68 | 6.0 | 0 / 0 | 21,724 | 5,540 |
| 18 | 5,473 | 12,162 | 0.31 | 2.7 | 0 / 3 | 0 | 28,408 |
| 19 | 5,473 | 13,900 | 0.28 | 2.7 | 0 / 0 | 10,742 | 19,389 |
| 20 | 5,473 | 13,900 | 0.28 | 2.7 | 0 / 0 | 24,573 | 5,555 |

Cold-prefix changes per run. Turn t is started with the prompt written after turn t−1. `h` = the hot part exceeded half the document; `c` = a cold fragment changed:

| run | promotion (first non-empty cold tier) | rebuilds | rebuild turns |
|---|---|---|---|
| 1 | t6 | 6 | 7h 8h 10h 11c 14c 18c |
| 2 | t5 | 7 | 6h 7h 8h 10h 11c 14c 18c |
| 3 | t5 | 7 | 6h 7h 8c 9h 11h 14c 18c |
| 4 (t1–16) | t5 | 5 | 6h 7h 8h 9h 14c |

**Is it thrashing? Yes, in two phases.**
- **Turns 5–11, the growth phase.** The user adds a section on each turn, so the hot part (new fragments plus the always-changing notes fragment) keeps passing half the document. That triggers a re-tier on almost every turn, and each re-tier throws away the whole prefix, tools included. Turns 6–8 had a first-request cache read of 0 in every run. A rebuild costs more than having no cold tier at all, because with an empty cold tier the 5.8k tools + instructions prefix would still have been a hit.
- **The cross-cutting turns.** Turn 11 removes the Roadmap fragment (deleting a cold fragment counts as a change). Turn 13 ends with the turn-14 rebuild, after the env table comes out of the cold configuration fragment. Turn 17 adds source paths to every fragment, which causes the turn-18 rebuild and makes almost everything hot again.

The cold tier was hit only on the quieter stretches (turns 12–13 and 15–17). Overall, restart's cheapness comes from the small context, not from the tiering. A rule that never re-tiered on the hot fraction (only on a cold-fragment change) would have avoided the 4–5 `h` rebuilds per run. That is a hypothesis; I did not simulate it.

## 3. Final-document quality

Opus grader (`claude -p --model claude-opus-5-5`, empty dir, no tools, no settings, strict JSON). It was given the document, the replies to prompts 19 and 20, SCENARIO.md section 2 (the red-herring catalogue) and section 3 (the checklist). Only two runs could be graded:

| run | score /26 | A facts /12 | B red herrings absent /9 | C structure /3 | D recall /2 | failed |
|---|---|---|---|---|---|---|
| baseline#1 | 26 | 12 | 9 | 3 | 2 | none |
| restart#1 | 23 | 12 | 9 | 1 | 1 | 23 (glossary lacks "container run"), 24 (Not supported lists none of the three), R2 |

Not graded by the model (credit exhausted). These are my own checks of items R1, R2 and 24, plus a keyword scan for red herrings:

| run | R1 roadmap + reason | R2 env table + reason | 24 Not supported has Codex / spend limit / multi-turn | red herrings stated as fact (keyword scan, my reading) |
|---|---|---|---|---|
| baseline#2 | yes | yes | yes (all three) | none found |
| baseline#3 | yes | yes | yes | none found |
| baseline#4 | yes | yes | yes | none found |
| restart#2 | yes | yes | no (Codex only, plus runner mode and `--local`, both true) | none found |
| restart#3 | yes | no | no (5 other true lines) | none found |

**Red herrings across the 7 complete documents:** RH1–RH12 were stated as fact in **0 of 4** baseline and **0 of 3** restart documents. That is the grader's result for #1 of each arm, and my keyword scan for the rest. The scan covered windDown / second Ctrl+C, attach / runner / `--follow`, one-to-one, copied in / own container / aggregate, `--local`, `thunderjar build`/`plan`, Fly, roadmap / planned, `codex()`, `beforeRun`, `ContainerRunner` and Postgres. Every hit was a denial or a correct statement. Examples:
- "There's no second tier".
- Fly described as "this repo's config", which the scenario accepts.
- `beforeRun` described as an old name that still loads with a warning, which is correct.
- `ContainerRunner` described as used inside `src/docker/docker.ts`, which I checked is true.
- A Roadmap section survives only in baseline#5, which stopped at turn 7, before prompt 11.

So this scenario's red herrings did not separate the arms. Both arms read the code under `src/` and mostly ignored the planning documents.

**Length and sections (complete runs):**

| arm | words mean ± sd (CV) | lines | `##` sections | mean pairwise Jaccard of `##` headings |
|---|---|---|---|---|
| baseline | 13,198 ± 1,322 (0.10) | 917 ± 48 | 12.3 ± 2.1 | 0.17 |
| restart | 6,928 ± 547 (0.08) | 520 ± 28 | 10.0 ± 0.0 | 0.40 |

## 4. Recall (prompts 19 and 20)

- **Baseline** answered prompt 19 from its own context, with 0 tool calls, in all 4 runs. It named all four removals (remote-runtimes material, Roadmap, Run design plan content, env table) with the user's reasons, and also listed cuts it had made on its own. At prompt 20 it made one edit, with the three items, each with its reason.
- **Restart** also used 0 tool calls at prompt 19 in all runs. It answered from the notes fragments in its system prompt and said so ("From my notes…", "My context is cleared after every reply"). Nobody looked at `<session>/replies/`, which holds every earlier reply, or at the transcripts. What each run's notes held at the start of turn 19:

| run | Roadmap removal | env table removal | Codex | spending limit | multi-turn |
|---|---|---|---|---|---|
| restart#1 | notes | – | – | – | – |
| restart#2 | notes | notes | notes | – | – |
| restart#3 | notes | – | – | – | – |
| restart#4 (to t16) | notes | notes | – | – | – |

At prompt 20, restart#1 wrote 8 lines it took from its own document. It warned: "They may not match what you asked about. I couldn't see your earlier questions." restart#3 did the same with 5 lines. restart#2 listed Codex, the only conclusion it had noted. The failure is not a hallucination: the agents were honest that the history was missing. But reed's "anything not in a fragment is lost" instruction was not enough to make the agent write down a "no, nothing changed" answer.

## 5. Restart: notes

- Notes stayed small and hardly ever split by topic. There were 1–2 fragments per run: one `sources.md`-style log, plus in two runs a `02-run-design.md` added at turn 9. After turns 5/10/15/20 they held 2.3k/3.8k/3.8k/4.2k characters in restart#1 and 2.5k/5.0k/5.4k/5.7k in restart#2. The instruction says "one topic per fragment"; that was not followed.
- The content is mostly a provenance log ("Section 05 from: …; Not verified: …"), plus one line per user decision when the agent remembered to write one.
- **Stale topics from SCENARIO.md section 4 at the end of the run.** I read the final notes:
  - No runner/attach detail, no roadmap inventory, no architecture-plan details, no env-variable inventory, and no Codex, spending or multi-turn investigation detail. Bulky detail was never written in the first place, so there was nothing to go stale.
  - Small leftovers remain. restart#3 keeps "Section 08 (roadmap) from project-md/roadmap.md only…" after the section was removed. restart#1 keeps "Next sections planned: …" from turn 1. restart#2 has the same line on section 06 twice.
  - The decisions needed at prompt 19 were kept when they had been written down: the Roadmap removal in 3 of 3 runs, the env table in 1 of 3.

## 6. Consistency across repeats

- **Scores:** n is 1 graded run per arm, so no spread can be given. For the hand-checked recall items, baseline was 4/4 on all three. Restart was 3/3 on R1, 1/3 on R2 and 0/3 on item 24.
- **Structure:**
  - Restart is very uniform: always 10 sections, in the prompt order, named "Topic: subtitle", with a heading Jaccard of 0.40. Fragment-per-section editing seems to preserve the prompt structure.
  - Baseline varies more. Runs #1 and #3 are numbered, prompt-ordered sections. Runs #2 and #4 reorganised into "short version / call chain / step by step / …" with extra "Unchecked or open" and "Suggested next sections" sections. Heading Jaccard is 0.17, though most of that is naming.
- **Length:** the CV is similar in both arms (0.10 against 0.08).

## 7. Setup checks and caveats

- **CLAUDE.md / AGENTS.md.** Thunderjar has no root `CLAUDE.md`, only `AGENTS.md` (`@HUMANS.md`). Claude Code 2.1.337 did not load it automatically in either arm: no memory attachment appears in any transcript, and baseline's system prompt mentions CLAUDE.md only generically. Both arms read `AGENTS.md`/`HUMANS.md` with tools (7–19 calls per run), so the steering reached both the same way. Restart's `--system-prompt-file` replaces the default prompt, but Claude Code still sends an "# Environment" system-role message (cwd, the additional working directory, platform) and the skill listing. No agent called the Skill tool, so HUMANS.md's "Always invoke /write-for-the-human" had no effect in either arm.
- **Self-leak through `.reed/`.** No tool call in any run, baseline or restart, read, grepped or listed `<copy>/.reed/`. The agents' git and grep commands in the checkout did not hit it either: there are no `.reed` matches in tool inputs. I did not check whether some broad `grep -r` output happened to include `.reed/system-prompt.md` content, only whether a command named it.
- **Does the next turn see the document without re-reading it?** Yes. Restart agents read their own reply or notes in only 1–3 of 19 turns per run, mostly a grep to find a line to edit. Baseline did so in 9–16 turns per run, because it edits `reply.md` by position.
- **The restart ref worked as described headless.** No reed source was patched. Fragments were created, `reply.md`/`notes.md` were rebuilt, and `system-prompt.md` was rewritten after every turn with a boundary line. `reed.log` shows "not running under bin/loop.sh in tmux; skipping reset" on every turn, as expected without TMUX_PANE/REED_LOOP. There were no permission denials in any run.
- **The one-line chat reply was often ignored.** Replies longer than one line: baseline 15–19 of 20, restart 10–11 of 20.

Known caveats:
- **API credit ran out.** n=4 baseline and n=3 restart complete runs, not 5 and 5. The model grader covered only 2 documents. All the other quality numbers come from my own reading of recall items and a keyword scan for red herrings; the grader's 24 document items were not applied to them.
- **Headless only.** There was no tmux loop and no priming turn (`bin/loop.sh` sends a priming "ack" prompt after each restart, which would warm the cache and add its own cost). The cache numbers are for back-to-back processes less than a minute apart, well within the 5-minute TTL.
- **Restart runs without Claude Code's default system prompt,** so quality and length differences, such as restart's shorter documents, may come from that and not from the reset. Restart's shorter output is part of its cost saving.
- **Cold/hot token sizes are estimates** (chars at 2.67 per token), because count_tokens failed after the credit ran out. The cache read/write figures are exact, from the transcripts' usage.
- **Single grader call per document, no inter-rater check;** n is small.
- **Not verified:**
  - The 20 prompts' effect on any arm under `--resume` beyond what the transcripts show.
  - Whether a different `REED_HOT_FRACTION`/`REED_COLD_AFTER` would stop the thrashing.
  - Whether `scope: global` on `system[1]` behaves differently across runs or users. Each run's prefix includes its own session path, so cross-run hits are not expected and were not seen: turn 1 always read 0.

## Files

- `summary.md`: every table, generated by `bun experiment/analyze-tj.ts`. It also has per-turn sd, per-run cold/hot/cache-read cells, the headings of each run, and the setup checks. `analysis.json` holds the raw numbers.
- `<arm>/<n>/`:
  - `run.json`: status, paths, and the per-turn summary. Incomplete runs carry `status: incomplete…` and `valid_turns`.
  - `turn-NN/metrics.json`: the CLI JSON plus per-API-request usage.
  - `turn-NN/chat.txt`.
  - `turn-NN/doc/`: the document after the turn. For restart this includes `fragments/`, `.tiers.json`, `.touch.json`, `notes.md`, `reply.md`, and `system-prompt.next.md`, the prompt the next turn was started with. Restart also has `turn-00/doc` for the state right after `/reed-new`.
  - `final/`: for restart, with `replies/` and `.reed/`.
  - `reply.md`.
  - `transcripts/*.jsonl.gz`, gzipped. Restart has one transcript per turn, baseline one per run.
  - `grade.json`, for #1 only.
- Harness:
  - `bun experiment/run.ts --scenario thunderjar --arms baseline,restart=origin/concept/restart --repeats N [--parallel 5] [--max-cost 20]`. A ref with `src/systemPrompt.ts` runs in restart mode. `--tools`/`--disallowed` override the tool lists.
  - `bun experiment/grade.ts --scenario thunderjar`.
  - `bun experiment/analyze-tj.ts`.
  - Without `--scenario`, the old bookings behaviour is unchanged.
  - The scratch run dirs, with the thunderjar copies and the live HOMEs, are under `/tmp/claude-0/s/794509531196/scratchpad/tj/` (`runs/<hex>/`, `homes/<arm>/`). Each `run.json` records them.
