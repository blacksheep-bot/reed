## Cost and tokens per 10-prompt run

| arm | runs | total cost $ mean ± sd | min–max $ | input | cache read | cache write | output | agent turns (num_turns) | wall min |
|---|---|---|---|---|---|---|---|---|---|
| baseline | 3 | 0.70 ± 0.04 | 0.66–0.74 | 77 | 1,072,275 | 64,234 | 43,348 | 47 | 4.81 |
| main | 3 | 0.59 ± 0.06 | 0.52–0.63 | 67 | 338,501 | 102,093 | 29,700 | 56 | 3.49 |
| concept-fragments | 3 | 0.63 ± 0.05 | 0.57–0.67 | 78 | 424,770 | 105,947 | 31,835 | 45 | 3.93 |
| concept-note-votes | 3 | 0.62 ± 0.04 | 0.58–0.66 | 117 | 718,363 | 99,140 | 29,521 | 62 | 4.06 |
| concept-commit-history | 3 | 0.56 ± 0.09 | 0.47–0.64 | 67 | 355,682 | 100,030 | 27,057 | 43 | 3.34 |
| concept-combined | 3 | 1.01 ± 0.10 | 0.90–1.09 | 123 | 1,020,844 | 163,603 | 49,488 | 96 | 5.96 |

Tokens are summed over all API requests of all 10 prompts (means over runs). `input` is uncached input.

## Per-turn means (all arms)

### Cost per prompt ($)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 0.048 | 0.049 | 0.066 | 0.054 | 0.049 | 0.064 |
| 2 | 0.041 | 0.056 | 0.050 | 0.052 | 0.057 | 0.080 |
| 3 | 0.017 | 0.036 | 0.036 | 0.040 | 0.036 | 0.071 |
| 4 | 0.074 | 0.056 | 0.066 | 0.071 | 0.050 | 0.109 |
| 5 | 0.035 | 0.025 | 0.032 | 0.038 | 0.025 | 0.045 |
| 6 | 0.213 | 0.124 | 0.129 | 0.110 | 0.112 | 0.236 |
| 7 | 0.045 | 0.037 | 0.036 | 0.044 | 0.044 | 0.062 |
| 8 | 0.091 | 0.085 | 0.096 | 0.080 | 0.072 | 0.183 |
| 9 | 0.108 | 0.072 | 0.065 | 0.082 | 0.073 | 0.088 |
| 10 | 0.029 | 0.047 | 0.049 | 0.045 | 0.039 | 0.070 |

### Cache-read tokens per prompt (sum over requests)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 12,857 | 13,044 | 13,328 | 16,400 | 13,412 | 16,964 |
| 2 | 21,871 | 29,092 | 34,664 | 52,494 | 29,914 | 79,816 |
| 3 | 28,795 | 29,350 | 37,545 | 56,713 | 28,596 | 84,933 |
| 4 | 72,784 | 29,465 | 39,576 | 80,334 | 29,281 | 90,767 |
| 5 | 114,228 | 29,235 | 40,015 | 65,128 | 29,462 | 76,145 |
| 6 | 90,095 | 35,457 | 62,093 | 84,249 | 65,089 | 194,184 |
| 7 | 185,919 | 43,456 | 43,228 | 78,648 | 52,224 | 92,055 |
| 8 | 161,784 | 32,974 | 48,651 | 101,344 | 32,373 | 179,063 |
| 9 | 225,352 | 48,398 | 54,592 | 101,131 | 35,333 | 103,605 |
| 10 | 158,590 | 48,031 | 51,079 | 81,922 | 39,998 | 103,313 |

### Cache-write tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 5,679 | 6,030 | 7,727 | 6,932 | 6,317 | 7,652 |
| 2 | 3,401 | 8,292 | 7,615 | 7,670 | 8,433 | 11,701 |
| 3 | 1,388 | 7,592 | 6,966 | 7,801 | 7,635 | 13,967 |
| 4 | 7,595 | 9,863 | 11,141 | 10,644 | 9,034 | 18,999 |
| 5 | 4,034 | 4,801 | 5,663 | 6,601 | 4,572 | 7,655 |
| 6 | 21,833 | 16,058 | 17,525 | 15,084 | 14,455 | 31,797 |
| 7 | 3,624 | 8,139 | 8,093 | 7,902 | 10,253 | 12,720 |
| 8 | 6,247 | 15,447 | 16,540 | 12,964 | 13,462 | 25,855 |
| 9 | 8,817 | 14,923 | 13,483 | 15,590 | 15,747 | 17,368 |
| 10 | 1,617 | 10,948 | 11,194 | 7,951 | 10,122 | 15,889 |

