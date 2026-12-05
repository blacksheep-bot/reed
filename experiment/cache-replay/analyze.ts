// Build tables from live results (results/live/*.json) and the simulator (results/sim.json).
// Writes results/tables.md and results/summary.json.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROMPTS, RESULTS, loadSeq, tokSync, renderFrag } from "./lib";

const PRICE = { in: 2, w5m: 2.5, read: 0.1 }; // $/MTok, claude-sonnet-5-5
const sim: any[] = JSON.parse(readFileSync(join(RESULTS, "sim.json"), "utf8"));
const liveFiles = readdirSync(join(RESULTS, "live")).filter((f) => f.endsWith(".json") && f !== "spend.json");
const live = liveFiles.map((f) => JSON.parse(readFileSync(join(RESULTS, "live", f), "utf8")));
const out: string[] = [];
const P = (s: string) => out.push(s);
const f0 = (x: number) => Math.round(x).toLocaleString("en-US");
const usd = (x: number) => `$${x.toFixed(4)}`;
const BEST: Record<string, string> = { L1: "end", L2: "even", L3: "recency" };

/** Live request -> doc split. S = system tokens measured as cache_creation of request 1 (no doc). */
function liveTurns(l: any) {
  const S = l.requests[0].usage.cache_creation_input_tokens;
  return l.requests.map((r: any) => {
    const u = r.usage;
    const sysRead = Math.min(u.cache_read_input_tokens, S);
    const docRead = u.cache_read_input_tokens - sysRead;
    const docWritten = r.turn === 1 ? 0 : u.cache_creation_input_tokens - (sysRead === 0 ? S : 0);
    const docUncached = Math.max(0, u.input_tokens - r.estTailTokens);
    return { turn: r.turn, S, sysRead, docRead, docWritten, docUncached, docTotal: docRead + docWritten + docUncached, tail: u.input_tokens - docUncached, usage: u, stop: r.stop_reason };
  });
}
const simOf = (arm: string, run: string, scale: number, L: string, Pol: string) => sim.find((o) => o.arm === arm && o.run === run && o.scale === scale && o.layout === L && o.policy === Pol);

// ---------- 1. live vs simulator ----------
P("## Live measurements vs simulator\n");
P("| sequence | doc read live | doc read sim | doc written live | doc written sim | doc total live | doc total est | refusals |");
P("|---|---:|---:|---:|---:|---:|---:|---:|");
const summary: any = { live: [], sim: [] };
for (const l of live.sort((a, b) => `${a.scale}${a.layout}${a.run}`.localeCompare(`${b.scale}${b.layout}${b.run}`))) {
  const lt = liveTurns(l);
  const s = simOf(l.arm, l.run, l.scale, l.layout, l.policy);
  const sum = (a: any[], k: string) => a.reduce((x, t) => x + t[k], 0);
  P(`| ${l.arm}#${l.run} x${l.scale} ${l.layout}/${l.policy} | ${f0(sum(lt, "docRead"))} | ${f0(sum(s.turns, "docRead"))} | ${f0(sum(lt, "docWritten"))} | ${f0(sum(s.turns, "docWritten"))} | ${f0(sum(lt, "docTotal"))} | ${f0(sum(s.turns, "docTotal"))} | ${lt.filter((t: any) => t.stop === "refusal").length} |`);
  summary.live.push({ arm: l.arm, run: l.run, scale: l.scale, layout: l.layout, policy: l.policy, turns: lt });
}

// ---------- edit kinds ----------
const runs = ["1", "2", "3"];
const seqs = Object.fromEntries(runs.map((r) => [r, loadSeq("concept-fragments", r)]));
/** For request t (state after turn t-1): share of doc tokens in fragments that turn t-1 changed or added. */
function changedShare(run: string, t: number) {
  const s = seqs[run]; const k = t - 1;
  if (k < 1) return NaN;
  const fr = s.states[k]; const id = `concept-fragments/${run}`;
  const tok = (f: any) => tokSync(renderFrag(id, f, 1));
  const tot = fr.reduce((a, f) => a + tok(f), 0);
  return fr.filter((f) => f.lc === k).reduce((a, f) => a + tok(f), 0) / tot;
}
const KIND: Record<number, string> = { 2: "initial design", 3: "local (payments)", 4: "local (tags)", 5: "WHOLE (multi-tenant)", 6: "WHOLE (rename)", 7: "WHOLE (soft delete+audit)", 8: "local (drop tags)", 9: "local (recurring)", 10: "local (indexes)" };

// ---------- 2. per-turn tables ----------
function perTurn(scale: number, source: "live" | "sim") {
  for (const L of ["L1", "L2", "L3"]) {
    const Pol = BEST[L];
    P(`\n#### ${L} / ${Pol}, ${scale === 1 ? "real size" : "10x"}, ${source === "live" ? "MEASURED (mean of 3 runs)" : "SIMULATED (mean of 3 runs)"}\n`);
    P("| turn | edit made in turn t-1 | share of doc changed by t-1 | doc total | cache read | cache written | uncached | oracle | read/oracle |");
    P("|---:|---|---:|---:|---:|---:|---:|---:|---:|");
    for (let t = 1; t <= 10; t++) {
      const rows = runs.map((r) => {
        const s = simOf("concept-fragments", r, scale, L, Pol).turns[t - 1];
        if (source === "sim") return { ...s };
        const l = live.find((x) => x.arm === "concept-fragments" && x.run === r && x.scale === scale && x.layout === L && x.policy === Pol);
        return { ...liveTurns(l)[t - 1], oracle: s.oracle };
      });
      const m = (k: string) => rows.reduce((a, x: any) => a + x[k], 0) / rows.length;
      const share = runs.map((r) => changedShare(r, t)).reduce((a, b) => a + b, 0) / 3;
      P(`| ${t} | ${t === 1 ? "(empty doc)" : `${t - 1}: ${KIND[t]}`} | ${isNaN(share) ? "" : (share * 100).toFixed(0) + "%"} | ${f0(m("docTotal"))} | ${f0(m("docRead"))} | ${f0(m("docWritten"))} | ${f0(m("docUncached"))} | ${f0(m("oracle"))} | ${m("oracle") ? ((m("docRead") / m("oracle")) * 100).toFixed(0) + "%" : "-"} |`);
    }
  }
}
P("\n## Per turn, concept-fragments\n");
perTurn(1, "live");
perTurn(10, "sim");

