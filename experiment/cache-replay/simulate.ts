// Offline: simulate the documented cache mechanics for every (run, layout, policy, scale) and compute the oracle.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROMPTS, RESULTS, docBlocks, loadSeq, markers, oracle, simulate, systemPrompt, tailText, tokSync, type Layout, type Policy } from "./lib";

const arms = (process.argv[2] ?? "concept-fragments,concept-note-votes,concept-combined").split(",");
const sysTok = tokSync(systemPrompt());
export const CONFIGS: [Layout, Policy][] = [["L1", "end"], ["L2", "end"], ["L2", "even"], ["L2", "recency"], ["L3", "end"], ["L3", "even"], ["L3", "recency"]];
const out: any[] = [];
for (const arm of arms) for (const run of ["1", "2", "3"]) {
  const s = loadSeq(arm, run);
  for (const scale of [1, 10]) for (const [L, P] of CONFIGS) {
    const reqs = [], orc: number[] = [];
    for (let k = 0; k < 10; k++) {
      const blocks = docBlocks(s, k, L, scale);
      reqs.push({ sysTok, blocks, marks: markers(blocks, P, k), tailTok: tokSync(tailText(s, k, PROMPTS[k])) });
      orc.push(k === 0 ? 0 : oracle(docBlocks(s, k - 1, L, scale), blocks));
    }
    const sim = simulate(reqs);
    out.push({ arm, run, scale, layout: L, policy: P, sysTok, turns: sim.map((x, i) => ({ turn: i + 1, ...x, oracle: orc[i], marks: reqs[i].marks, nBlocks: reqs[i].blocks.length })) });
  }
}
writeFileSync(join(RESULTS, "sim.json"), JSON.stringify(out, null, 1));

const PR = { in: 2, w: 2.5, r: 0.1 };
for (const arm of arms) for (const scale of [1, 10]) {
  console.log(`\n${arm} scale ${scale}  (doc tokens summed over 10 turns, mean of 3 runs; $ doc-only)`);
  for (const [L, Po] of CONFIGS) {
    const rs = out.filter((o) => o.arm === arm && o.scale === scale && o.layout === L && o.policy === Po);
    const sum = (f: (t: any) => number) => rs.reduce((a, o) => a + o.turns.reduce((b: number, t: any) => b + f(t), 0), 0) / rs.length;
    const tot = sum((t) => t.docTotal), rd = sum((t) => t.docRead), wr = sum((t) => t.docWritten), orc = sum((t) => t.oracle);
    const cost = (rd * PR.r + wr * PR.w + (tot - rd - wr) * PR.in) / 1e6;
    console.log(`${L} ${Po.padEnd(8)} total ${tot.toFixed(0).padStart(7)} read ${rd.toFixed(0).padStart(7)} written ${wr.toFixed(0).padStart(7)} oracle ${orc.toFixed(0).padStart(7)}  $${cost.toFixed(4)} vs nocache $${((tot * PR.in) / 1e6).toFixed(4)}`);
  }
}