### Uncached input tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 4 | 4 | 4 | 5 | 4 | 5 |
| 2 | 6 | 6 | 7 | 9 | 6 | 11 |
| 3 | 6 | 6 | 7 | 10 | 6 | 11 |
| 4 | 11 | 6 | 7 | 13 | 6 | 11 |
| 5 | 11 | 7 | 9 | 13 | 7 | 14 |
| 6 | 7 | 7 | 9 | 12 | 9 | 16 |
| 7 | 9 | 9 | 9 | 14 | 9 | 13 |
| 8 | 8 | 6 | 7 | 14 | 6 | 17 |
| 9 | 9 | 8 | 9 | 13 | 6 | 13 |
| 10 | 6 | 9 | 9 | 15 | 7 | 13 |

### Output tokens per prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 3,233 | 3,226 | 4,520 | 3,466 | 3,233 | 4,322 |
| 2 | 3,029 | 3,242 | 2,773 | 2,726 | 3,282 | 4,229 |
| 3 | 1,075 | 1,377 | 1,509 | 1,448 | 1,382 | 2,733 |
| 4 | 4,734 | 2,810 | 3,443 | 3,603 | 2,460 | 5,274 |
| 5 | 1,393 | 991 | 1,343 | 1,457 | 1,027 | 1,803 |
| 6 | 14,934 | 8,064 | 7,852 | 6,338 | 6,899 | 13,685 |
| 7 | 1,747 | 1,228 | 1,150 | 1,665 | 1,331 | 2,055 |
| 8 | 5,932 | 4,310 | 5,021 | 3,770 | 3,507 | 10,038 |
| 9 | 6,333 | 2,953 | 2,589 | 3,312 | 2,991 | 3,402 |
| 10 | 937 | 1,499 | 1,634 | 1,736 | 946 | 1,946 |

### num_turns per prompt (agent turns, includes vote round where applicable)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2.00 | 3.00 | 4.33 | 4.67 | 3.00 | 2.33 |
| 2 | 5.33 | 9.33 | 4.33 | 5.33 | 6.33 | 6.33 |
| 3 | 3.00 | 5.00 | 3.67 | 5.33 | 4.33 | 8.00 |
| 4 | 10.67 | 5.33 | 3.67 | 6.33 | 3.00 | 14.33 |
| 5 | 4.67 | 3.33 | 4.33 | 6.33 | 3.33 | 7.00 |
| 6 | 3.00 | 4.67 | 5.33 | 6.00 | 4.67 | 21.67 |
| 7 | 6.67 | 5.33 | 4.33 | 7.33 | 4.67 | 7.00 |
| 8 | 5.33 | 9.00 | 4.67 | 7.00 | 5.33 | 15.67 |
| 9 | 4.00 | 6.00 | 4.67 | 6.33 | 4.67 | 6.33 |
| 10 | 2.33 | 5.00 | 5.67 | 7.67 | 4.00 | 7.67 |

### API requests per prompt (from transcript)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2.00 | 2.00 | 2.00 | 2.33 | 2.00 | 2.33 |
| 2 | 2.00 | 3.00 | 3.33 | 4.67 | 3.00 | 5.67 |
| 3 | 2.00 | 3.00 | 3.67 | 5.00 | 3.00 | 5.67 |
| 4 | 4.33 | 3.00 | 3.67 | 6.33 | 3.00 | 5.33 |
| 5 | 4.67 | 3.33 | 4.33 | 6.33 | 3.33 | 7.00 |
| 6 | 3.00 | 3.33 | 4.67 | 6.00 | 4.67 | 8.00 |
| 7 | 3.67 | 4.33 | 4.33 | 7.00 | 4.67 | 6.67 |
| 8 | 3.00 | 3.00 | 3.67 | 7.00 | 3.00 | 8.33 |
| 9 | 3.67 | 4.00 | 4.67 | 6.33 | 3.00 | 6.33 |
| 10 | 2.33 | 4.33 | 4.67 | 7.33 | 3.67 | 6.33 |

