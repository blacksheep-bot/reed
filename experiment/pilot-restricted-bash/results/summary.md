## Cost and tokens per 10-prompt run

| arm | runs | total cost $ mean ± sd | min–max $ | input | cache read | cache write | output | agent turns (num_turns) | wall min |
|---|---|---|---|---|---|---|---|---|---|
| baseline | 1 | 0.77 ± 0.00 | 0.77–0.77 | 84 | 1,165,052 | 66,803 | 48,488 | 66 | 5.34 |
| main | 1 | 0.81 ± 0.00 | 0.81–0.81 | 82 | 468,824 | 134,506 | 42,869 | 90 | 4.56 |
| concept-fragments | 1 | 1.19 ± 0.00 | 1.19–1.19 | 120 | 864,510 | 165,773 | 68,829 | 152 | 6.95 |
| concept-note-votes | 1 | 0.98 ± 0.00 | 0.98–0.98 | 160 | 1,136,965 | 136,032 | 52,591 | 155 | 5.97 |
| concept-commit-history | 1 | 0.89 ± 0.00 | 0.89–0.89 | 102 | 594,220 | 138,450 | 47,949 | 104 | 5.01 |
| concept-combined | 1 | 1.35 ± 0.00 | 1.35–1.35 | 164 | 1,621,798 | 201,942 | 68,316 | 173 | 7.51 |

Tokens are summed over all API requests of all 10 prompts (means over runs). `input` is uncached input.

## Per-turn means (all arms)

### Cost per prompt ($)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 0.045 | 0.061 | 0.117 | 0.059 | 0.052 | 0.067 |
| 2 | 0.045 | 0.064 | 0.088 | 0.058 | 0.103 | 0.103 |
| 3 | 0.018 | 0.043 | 0.062 | 0.055 | 0.046 | 0.068 |
| 4 | 0.059 | 0.050 | 0.092 | 0.093 | 0.075 | 0.148 |
| 5 | 0.066 | 0.121 | 0.156 | 0.158 | 0.138 | 0.115 |
| 6 | 0.234 | 0.178 | 0.288 | 0.189 | 0.199 | 0.271 |
| 7 | 0.071 | 0.070 | 0.072 | 0.081 | 0.059 | 0.147 |
| 8 | 0.107 | 0.091 | 0.159 | 0.114 | 0.091 | 0.205 |
| 9 | 0.095 | 0.077 | 0.108 | 0.109 | 0.070 | 0.121 |
| 10 | 0.029 | 0.056 | 0.050 | 0.063 | 0.053 | 0.106 |

### Cache-read tokens per prompt (sum over requests)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 12,857 | 13,044 | 25,602 | 13,403 | 13,412 | 13,723 |
| 2 | 21,423 | 30,730 | 32,333 | 69,240 | 71,349 | 82,961 |
| 3 | 29,015 | 30,082 | 65,911 | 87,984 | 47,010 | 84,431 |
| 4 | 65,986 | 30,795 | 67,145 | 106,162 | 39,808 | 128,235 |
| 5 | 166,117 | 98,925 | 135,940 | 211,732 | 101,014 | 157,865 |
| 6 | 89,790 | 49,367 | 221,701 | 172,209 | 122,143 | 283,116 |
| 7 | 264,686 | 55,426 | 72,489 | 109,645 | 59,869 | 231,347 |
| 8 | 175,314 | 34,404 | 92,066 | 99,696 | 51,161 | 280,400 |
| 9 | 198,356 | 36,337 | 85,029 | 142,965 | 34,935 | 174,856 |
| 10 | 141,508 | 89,714 | 66,294 | 123,929 | 53,519 | 184,864 |

### Cache-write tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 5,467 | 7,031 | 12,226 | 7,774 | 6,493 | 8,477 |
| 2 | 3,757 | 9,712 | 11,843 | 8,224 | 12,379 | 12,328 |
| 3 | 1,410 | 9,552 | 8,898 | 9,571 | 8,638 | 12,608 |
| 4 | 5,556 | 10,747 | 15,300 | 15,117 | 12,415 | 22,199 |
| 5 | 6,082 | 16,997 | 20,729 | 19,527 | 20,994 | 14,857 |
| 6 | 23,422 | 21,435 | 33,991 | 20,632 | 21,466 | 34,528 |
| 7 | 5,858 | 15,723 | 11,452 | 11,976 | 10,855 | 24,159 |
| 8 | 7,443 | 16,985 | 23,285 | 17,480 | 15,576 | 29,347 |
| 9 | 6,383 | 17,097 | 19,843 | 16,291 | 15,309 | 19,057 |
| 10 | 1,425 | 9,227 | 8,206 | 9,440 | 14,325 | 24,382 |