// ---------- 3. totals ----------
function totals(scale: number, arm: string, source: "live" | "sim", configs: [string, string][]) {
  P(`\n#### ${arm}, ${scale === 1 ? "real size" : "10x"}, ${source === "live" ? "MEASURED" : "SIMULATED"} - totals over 10 turns, mean of 3 runs\n`);
  P("| layout/policy | doc total | doc read | doc written | doc uncached | oracle | sys read | sys written | doc $ | doc $ vs no cache | doc $ vs L1 | all-input $ | all-input $ vs no cache |");
  P("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  let l1doc = 0;
  for (const [L, Pol] of configs) {
    const per = runs.map((r) => {
      const s = simOf(arm, r, scale, L, Pol);
      const t = source === "sim" ? s.turns.map((x: any) => ({ ...x, S: s.sysTok })) : liveTurns(live.find((x) => x.arm === arm && x.run === r && x.scale === scale && x.layout === L && x.policy === Pol));
      const sum = (k: string) => t.reduce((a: number, x: any) => a + x[k], 0);
      const S = t[0].S;
      const sysRead = source === "sim" ? 9 * S : sum("sysRead"), sysW = 10 * S - sysRead;
      return { tot: sum("docTotal"), rd: sum("docRead"), wr: sum("docWritten"), un: sum("docUncached"), orc: s.turns.reduce((a: number, x: any) => a + x.oracle, 0), sysRead, sysW, tail: sum("tail"), S };
    });
    const m = (k: string) => per.reduce((a, x: any) => a + x[k], 0) / per.length;
    const docCost = (m("rd") * PRICE.read + m("wr") * PRICE.w5m + m("un") * PRICE.in) / 1e6;
    const docNo = (m("tot") * PRICE.in) / 1e6;
    const allCost = docCost + (m("sysRead") * PRICE.read + m("sysW") * PRICE.w5m + m("tail") * PRICE.in) / 1e6;
    const allNo = ((m("tot") + 10 * m("S") + m("tail")) * PRICE.in) / 1e6;
    if (L === "L1") l1doc = docCost;
    P(`| ${L}/${Pol} | ${f0(m("tot"))} | ${f0(m("rd"))} | ${f0(m("wr"))} | ${f0(m("un"))} | ${f0(m("orc"))} | ${f0(m("sysRead"))} | ${f0(m("sysW"))} | ${usd(docCost)} | ${((docCost / docNo) * 100).toFixed(1)}% | ${l1doc ? ((docCost / l1doc) * 100).toFixed(1) + "%" : ""} | ${usd(allCost)} | ${((allCost / allNo) * 100).toFixed(1)}% |`);
    summary.sim.push({ arm, scale, source, layout: L, policy: Pol, docCost, docNo, allCost, allNo, read: m("rd"), written: m("wr"), total: m("tot"), oracle: m("orc") });
  }
}
const ALL: [string, string][] = [["L1", "end"], ["L2", "end"], ["L2", "even"], ["L2", "recency"], ["L3", "end"], ["L3", "even"], ["L3", "recency"]];
P("\n## Totals\n");
totals(1, "concept-fragments", "live", [["L1", "end"], ["L2", "even"], ["L3", "recency"]]);
totals(1, "concept-fragments", "sim", ALL);
totals(10, "concept-fragments", "sim", ALL);
for (const arm of ["concept-note-votes", "concept-combined"]) { totals(1, arm, "sim", ALL); totals(10, arm, "sim", ALL); }

// ---------- 4. per-run (measured, real size) ----------
P("\n## Per run, measured, real size (doc tokens read / written per turn)\n");
P("| run | layout | " + Array.from({ length: 10 }, (_, i) => `t${i + 1}`).join(" | ") + " |");
P("|---|---|" + "---:|".repeat(10));
for (const r of runs) for (const L of ["L1", "L2", "L3"]) {
  const l = live.find((x) => x.arm === "concept-fragments" && x.run === r && x.scale === 1 && x.layout === L && x.policy === BEST[L]);
  P(`| ${r} | ${L}/${BEST[L]} | ` + liveTurns(l).map((t: any) => `${t.docRead}/${t.docWritten}`).join(" | ") + " |");
}
P("\n## Per run, oracle (doc tokens of longest unchanged block prefix vs previous request), real size\n");
P("| run | layout | " + Array.from({ length: 10 }, (_, i) => `t${i + 1}`).join(" | ") + " |");
P("|---|---|" + "---:|".repeat(10));
for (const r of runs) for (const L of ["L2", "L3"]) P(`| ${r} | ${L} | ` + simOf("concept-fragments", r, 1, L, "end").turns.map((t: any) => t.oracle).join(" | ") + " |");

writeFileSync(join(RESULTS, "tables.md"), out.join("\n") + "\n");
writeFileSync(join(RESULTS, "summary.json"), JSON.stringify(summary, null, 1));
console.log(out.join("\n"));