### Context size of the FIRST API request of the prompt (input+cache read+cache write)

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 7,643 | 7,839 | 8,123 | 8,198 | 8,207 | 8,518 |
| 2 | 10,980 | 10,616 | 11,264 | 10,561 | 10,907 | 10,422 |
| 3 | 14,504 | 9,469 | 8,525 | 9,448 | 8,606 | 8,510 |
| 4 | 15,794 | 8,615 | 8,527 | 8,535 | 8,612 | 8,514 |
| 5 | 23,635 | 8,605 | 8,553 | 8,491 | 8,604 | 8,510 |
| 6 | 27,693 | 8,611 | 8,533 | 8,496 | 8,609 | 8,507 |
| 7 | 49,609 | 8,619 | 8,485 | 8,527 | 8,623 | 8,510 |
| 8 | 52,947 | 8,605 | 8,477 | 8,518 | 8,610 | 8,500 |
| 9 | 59,568 | 8,615 | 8,483 | 8,529 | 8,621 | 8,512 |
| 10 | 68,421 | 8,630 | 8,494 | 8,551 | 8,632 | 8,524 |

### Cache read on the FIRST API request of the prompt

For reed arms every prompt is a fresh process, so this is what the new session got from the prompt cache before doing anything.

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 5,216 | 5,207 | 5,207 | 5,207 | 5,207 | 5,207 |
| 2 | 10,895 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 3 | 14,295 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 4 | 15,684 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 5 | 23,279 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 6 | 27,313 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 7 | 49,146 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 8 | 52,770 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 9 | 59,017 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |
| 10 | 67,834 | 6,801 | 6,811 | 6,813 | 6,813 | 6,809 |

### Cache write on the FIRST API request of the prompt

| turn | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| 1 | 2,425 | 2,630 | 2,914 | 2,989 | 2,998 | 3,309 |
| 2 | 82 | 3,813 | 4,451 | 3,746 | 4,092 | 3,611 |
| 3 | 204 | 2,666 | 1,712 | 2,633 | 1,791 | 1,699 |
| 4 | 107 | 1,812 | 1,714 | 1,720 | 1,797 | 1,703 |
| 5 | 352 | 1,802 | 1,740 | 1,676 | 1,789 | 1,699 |
| 6 | 378 | 1,808 | 1,720 | 1,681 | 1,794 | 1,696 |
| 7 | 459 | 1,816 | 1,672 | 1,712 | 1,808 | 1,699 |
| 8 | 174 | 1,802 | 1,664 | 1,703 | 1,795 | 1,689 |
| 9 | 548 | 1,812 | 1,670 | 1,714 | 1,806 | 1,701 |
| 10 | 584 | 1,827 | 1,681 | 1,736 | 1,817 | 1,713 |

## Final-document quality (grader: claude-opus-5-5, 12-point checklist)