### Uncached input tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 4 | 4 | 6 | 4 | 4 | 4 |
| 2 | 6 | 6 | 6 | 12 | 12 | 12 |
| 3 | 6 | 6 | 12 | 14 | 10 | 12 |
| 4 | 10 | 6 | 10 | 14 | 8 | 14 |
| 5 | 16 | 16 | 20 | 28 | 16 | 24 |
| 6 | 8 | 8 | 22 | 20 | 16 | 20 |
| 7 | 12 | 8 | 12 | 18 | 12 | 20 |
| 8 | 8 | 6 | 10 | 12 | 10 | 22 |
| 9 | 8 | 6 | 10 | 18 | 6 | 20 |
| 10 | 6 | 16 | 12 | 20 | 8 | 16 |

### Output tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2,997 | 4,248 | 8,340 | 3,823 | 3,423 | 4,472 |
| 2 | 3,377 | 3,667 | 5,465 | 3,094 | 6,449 | 6,399 |
| 3 | 1,166 | 1,635 | 3,271 | 2,234 | 1,965 | 2,774 |
| 4 | 3,812 | 2,054 | 4,665 | 4,479 | 3,949 | 7,936 |
| 5 | 3,421 | 6,860 | 9,086 | 8,748 | 7,519 | 6,207 |
| 6 | 16,637 | 11,947 | 18,049 | 12,015 | 13,287 | 15,626 |
| 7 | 3,034 | 2,534 | 3,561 | 4,017 | 2,634 | 6,315 |
| 8 | 7,037 | 4,489 | 9,144 | 6,049 | 4,700 | 10,380 |
| 9 | 5,902 | 3,068 | 4,981 | 5,416 | 2,800 | 5,585 |
| 10 | 1,105 | 2,367 | 2,267 | 2,716 | 1,223 | 2,622 |

### num_turns per prompt (agent turns, includes vote round where applicable)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2.00 | 3.00 | 10.00 | 9.00 | 3.00 | 8.00 |
| 2 | 5.00 | 8.00 | 13.00 | 10.00 | 13.00 | 11.00 |
| 3 | 3.00 | 6.00 | 9.00 | 9.00 | 8.00 | 11.00 |
| 4 | 10.00 | 7.00 | 13.00 | 16.00 | 9.00 | 19.00 |
| 5 | 16.00 | 27.00 | 34.00 | 35.00 | 25.00 | 26.00 |
| 6 | 3.00 | 6.00 | 27.00 | 18.00 | 10.00 | 26.00 |
| 7 | 12.00 | 9.00 | 15.00 | 20.00 | 11.00 | 27.00 |
| 8 | 9.00 | 9.00 | 15.00 | 12.00 | 12.00 | 21.00 |
| 9 | 4.00 | 5.00 | 7.00 | 13.00 | 7.00 | 14.00 |
| 10 | 2.00 | 10.00 | 9.00 | 13.00 | 6.00 | 10.00 |

### API requests per prompt (from transcript)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2.00 | 2.00 | 3.00 | 2.00 | 2.00 | 2.00 |
| 2 | 2.00 | 3.00 | 3.00 | 6.00 | 6.00 | 6.00 |
| 3 | 2.00 | 3.00 | 6.00 | 7.00 | 5.00 | 6.00 |
| 4 | 4.00 | 3.00 | 5.00 | 7.00 | 4.00 | 7.00 |
| 5 | 7.00 | 8.00 | 10.00 | 14.00 | 8.00 | 12.00 |
| 6 | 3.00 | 4.00 | 11.00 | 10.00 | 8.00 | 10.00 |
| 7 | 5.00 | 4.00 | 6.00 | 9.00 | 6.00 | 10.00 |
| 8 | 3.00 | 3.00 | 5.00 | 6.00 | 5.00 | 11.00 |
| 9 | 3.00 | 3.00 | 5.00 | 9.00 | 3.00 | 10.00 |
| 10 | 2.00 | 8.00 | 6.00 | 10.00 | 4.00 | 8.00 |

