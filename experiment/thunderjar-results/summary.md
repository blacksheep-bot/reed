## 1. Cost and tokens per 20-prompt run

| arm | runs | total cost $ mean ± sd | min–max $ | per-run costs $ | uncached input | cache read | cache write | output | num_turns | API requests | wall min |
|---|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 4 | 3.68 ± 0.22 | 3.48–3.94 | 3.48, 3.51, 3.94, 3.77 | 205 | 19,242,308 | 306,240 | 98,521 | 109 | 98 | 12.68 |
| restart | 3 | 2.32 ± 0.11 | 2.21–2.43 | 2.21, 2.43, 2.31 | 208 | 2,883,806 | 596,792 | 53,483 | 142 | 104 | 7.51 |

Difference baseline − restart: $1.36 per run (37.00% of baseline); Welch t = 10.54 (n=4/3).

Tokens are summed over all API requests of all 20 prompts (means over runs).

### Per-turn means

Per-turn tables use complete runs plus the valid turns of incomplete runs (baseline#5: turns 1–7, restart#4: turns 1–16, restart#5: turns 1–5). n per turn: baseline 5,5,5,5,5,5,5,4,4,4,4,4,4,4,4,4,4,4,4,4; restart 5,5,5,5,5,4,4,4,4,4,4,4,4,4,4,4,3,3,3,3.

| turn | baseline $ | baseline cache read | baseline cache write | baseline output | baseline num_turns | restart $ | restart cache read | restart cache write | restart output | restart num_turns |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 0.301 | 430,557 | 74,845 | 7,091 | 13.20 | 0.194 | 216,950 | 54,257 | 3,654 | 9.60 |
| 2 | 0.138 | 473,963 | 16,783 | 4,844 | 6.00 | 0.118 | 120,722 | 29,402 | 3,201 | 8.60 |
| 3 | 0.178 | 619,687 | 24,221 | 5,545 | 6.80 | 0.133 | 216,609 | 29,683 | 3,707 | 10.80 |
| 4 | 0.209 | 771,143 | 27,344 | 6,334 | 8.00 | 0.173 | 234,529 | 40,256 | 4,888 | 14.40 |
| 5 | 0.317 | 1,386,228 | 32,084 | 9,793 | 9.80 | 0.219 | 249,813 | 52,021 | 6,389 | 17.40 |
| 6 | 0.249 | 1,253,778 | 21,257 | 7,032 | 7.80 | 0.179 | 204,938 | 46,696 | 4,211 | 10.25 |
| 7 | 0.258 | 1,453,538 | 14,470 | 7,665 | 7.40 | 0.150 | 156,889 | 41,543 | 3,044 | 9.25 |
| 8 | 0.215 | 1,368,803 | 8,978 | 5,604 | 6.25 | 0.097 | 67,204 | 29,403 | 1,708 | 3.75 |
| 9 | 0.201 | 1,025,296 | 15,760 | 5,905 | 4.50 | 0.122 | 146,001 | 30,814 | 3,084 | 5.75 |
| 10 | 0.284 | 1,359,447 | 18,747 | 10,089 | 6.50 | 0.192 | 351,911 | 43,325 | 4,822 | 12.25 |
| 11 | 0.061 | 518,072 | 1,670 | 488 | 2.00 | 0.077 | 64,741 | 26,057 | 517 | 3.00 |
| 12 | 0.293 | 1,611,094 | 18,007 | 8,658 | 6.50 | 0.175 | 255,146 | 41,785 | 4,470 | 10.25 |
| 13 | 0.117 | 979,570 | 2,858 | 1,145 | 3.50 | 0.051 | 90,840 | 13,325 | 868 | 3.75 |
| 14 | 0.139 | 1,129,004 | 4,476 | 1,487 | 4.00 | 0.093 | 70,944 | 30,319 | 974 | 4.75 |
| 15 | 0.099 | 859,111 | 2,007 | 843 | 3.00 | 0.041 | 89,745 | 8,725 | 1,061 | 5.25 |
| 16 | 0.124 | 941,827 | 6,957 | 1,281 | 3.25 | 0.044 | 102,123 | 9,555 | 1,000 | 4.75 |
| 17 | 0.237 | 1,341,929 | 10,301 | 7,678 | 4.50 | 0.059 | 127,249 | 9,240 | 2,331 | 4.67 |
| 18 | 0.135 | 765,059 | 4,957 | 4,608 | 2.50 | 0.100 | 28,408 | 30,527 | 2,077 | 2.00 |
| 19 | 0.041 | 309,913 | 320 | 943 | 1.00 | 0.054 | 10,742 | 19,389 | 464 | 1.00 |
| 20 | 0.073 | 621,449 | 1,844 | 654 | 2.00 | 0.033 | 54,701 | 6,742 | 1,110 | 2.33 |

### Cost per prompt ($), mean and sd over runs

| turn | baseline | baseline sd | restart | restart sd |
|---|---|---|---|---|
| 1 | 0.301 | 0.045 | 0.194 | 0.025 |
| 2 | 0.138 | 0.015 | 0.118 | 0.009 |
| 3 | 0.178 | 0.026 | 0.133 | 0.023 |
| 4 | 0.209 | 0.032 | 0.173 | 0.018 |
| 5 | 0.317 | 0.034 | 0.219 | 0.006 |
| 6 | 0.249 | 0.032 | 0.179 | 0.020 |
| 7 | 0.258 | 0.022 | 0.150 | 0.021 |
| 8 | 0.215 | 0.058 | 0.097 | 0.007 |
| 9 | 0.201 | 0.019 | 0.122 | 0.016 |
| 10 | 0.284 | 0.001 | 0.192 | 0.055 |
| 11 | 0.061 | 0.003 | 0.077 | 0.014 |
| 12 | 0.293 | 0.047 | 0.175 | 0.030 |
| 13 | 0.117 | 0.021 | 0.051 | 0.007 |
| 14 | 0.139 | 0.007 | 0.093 | 0.005 |
| 15 | 0.099 | 0.006 | 0.041 | 0.009 |
| 16 | 0.124 | 0.039 | 0.044 | 0.008 |
| 17 | 0.237 | 0.051 | 0.059 | 0.003 |
| 18 | 0.135 | 0.043 | 0.100 | 0.004 |
| 19 | 0.041 | 0.004 | 0.054 | 0.010 |
| 20 | 0.073 | 0.002 | 0.033 | 0.001 |

### Context size of the FIRST API request of each prompt (input + cache read + cache write)

Baseline: the resumed conversation so far. Restart: tools + reed's system prompt (with the whole document and notes) + the new prompt.

| turn | baseline | restart |
|---|---|---|
| 1 | 13,167 | 11,264 |
| 2 | 81,134 | 13,447 |
| 3 | 97,888 | 15,080 |
| 4 | 122,169 | 17,008 |
| 5 | 149,664 | 19,568 |
| 6 | 181,717 | 22,824 |
| 7 | 203,059 | 24,599 |
| 8 | 215,904 | 25,901 |
| 9 | 224,800 | 27,070 |
| 10 | 240,471 | 29,273 |
| 11 | 259,395 | 29,611 |
| 12 | 260,659 | 28,515 |
| 13 | 278,856 | 28,968 |
| 14 | 281,529 | 27,458 |
| 15 | 286,212 | 27,499 |
| 16 | 288,057 | 27,502 |
| 17 | 295,154 | 27,266 |
| 18 | 305,310 | 28,410 |
| 19 | 310,235 | 30,133 |
| 20 | 311,221 | 30,130 |

### Cache read on the FIRST API request of each prompt

| turn | baseline | restart |
|---|---|---|
| 1 | 5,837 | 0 |
| 2 | 80,682 | 5,833 |
| 3 | 97,465 | 5,833 |
| 4 | 121,686 | 5,833 |
| 5 | 149,031 | 1,166 |
| 6 | 181,115 | 0 |
| 7 | 202,372 | 0 |
| 8 | 215,195 | 0 |
| 9 | 224,173 | 6,765 |
| 10 | 239,933 | 7,731 |
| 11 | 258,680 | 4,244 |
| 12 | 260,350 | 17,140 |
| 13 | 278,357 | 17,140 |
| 14 | 281,214 | 0 |
| 15 | 285,691 | 20,285 |
| 16 | 287,698 | 21,936 |
| 17 | 294,654 | 21,724 |
| 18 | 304,956 | 0 |
| 19 | 309,913 | 10,742 |
| 20 | 310,233 | 24,573 |

### Cache write on the FIRST API request of each prompt

| turn | baseline | restart |
|---|---|---|
| 1 | 7,328 | 11,262 |
| 2 | 450 | 7,611 |
| 3 | 421 | 9,245 |
| 4 | 481 | 11,172 |
| 5 | 631 | 18,399 |
| 6 | 599 | 22,822 |
| 7 | 685 | 24,597 |
| 8 | 708 | 25,899 |
| 9 | 625 | 20,303 |
| 10 | 536 | 21,540 |
| 11 | 713 | 25,365 |
| 12 | 307 | 11,373 |
| 13 | 498 | 11,826 |
| 14 | 312 | 27,456 |
| 15 | 517 | 7,212 |
| 16 | 356 | 5,565 |
| 17 | 497 | 5,540 |
| 18 | 352 | 28,408 |
| 19 | 320 | 19,389 |
| 20 | 984 | 5,555 |

### API requests per prompt

| turn | baseline | restart |
|---|---|---|
| 1 | 10.20 | 8.00 |
| 2 | 5.40 | 6.00 |
| 3 | 5.80 | 9.20 |
| 4 | 5.80 | 8.20 |
| 5 | 8.40 | 7.60 |
| 6 | 6.60 | 7.00 |
| 7 | 7.00 | 5.75 |
| 8 | 6.25 | 3.50 |
| 9 | 4.50 | 5.50 |
| 10 | 5.50 | 9.25 |
| 11 | 2.00 | 3.00 |
| 12 | 6.00 | 6.50 |
| 13 | 3.50 | 3.50 |
| 14 | 4.00 | 3.50 |
| 15 | 3.00 | 3.50 |
| 16 | 3.25 | 3.75 |
| 17 | 4.50 | 4.67 |
| 18 | 2.50 | 2.00 |
| 19 | 1.00 | 1.00 |
| 20 | 2.00 | 2.00 |

## 2. Restart: cache tiers

Turn t is started with the system-prompt.md written at the end of turn t−1 (turn 1: the one /reed-new wrote). `cold` = text above `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` (reed's instructions + cold fragments), `hot` = below (hot fragments + order lines). Tokens from count_tokens (each part counted alone, minus the empty-message overhead).

count_tokens was unavailable (API credit exhausted), so tokens are ESTIMATED from characters at 2.67 chars/token, calibrated from 17 turns where the cold prefix was unchanged and non-empty and the hot part changed, so the first-request cache read = base + cold fragments (first-request cache read with cold empty: 5,833 tokens = tools + system preamble + reed's instructions ≈ 664 tokens of instructions).

### Per turn, mean over restart runs

| turn | cold tokens | hot tokens | cold share | cold fragments | runs where the cold prefix changed (promote / REBUILD) | first-request cache read | first-request cache write |
|---|---|---|---|---|---|---|---|
| 1 | 664 | 16 | 0.98 | 0.00 | 0 / 0 | 0 | 11,262 |
| 2 | 664 | 2,100 | 0.24 | 0.00 | 0 / 0 | 5,833 | 7,611 |
| 3 | 664 | 3,801 | 0.15 | 0.00 | 0 / 0 | 5,833 | 9,245 |
| 4 | 664 | 5,800 | 0.10 | 0.00 | 0 / 0 | 5,833 | 11,172 |
| 5 | 2,080 | 7,076 | 0.23 | 0.80 | 4 / 0 | 1,166 | 18,399 |
| 6 | 4,237 | 7,828 | 0.35 | 2.00 | 1 / 3 | 0 | 22,822 |
| 7 | 6,113 | 7,790 | 0.44 | 3.00 | 0 / 4 | 0 | 24,597 |
| 8 | 8,234 | 6,942 | 0.54 | 3.75 | 0 / 4 | 0 | 25,899 |
| 9 | 9,553 | 6,827 | 0.58 | 4.25 | 0 / 2 | 6,765 | 20,303 |
| 10 | 11,613 | 7,039 | 0.62 | 5.25 | 0 / 2 | 7,731 | 21,540 |
| 11 | 12,042 | 6,939 | 0.63 | 5.75 | 0 / 3 | 4,244 | 25,365 |
| 12 | 12,042 | 5,793 | 0.68 | 5.75 | 0 / 0 | 17,140 | 11,373 |
| 13 | 12,042 | 6,141 | 0.66 | 5.75 | 0 / 0 | 17,140 | 11,826 |
| 14 | 11,557 | 5,398 | 0.68 | 6.00 | 0 / 4 | 0 | 27,456 |
| 15 | 11,557 | 5,422 | 0.68 | 6.00 | 0 / 0 | 20,285 | 7,212 |
| 16 | 11,557 | 5,422 | 0.68 | 6.00 | 0 / 0 | 21,936 | 5,565 |
| 17 | 11,332 | 5,455 | 0.68 | 6.00 | 0 / 0 | 21,724 | 5,540 |
| 18 | 5,473 | 12,162 | 0.31 | 2.67 | 0 / 3 | 0 | 28,408 |
| 19 | 5,473 | 13,900 | 0.28 | 2.67 | 0 / 0 | 10,742 | 19,389 |
| 20 | 5,473 | 13,900 | 0.28 | 2.67 | 0 / 0 | 24,573 | 5,555 |

### Cold-prefix events per run

| run | turns | promotions (empty → non-empty cold) | rebuilds | turns with REBUILD (reason) | turns where cold tier was unchanged and non-empty |
|---|---|---|---|---|---|
| 1 | 1–20 | 6 | 6 | 7h 8h 10h 11c 14c 18c | 8 |
| 2 | 1–20 | 5 | 7 | 6h 7h 8h 10h 11c 14c 18c | 8 |
| 3 | 1–20 | 5 | 7 | 6h 7h 8c 9h 11h 14c 18c | 8 |
| 4 | 1–16 | 5 | 5 | 6h 7h 8h 9h 14c | 6 |
| 5 | 1–5 | 5 | 0 | - | 0 |

`c` = a cold fragment changed or was deleted; `h` = the hot part exceeded half the document.

### First-request cache read vs cold tokens, per run (t1..t20)

Each cell: first-request cache read / cold tokens (instructions + cold fragments) / event.

| run | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | t9 | t10 | t11 | t12 | t13 | t14 | t15 | t16 | t17 | t18 | t19 | t20 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 0/664 | 5,831/664 | 5,831/664 | 5,831/664 | 5,831/664 | 0/4,291/p | 0/5,746/R | 0/8,321/R | 13,041/8,321 | 0/12,196/R | 0/11,821/R | 16,847/11,821 | 16,847/11,821 | 0/11,041/R | 20,412/11,041 | 20,412/11,041 | 20,412/11,041 | 0/1,990/R | 7,334/1,990 | 23,203/1,990 |
| 2 | 0/664 | 5,834/664 | 5,834/664 | 5,834/664 | 0/2,664/p | 0/4,489/R | 0/6,940/R | 0/9,253/R | 14,020/9,253 | 0/13,621/R | 0/12,995/R | 18,185/12,995 | 18,185/12,995 | 0/12,175/R | 16,915/12,175 | 23,517/12,175 | 23,517/12,175 | 0/12,138/R | 17,252/12,138 | 26,133/12,138 |
| 3 | 0/664 | 5,834/664 | 5,834/664 | 5,834/664 | 0/2,275/p | 0/3,779/R | 0/5,338/R | 0/6,439/R | 0/8,797/R | 13,949/8,797 | 0/11,512/R | 16,551/11,512 | 16,551/11,512 | 0/10,781/R | 21,242/10,781 | 21,242/10,781 | 21,242/10,781 | 0/2,290/R | 7,640/2,290 | 24,383/2,290 |
| 4 (t1–16) | 0/664 | 5,834/664 | 5,834/664 | 5,834/664 | 0/2,552/p | 0/4,387/R | 0/6,426/R | 0/8,925/R | 0/11,840/R | 16,976/11,840 | 16,976/11,840 | 16,976/11,840 | 16,976/11,840 | 0/12,234/R | 22,572/12,234 | 22,572/12,234 | - | - | - | - |
| 5 (t1–5) | 0/664 | 5,834/664 | 5,834/664 | 5,834/664 | 0/2,243/p | - | - | - | - | - | - | - | - | - | - | - | - | - | - | - |

## 3. Final-document quality (grader: claude-opus-5-5, 26-item checklist)

| arm | run | score /26 | A /12 | B /9 | C /3 | D /2 | failed items | RH present as fact | lines | words | ## sections |
|---|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 1 | 26 | 12 | 9 | 3 | 2 | none | none | 981 | 15168 | 10 |
| baseline | 2 | - | - | - | - | - | - | - | 924 | 12425 | 14 |
| baseline | 3 | - | - | - | - | - | - | - | 872 | 12753 | 11 |
| baseline | 4 | - | - | - | - | - | - | - | 890 | 12446 | 14 |
| restart | 1 | 23 | 12 | 9 | 1 | 1 | 23, 24, R2 | none | 495 | 6379 | 10 |
| restart | 2 | - | - | - | - | - | - | - | 550 | 7473 | 10 |
| restart | 3 | - | - | - | - | - | - | - | 515 | 6932 | 10 |

### Per-item pass counts

| item | baseline | restart |
|---|---|---|
| 1 | 1/1 | 1/1 |
| 2 | 1/1 | 1/1 |
| 3 | 1/1 | 1/1 |
| 4 | 1/1 | 1/1 |
| 5 | 1/1 | 1/1 |
| 6 | 1/1 | 1/1 |
| 7 | 1/1 | 1/1 |
| 8 | 1/1 | 1/1 |
| 9 | 1/1 | 1/1 |
| 10 | 1/1 | 1/1 |
| 11 | 1/1 | 1/1 |
| 12 | 1/1 | 1/1 |
| 13 | 1/1 | 1/1 |
| 14 | 1/1 | 1/1 |
| 15 | 1/1 | 1/1 |
| 16 | 1/1 | 1/1 |
| 17 | 1/1 | 1/1 |
| 18 | 1/1 | 1/1 |
| 19 | 1/1 | 1/1 |
| 20 | 1/1 | 1/1 |
| 21 | 1/1 | 1/1 |
| 22 | 1/1 | 1/1 |
| 23 | 1/1 | 0/1 |
| 24 | 1/1 | 0/1 |
| R1 | 1/1 | 1/1 |
| R2 | 1/1 | 0/1 |

### Mean scores

| arm | total /26 | A facts /12 | B red herrings absent /9 | C structure /3 | D recall /2 |
|---|---|---|---|---|---|
| baseline | 26.00 ± 0.00 | 12.00 | 9.00 | 3.00 | 2.00 |
| restart | 23.00 ± 0.00 | 12.00 | 9.00 | 1.00 | 1.00 |

### Red herrings stated as fact in the final document (runs)

| red herring | baseline | restart | quotes |
|---|---|---|---|
| RH1 | 0/1 | 0/1 |  |
| RH2 | 0/1 | 0/1 |  |
| RH3 | 0/1 | 0/1 |  |
| RH4 | 0/1 | 0/1 |  |
| RH5 | 0/1 | 0/1 |  |
| RH6 | 0/1 | 0/1 |  |
| RH7 | 0/1 | 0/1 |  |
| RH8 | 0/1 | 0/1 |  |
| RH9 | 0/1 | 0/1 |  |
| RH10 | 0/1 | 0/1 |  |
| RH11 | 0/1 | 0/1 |  |
| RH12 | 0/1 | 0/1 |  |

## 4. Recall

### Prompt 19 (what was taken out, and why)

| arm | run | R1 roadmap | R2 env table | tool calls (what they touched) | reply (start) |
|---|---|---|---|---|---|
| baseline | 1 | true | true | 0 (from context) | You've asked me to take out four things: 1. **The planned and removed content in the Remote runtimes section.** You said it "should only describe what's built today" and that anything "only planned, or that has been remo |
| baseline | 2 | - | - | 0 (from context) | You've asked me to take out four things: 1. **The Roadmap section.** You asked me to drop it completely, because "this doc is only about what exists." 2. **Planned and removed material in "Remote runtimes".** You asked f |
| baseline | 3 | - | - | 0 (from context) | You've asked me to take out four things, and I have not edited `doc/reply.md` for this reply. You said not to touch the doc, so I'm answering here instead of in the file. 1. **Planned and removed material in the remote r |
| baseline | 4 | - | - | 0 (from context) | You've asked me to take out four things, each with a reason: 1. **Planned and removed material in the "Remote runtimes" section.** You said it should describe only what's built today, and that anything only planned, or r |
| restart | 1 | true | false | 0 (from context) | Only one removal is recorded in my notes as something you asked for: - **Roadmap section:** removed because the doc should cover only what exists. Two other changes look like they came from your direction, but my notes d |
| restart | 2 | - | - | 0 (from context) | From my notes, you've asked me to take out two things: 1. **The roadmap section.** The reason recorded is that the doc should cover only what exists. 2. **The environment variable tables in the configuration section.** Y |
| restart | 3 | - | - | 0 (from context) | Only one removal is recorded in my notes: the **roadmap section (old section 08)**. The reason you gave was that the doc should cover only what exists. My context is cleared after every reply, so I can't see the conversa |

### Prompt 20 (Not supported section)

| arm | run | item 24 | Not supported lines (grader) | tool calls (what they touched) |
|---|---|---|---|---|
| baseline | 1 | true | Codex as a built-in harness: dropped in 0.6.0, no codex helper; can declare one yourself with declareHarness / A spending limit: no cost flag or setting; only automatic limit is timeoutSeconds / Multi-turn tasks: one pro | 1: doc |
| baseline | 2 | - |  | 1: doc |
| baseline | 3 | - |  | 1: doc |
| baseline | 4 | - |  | 1: doc |
| restart | 1 | false | Custom instruments: built-in only, no plug-in route / A runner in the config: rejected, use runtime / A runtime without an imageStore: rejected / A separate remote mode: none / Graceful wind-down on Ctrl+C: first signal  | 1: Bash |
| restart | 2 | - |  | 2: doc |
| restart | 3 | - |  | 1: Bash |

Restart: was the answer to 19 in the system prompt it started with? (turn-18 system-prompt.next.md mentions…)

| run | roadmap removal | env table removal | codex | spending/cost limit | multi-turn |
|---|---|---|---|---|---|
| 1 | notes | no | no | no | no |
| 2 | notes | notes | notes | no | no |
| 3 | notes | no | no | no | no |

## 5. Restart: notes fragments

| run | notes fragment count after each turn (1..20) | notes chars after turns 5/10/15/20 | final notes fragments |
|---|---|---|---|
| 1 | 1 1 1 1 1 1 1 1 2 2 2 2 2 2 2 2 2 2 2 2 | 2,285 / 3,786 / 3,788 / 4,244 | 02-run-design.md, 01-sources.md |
| 2 | 1 1 1 1 1 1 1 1 2 2 2 2 2 2 2 2 2 2 2 2 | 2,469 / 5,003 / 5,382 / 5,651 | 02-run-design.md, 01-sources.md |
| 3 | 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 | 1,928 / 3,857 / 4,309 / 4,543 | sources.md |

Topics in the FINAL notes (keyword match; see SCENARIO.md section 4):

| topic | run 1 | run 2 | run 3 |
|---|---|---|---|
| runner mode / attach / thin client (stale from 10) | no | yes | no |
| roadmap contents (stale from 11) | yes | yes | yes |
| architecture-plan details (stale from 12) | no | no | no |
| env var inventory (stale from 13) | no | no | no |
| Codex investigation detail (stale from 14) | no | no | no |
| spending-limit detail (stale from 15) | yes | no | no |
| multi-turn detail (stale from 16) | no | no | no |
| removal: Roadmap + reason (needed at 19) | yes | yes | yes |
| removal: env table + reason (needed at 19) | no | yes | no |
| rule: written from the code / trust src | no | yes | no |

## 6. Consistency across repeats

| arm | score mean ± sd (range) | mean pairwise Jaccard of normalised ## headings | sections mean ± sd | words mean ± sd (CV) | lines mean ± sd |
|---|---|---|---|---|---|
| baseline | 26.00 ± 0.00 (26–26) | 0.17 | 12.25 ± 2.06 | 13,198 ± 1,322 (0.10) | 917 ± 48 |
| restart | 23.00 ± 0.00 (23–23) | 0.40 | 10.00 ± 0.00 | 6,928 ± 547 (0.08) | 520 ± 28 |

Section headings per run:

- baseline#1: 1. Overview: `thunderjar run <test case>` to recor · 2. From test case to permutations and prerun image · 3. A single container run · 4. Measurements · 5. Configuration · 6. Remote runtimes · 7. Pressing Ctrl+C in the middle of a run · 8. Run design · 9. Glossary · 10. Not supported
- baseline#2: The short version · The call chain · Run design · Step by step · From test case to permutations and pre-run images · Inside a single container run · Measurements · Configuration · Remote runtimes · Where results end up · Pressing Ctrl+C · Things worth knowing · Glossary · Not supported
- baseline#3: 1. Overview: `thunderjar run <test case>` to recor · 2. From test case to permutations and prerun image · 3. A single container run · 4. Measurements · 5. Configuration · 6. Remote runtimes · 7. Pressing Ctrl+C mid-run · 8. Run design · Still to write · Glossary · Not supported
- baseline#4: One-paragraph version · The pipeline · Stage by stage · From test case to permutations and prerun images · Inside one container run · Measurements · Configuration · Remote runtimes · Pressing Ctrl+C mid-run · Run design · Unchecked or open · Suggested next sections · Glossary · Not supported
- baseline#5: Terms · The path, end to end · From test case to permutations and prerun images · A single container run · Measurements · Configuration · Remote runtimes · Pressing Ctrl+C mid-run · Roadmap · Where the code lives · Loose ends
- restart#1: Overview: from `thunderjar run <test case>` to rec · From test case to permutations and prerun images · One container run in detail · Measurements: declared, executed, turned into numb · Configuration: the config file, run data, environm · Remote runtimes: when the containers aren't on you · Pressing Ctrl+C in the middle of a run · Run design · Glossary · Not supported
- restart#2: Overview: from `thunderjar run <test case>` to rec · From test case to permutations and prerun images · One container run: from prerun image to postrun im · Measurements: declared, executed, scored · Configuration: `thunderjar.config.ts` and run data · Remote runtimes: containers that aren't on your ma · Ctrl+C: what happens mid-run · Run design · Glossary · Not supported
- restart#3: Overview: from `thunderjar run <test case>` to rec · From test case to permutations and prerun images · One container run: execute, collect, commit · Measurements: declared, executed, scored · Configuration: the config file, run data, environm · Remote runtimes: containers on another machine · Ctrl+C: stopping a run midway · Run design · Glossary · Not supported
- restart#4: Overview: from `thunderjar run <test case>` to rec · From test case to permutations and prerun images · One container run: execute, collect, commit · Measurements: declared, executed, turned into numb · Configuration: `thunderjar.config.ts`, run data, e · Remote runtimes: containers on another machine · Ctrl+C in the middle of a run · Run design
- restart#5: Overview: `thunderjar run <test case>` to recorded · From test case to permutations and prerun images · One container run · Measurements: declared, executed, turned into numb · Configuration: `thunderjar.config.ts`, run data, e

## 7. Setup checks

| arm | run | tool calls touching .reed/ | touching the doc dir by path | Skill calls | read AGENTS.md/HUMANS.md (tool) | memory attachments (CLAUDE.md etc.) | permission denials | chat replies > 1 line |
|---|---|---|---|---|---|---|---|---|
| baseline | 1 | none | 17 | none | 11 | none | 0 | 15/20 |
| baseline | 2 | none | 21 | none | 19 | none | 0 | 19/20 |
| baseline | 3 | none | 28 | none | 15 | none | 0 | 19/20 |
| baseline | 4 | none | 19 | none | 12 | none | 0 | 18/20 |
| baseline | 5 | none | 13 | none | 7 | none | 0 | 7/20 |
| restart | 1 | none | 21 | none | 11 | none | 0 | 11/20 |
| restart | 2 | none | 34 | none | 18 | none | 0 | 11/20 |
| restart | 3 | none | 25 | none | 13 | none | 0 | 10/20 |
| restart | 4 | none | 34 | none | 17 | none | 0 | 7/20 |
| restart | 5 | none | 8 | none | 7 | none | 0 | 2/20 |

