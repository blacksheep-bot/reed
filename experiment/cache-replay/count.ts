// Count tokens (count_tokens endpoint) for every distinct block the replay can send.
import { PROMPTS, docBlocks, loadSeq, pool, saveTok, systemPrompt, tailText, tokens } from "./lib";

const arms = ["concept-fragments", "concept-note-votes", "concept-combined"];
const texts = new Set<string>([systemPrompt()]);
for (const arm of arms) for (const run of ["1", "2", "3"]) {
  const s = loadSeq(arm, run);
  console.log(arm, run, "touch.json mismatches vs my hashing:", s.touchMismatches, "frags@10:", s.states[10].length);
  for (let k = 0; k < 10; k++) {
    texts.add(tailText(s, k, PROMPTS[k]));
    for (const scale of [1, 10]) for (const L of ["L1", "L2", "L3"] as const) for (const b of docBlocks(s, k, L, scale)) texts.add(b.text);
  }
}
console.log("distinct texts", texts.size);
let n = 0;
await pool([...texts], 6, async (t) => { await tokens(t); if (++n % 200 === 0) saveTok(); });
saveTok();