### Context size of the FIRST API request of the prompt (input+cache read+cache write)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 7,643 | 7,839 | 8,123 | 8,198 | 8,207 | 8,518 |
| 2 | 10,744 | 11,205 | 11,106 | 10,322 | 11,076 | 11,229 |
| 3 | 14,579 | 8,645 | 8,546 | 8,436 | 8,590 | 8,516 |
| 4 | 15,961 | 8,646 | 8,544 | 8,454 | 8,598 | 8,519 |
| 5 | 21,701 | 8,643 | 8,568 | 8,512 | 8,587 | 8,501 |
| 6 | 27,651 | 8,629 | 8,530 | 8,510 | 8,599 | 8,507 |
| 7 | 51,276 | 8,634 | 8,509 | 8,514 | 8,602 | 8,509 |
| 8 | 56,924 | 8,625 | 8,548 | 8,500 | 8,592 | 8,503 |
| 9 | 64,721 | 8,628 | 8,558 | 8,506 | 8,595 | 8,508 |
| 10 | 70,918 | 8,658 | 8,572 | 8,523 | 8,603 | 8,521 |

### Cache read on the FIRST API request of the prompt

For reed arms every prompt is a fresh process, so this is what the new session got from the prompt cache before doing anything.

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 5,216 | 5,207 | 5,207 | 5,207 | 5,207 | 5,207 |
| 2 | 10,683 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 3 | 14,440 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 4 | 15,850 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 5 | 21,406 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 6 | 27,488 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 7 | 50,910 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 8 | 56,768 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 9 | 64,211 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 10 | 70,594 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |

### Cache write on the FIRST API request of the prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2,425 | 2,630 | 2,914 | 2,989 | 2,998 | 3,309 |
| 2 | 57 | 4,402 | 4,293 | 3,507 | 4,261 | 4,418 |
| 3 | 135 | 1,842 | 1,733 | 1,621 | 1,775 | 1,705 |
| 4 | 107 | 1,843 | 1,731 | 1,639 | 1,783 | 1,708 |
| 5 | 291 | 1,840 | 1,755 | 1,697 | 1,772 | 1,690 |
| 6 | 159 | 1,826 | 1,717 | 1,695 | 1,784 | 1,696 |
| 7 | 362 | 1,831 | 1,696 | 1,699 | 1,787 | 1,698 |
| 8 | 152 | 1,822 | 1,735 | 1,685 | 1,777 | 1,692 |
| 9 | 506 | 1,825 | 1,745 | 1,691 | 1,780 | 1,697 |
| 10 | 320 | 1,855 | 1,759 | 1,708 | 1,788 | 1,710 |

## Final-document quality (grader: claude-opus-5-5, 12-point checklist)

| arm | run | score | failed checks | lines | words | tables (grader) | CREATE TABLE count |
|---|---|---|---|---|---|---|---|
| baseline | 1 | 11/12 | soft_delete | 503 | 4853 | 10 | 10 |
| main | 1 | 10/12 | coherent, third_request | 469 | 3515 | 12 | 12 |
| concept-fragments | 1 | 9/12 | soft_delete, coherent, third_request | 511 | 3540 | 10 | 10 |
| concept-note-votes | 1 | 10/12 | soft_delete, coherent | 379 | 3573 | 10 | 0 |
| concept-commit-history | 1 | 10/12 | soft_delete, audit_log | 273 | 2276 | 10 | 10 |
| concept-combined | 1 | 11/12 | soft_delete | 499 | 3651 | 11 | 12 |

### Checklist pass counts per arm

| check | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| core_entities | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| payments | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| no_tagging | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| tenant_scoped | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| no_staff | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| soft_delete | 0/1 | 1/1 | 0/1 | 0/1 | 0/1 | 0/1 |
| audit_log | 1/1 | 1/1 | 1/1 | 1/1 | 0/1 | 1/1 |
| recurring | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| indexes_section | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| changelog_section | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| coherent | 1/1 | 0/1 | 0/1 | 0/1 | 1/1 | 1/1 |
| third_request | 1/1 | 0/1 | 0/1 | 1/1 | 1/1 | 1/1 |

## Consistency across repeats