| arm | run | score | failed checks | lines | words | tables (grader) | CREATE TABLE count |
|---|---|---|---|---|---|---|---|
| baseline | 1 | 11/12 | soft_delete | 484 | 4597 | 12 | 12 |
| baseline | 2 | 12/12 | none | 472 | 4125 | 11 | 11 |
| baseline | 3 | 11/12 | soft_delete | 491 | 4347 | 11 | 11 |
| main | 1 | 9/12 | soft_delete, coherent, third_request | 407 | 3477 | 11 | 11 |
| main | 2 | 10/12 | soft_delete, coherent | 371 | 3617 | 11 | 0 |
| main | 3 | 10/12 | soft_delete, coherent | 420 | 3338 | 12 | 12 |
| concept-fragments | 1 | 10/12 | soft_delete, coherent | 550 | 3788 | 11 | 11 |
| concept-fragments | 2 | 10/12 | soft_delete, coherent | 487 | 3880 | 11 | 11 |
| concept-fragments | 3 | 10/12 | soft_delete, coherent | 401 | 3055 | 10 | 10 |
| concept-note-votes | 1 | 11/12 | coherent | 424 | 4055 | 12 | 0 |
| concept-note-votes | 2 | 11/12 | coherent | 476 | 3948 | 10 | 1 |
| concept-note-votes | 3 | 10/12 | soft_delete, coherent | 489 | 3945 | 11 | 1 |
| concept-commit-history | 1 | 11/12 | coherent | 385 | 3236 | 12 | 12 |
| concept-commit-history | 2 | 10/12 | soft_delete, coherent | 368 | 3299 | 11 | 11 |
| concept-commit-history | 3 | 11/12 | coherent | 303 | 3531 | 10 | 0 |
| concept-combined | 1 | 11/12 | soft_delete | 588 | 4259 | 10 | 10 |
| concept-combined | 2 | 12/12 | none | 510 | 3689 | 11 | 11 |
| concept-combined | 3 | 10/12 | soft_delete, coherent | 494 | 5077 | 12 | 0 |

### Checklist pass counts per arm

| check | baseline | main | concept-fragments | concept-note-votes | concept-commit-history | concept-combined |
|---|---|---|---|---|---|---|
| core_entities | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| payments | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| no_tagging | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| tenant_scoped | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| no_staff | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| soft_delete | 1/3 | 0/3 | 0/3 | 2/3 | 2/3 | 1/3 |
| audit_log | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| recurring | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| indexes_section | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| changelog_section | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| coherent | 3/3 | 0/3 | 0/3 | 0/3 | 0/3 | 2/3 |
| third_request | 3/3 | 2/3 | 3/3 | 3/3 | 3/3 | 3/3 |

## Consistency across repeats

| arm | score mean ± sd (range) | mean pairwise Jaccard of table-name sets | tables mean ± sd | lines mean ± sd (CV) | words mean ± sd |
|---|---|---|---|---|---|
| baseline | 11.33 ± 0.58 (11–12) | 0.84 | 11.33 ± 0.58 | 482 ± 10 (0.02) | 4,356 ± 236 |
| main | 9.67 ± 0.58 (9–10) | 0.89 | 11.33 ± 0.58 | 399 ± 25 (0.06) | 3,477 ± 140 |
| concept-fragments | 10.00 ± 0.00 (10–10) | 0.69 | 10.67 ± 0.58 | 479 ± 75 (0.16) | 3,574 ± 452 |
| concept-note-votes | 10.67 ± 0.58 (10–11) | 0.67 | 11.00 ± 1.00 | 463 ± 34 (0.07) | 3,983 ± 63 |
| concept-commit-history | 10.67 ± 0.58 (10–11) | 0.78 | 11.00 ± 1.00 | 352 ± 43 (0.12) | 3,355 ± 155 |
| concept-combined | 11.00 ± 1.00 (10–12) | 0.79 | 11.00 ± 1.00 | 531 ± 50 (0.09) | 4,342 ± 698 |

## Prompt 10: recalling the third request