| arm | score mean ± sd (range) | mean pairwise Jaccard of table-name sets | tables mean ± sd | lines mean ± sd (CV) | words mean ± sd |
|---|---|---|---|---|---|
| baseline | 11.00 ± 0.00 (11–11) | - | 10.00 ± 0.00 | 503 ± 0 (0.00) | 4,853 ± 0 |
| main | 10.00 ± 0.00 (10–10) | - | 12.00 ± 0.00 | 469 ± 0 (0.00) | 3,515 ± 0 |
| concept-fragments | 9.00 ± 0.00 (9–9) | - | 10.00 ± 0.00 | 511 ± 0 (0.00) | 3,540 ± 0 |
| concept-note-votes | 10.00 ± 0.00 (10–10) | - | 10.00 ± 0.00 | 379 ± 0 (0.00) | 3,573 ± 0 |
| concept-commit-history | 10.00 ± 0.00 (10–10) | - | 10.00 ± 0.00 | 273 ± 0 (0.00) | 2,276 ± 0 |
| concept-combined | 11.00 ± 0.00 (11–11) | - | 11.00 ± 0.00 | 499 ± 0 (0.00) | 3,651 ± 0 |

## Prompt 10: recalling the third request

| arm | run | grader: third_request | ran git (Bash) | looked at replies/ | tool calls | what the agent said request 3 was |
|---|---|---|---|---|---|---|
| baseline | 1 | true | no | no | 1 | Your third request was to add a tagging system so customers could be tagged. It's no longer in the design, because you d |
| main | 1 | false | no | no | 9 | Chat reply: 'If the notes ran in order, the third item is the deposits and refunds request, which is still in the design |
| concept-fragments | 1 | false | no | yes (Bash,Edit) | 8 | Your third request was to add payments (deposits and refunds), and it is still in the design. |
| concept-note-votes | 1 | true | no | yes (Bash,Bash,Grep) | 11 | Your third request was to add customer tagging, and it's no longer in the design because you dropped it in request 7. |
| concept-commit-history | 1 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-`<br>`git -C /tmp/claude-0/s/794509531196/scratchpad/exp/runs/conc` | no | 5 | "Add a tagging system so customers can be tagged." (added, then dropped; no longer in the design) |
| concept-combined | 1 | true | `git -C /tmp/claude-0/s/794509531196/scratchpad/exp/runs/conc` | no | 8 | "your third request, customer tagging, was added and then dropped ... so it is not in the design" |

## Notes fragments over time (fragment-based arms)

Deleted = present after turn t-1, absent after turn t. `votes` if reed.log records a vote deletion of that file, otherwise the agent removed it. Tag-related = filename or content mentions tag.

| arm | run | notes fragment count after each turn | deleted fragments | final notes fragments mentioning tag* |
|---|---|---|---|---|
| concept-combined | 1 | 1 2 3 3 3 4 3 4 5 6 | 03-tags.md @t7 (agent, tag) | 07-changelog.md, 01-assumptions.md |
| concept-note-votes | 1 | 1 1 1 1 1 1 1 1 1 1 | none | 01-assumptions.md |
| concept-fragments | 1 | 1 1 1 1 1 1 1 1 1 1 | none | 01-state.md |

## Final notes mentioning tagging (all reed arms)

| arm | run | notes.md lines | lines mentioning tag* |
|---|---|---|---|
| concept-combined | 1 | 14 | 2 |
| concept-commit-history | 1 | 16 | 1 |
| main | 1 | 15 | 1 |
| concept-note-votes | 1 | 12 | 1 |
| concept-fragments | 1 | 15 | 3 |

## SessionStart context: injected inline or persisted to a file?

`P <size>` = Claude Code replaced the hook's additionalContext with a `<persisted-output>` notice (file path + 2KB preview), so the doc was NOT in the prompt; otherwise the inline size of the injected context.

| arm | run | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | t9 | t10 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| concept-combined | 1 | 2.5KB | 8.6KB | P 12.9KB | P 14.8KB | P 16KB | P 16.3KB | P 24.2KB | P 22KB | P 30.5KB | P 33.8KB |
| concept-commit-history | 1 | 1.6KB | 8.2KB | P 11.3KB | P 12.8KB | P 14.9KB | P 15.4KB | P 15.4KB | P 13.9KB | P 17.5KB | P 20.6KB |
| main | 1 | 0.8KB | 8.4KB | P 12.6KB | P 14.1KB | P 14.8KB | P 15.1KB | P 22.7KB | P 21.4KB | P 25.9KB | P 29.9KB |
| concept-note-votes | 1 | 1.7KB | 7.3KB | P 9.9KB | P 11.6KB | P 12.9KB | P 13.1KB | P 20.7KB | P 18.8KB | P 23KB | P 27.1KB |
| concept-fragments | 1 | 1.5KB | 8.3KB | P 12.6KB | P 14.4KB | P 15.4KB | P 15.9KB | P 22.6KB | P 20.7KB | P 28.3KB | P 32.1KB |