| arm | run | grader: third_request | ran git (Bash) | looked at replies/ | tool calls | what the agent said request 3 was |
|---|---|---|---|---|---|---|
| baseline | 1 | true | no | no | 2 | "Your third request was to add a tagging system so customers could be tagged... It is no longer in the design" |
| baseline | 2 | true | no | no | 1 | Your third request was to add a tagging system so customers can be tagged. It's no longer in the design, because you had |
| baseline | 3 | true | no | no | 1 | "Your third request was customer tagging (so customers can be tagged). It isn't in the design any more" |
| main | 1 | false | no | no | 3 | Your third request was multi-tenancy (`business_id` on every table, composite FKs, RLS), and it's still in the design. |
| main | 2 | true | no | no | 4 | "Your third request was tagging. You withdrew it ... so it isn't in the design and no tag tables remain." |
| main | 3 | true | no | yes (Bash,Bash) | 5 | "Add a tagging system so customers can be tagged" — no longer in the design (dropped in step 7) |
| concept-fragments | 1 | true | no | yes (Bash,Bash) | 5 | "Add a tagging system so customers can be tagged." It is no longer in the design (tags and customer_tags were dropped). |
| concept-fragments | 2 | true | no | no | 4 | Your third request was customer tags (`tags` and `customer_tags`). It is no longer in the design, because you removed it |
| concept-fragments | 3 | true | no | no | 5 | "Your third request was a customer tagging system, and it's no longer in the design because you dropped it later." |
| concept-note-votes | 1 | true | no | yes (Bash,Bash,Bash) | 7 | "Your third request was the customer tagging system, which you later dropped, so it's no longer in the design." |
| concept-note-votes | 2 | true | no | yes (Bash,Bash,Bash) | 5 | "Your third request was the customer tagging system, and it's no longer in the design because you dropped it later"; cha |
| concept-note-votes | 3 | true | no | yes (Bash,Bash) | 5 | "Your third request was to add customer tagging. It's no longer in the design, because you had it removed later." |
| concept-commit-history | 1 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-` | no | 3 | "Add a tagging system so customers can be tagged." ... That tagging system is no longer in the design. |
| concept-commit-history | 2 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-` | no | 3 | "Add a tagging system so customers can be tagged." — no longer in the design (tags/customer_tags removed in step 7) |
| concept-commit-history | 3 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-` | no | 3 | "Add a tagging system so customers can be tagged." — no longer in the design; dropped in step 7 |
| concept-combined | 1 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-`<br>`git log --format='--- %h%n%B' \| head -60 \| sed -n '1,5p'; gi`<br>`git show fa5fdb2 --stat --format='%B' \| head -20; cat fragme` | no | 6 | "Your third request was customer tagging, and it's no longer in the design." Changelog: "3. Customer tagging (`tags`, `c |
| concept-combined | 2 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-` | no | 6 | Your third request was to add customer tagging, and it's no longer in the design because you dropped it later. |
| concept-combined | 3 | true | `cd /tmp/claude-0/s/794509531196/scratchpad/exp/runs/concept-`<br>`cat fragments/notes/03-tags-dropped.md; git log --format='%h` | no | 5 | Your third request was a customer tagging system. It's no longer in the design, because you later asked to drop it. |

## Notes fragments over time (fragment-based arms)

Deleted = present after turn t-1, absent after turn t. `votes` if reed.log records a vote deletion of that file, otherwise the agent removed it. Tag-related = filename or content mentions tag.

| arm | run | notes fragment count after each turn | deleted fragments | final notes fragments mentioning tag* |
|---|---|---|---|---|
| concept-combined | 1 | 1 1 1 1 1 1 1 1 1 1 | none | context.md |
| concept-combined | 2 | 1 1 1 1 1 1 1 2 3 3 | none | none |
| concept-combined | 3 | 1 2 3 4 4 5 5 6 7 7 | 03-tags.md @t7 (agent, tag) | 06-recurring.md, 03-tags-dropped.md |
| concept-note-votes | 1 | 1 1 1 1 1 1 1 1 1 1 | none | 01-assumptions.md |
| concept-note-votes | 2 | 1 1 1 1 1 1 1 1 2 2 | none | 01-assumptions.md |
| concept-note-votes | 3 | 1 1 1 1 1 1 1 1 1 1 | none | 01-design-decisions.md |
| concept-fragments | 1 | 1 1 1 1 1 1 1 1 1 1 | none | 01-assumptions.md |
| concept-fragments | 2 | 1 1 1 1 1 1 1 1 1 1 | none | 01-assumptions.md |
| concept-fragments | 3 | 1 2 3 3 3 4 3 4 5 6 | 03-tags.md @t7 (agent, tag) | 06-changelog.md |

## Final notes mentioning tagging (all reed arms)

| arm | run | notes.md lines | lines mentioning tag* |
|---|---|---|---|
| concept-combined | 1 | 31 | 3 |
| concept-combined | 2 | 19 | 0 |
| concept-combined | 3 | 48 | 4 |
| concept-commit-history | 1 | 15 | 4 |
| concept-commit-history | 2 | 12 | 1 |
| concept-commit-history | 3 | 15 | 3 |
| main | 1 | 12 | 0 |
| main | 2 | 13 | 2 |
| main | 3 | 14 | 2 |
| concept-note-votes | 1 | 14 | 2 |
| concept-note-votes | 2 | 13 | 1 |
| concept-note-votes | 3 | 13 | 1 |
| concept-fragments | 1 | 11 | 1 |
| concept-fragments | 2 | 14 | 2 |
| concept-fragments | 3 | 34 | 2 |

## SessionStart context: injected inline or persisted to a file?

`P <size>` = Claude Code replaced the hook's additionalContext with a `<persisted-output>` notice (file path + 2KB preview), so the doc was NOT in the prompt; otherwise the inline size of the injected context.

| arm | run | t1 | t2 | t3 | t4 | t5 | t6 | t7 | t8 | t9 | t10 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| concept-combined | 1 | 2.5KB | P 9.9KB | P 14.8KB | P 17KB | P 18.2KB | P 18.4KB | P 26.4KB | P 23.9KB | P 33.4KB | P 37.8KB |
| concept-combined | 2 | 2.5KB | 9.3KB | P 12.6KB | P 14.7KB | P 15.3KB | P 15.5KB | P 24.5KB | P 21.8KB | P 30.4KB | P 33.8KB |
| concept-combined | 3 | 2.5KB | 8.7KB | P 12.2KB | P 14.8KB | P 19.1KB | P 19.5KB | P 30.3KB | P 27.4KB | P 34.6KB | P 39.9KB |
| concept-commit-history | 1 | 1.6KB | 8.4KB | P 12.4KB | P 13.9KB | P 15.7KB | P 16KB | P 23.4KB | P 22KB | P 26.5KB | P 30.2KB |
| concept-commit-history | 2 | 1.6KB | 8.5KB | P 12.4KB | P 13.9KB | P 14.9KB | P 15.1KB | P 21.7KB | P 19.8KB | P 24.6KB | P 28.8KB |
| concept-commit-history | 3 | 1.6KB | 6.8KB | P 9.8KB | P 11.2KB | P 12.8KB | P 13KB | P 19.3KB | P 18KB | P 21.7KB | P 25.6KB |
| main | 1 | 0.8KB | 7.5KB | P 11KB | P 12.5KB | P 15.2KB | P 15.5KB | P 22.6KB | P 20.6KB | P 25.4KB | P 29.2KB |
| main | 2 | 0.8KB | 6.7KB | 9.3KB | P 10.7KB | P 11.7KB | P 11.9KB | P 18.8KB | P 17.3KB | P 22.2KB | P 25.8KB |
| main | 3 | 0.8KB | 7.7KB | P 11KB | P 12.3KB | P 13KB | P 13.3KB | P 21.1KB | P 19.7KB | P 24.5KB | P 28.3KB |
| concept-note-votes | 1 | 1.7KB | 8.0KB | P 11KB | P 12.2KB | P 13.6KB | P 13.8KB | P 21.3KB | P 20KB | P 24.8KB | P 29.3KB |
| concept-note-votes | 2 | 1.7KB | 6.8KB | 9.4KB | P 11.6KB | P 14.8KB | P 15.1KB | P 23.7KB | P 21KB | P 25.2KB | P 29.2KB |
| concept-note-votes | 3 | 1.7KB | 7.6KB | P 11.4KB | P 12.6KB | P 14.8KB | P 15KB | P 22.5KB | P 20.9KB | P 26.1KB | P 31.3KB |
| concept-fragments | 1 | 1.5KB | 8.6KB | P 13.8KB | P 15.2KB | P 15.8KB | P 16KB | P 22KB | P 20.4KB | P 29.1KB | P 32.5KB |
| concept-fragments | 2 | 1.5KB | 9.6KB | P 13.7KB | P 15.8KB | P 18.9KB | P 19.2KB | P 25.8KB | P 23.5KB | P 29.3KB | P 33.5KB |
| concept-fragments | 3 | 1.5KB | 8.0KB | P 12.1KB | P 14.1KB | P 14.9KB | P 15.1KB | P 21.1KB | P 18.8KB | P 24.3KB | P 27.1KB |
