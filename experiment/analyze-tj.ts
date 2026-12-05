#!/usr/bin/env bun
// Aggregates the thunderjar scenario (baseline vs concept/restart) into markdown tables.
//   bun experiment/analyze-tj.ts [--out experiment/thunderjar-results] [--no-count]
// Writes <out>/summary.md and <out>/analysis.json. Token counts of the restart system prompt above/below the
// cache boundary come from the count_tokens API (needs $AAK) and are cached in <out>/<arm>/<n>/boundary-tokens.json.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO, ls, readJSON } from "./common";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const outRoot = resolve(opt("out", join(REPO, "experiment", "thunderjar-results"))!);
const doCount = !argv.includes("--no-count");
const BOUNDARY = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";
const N = Number(opt("turns", "20"));
const ITEMS = [...Array.from({ length: 24 }, (_, i) => String(i + 1)), "R1", "R2"];
const RH = Array.from({ length: 12 }, (_, i) => `RH${i + 1}`);

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const sd = (a: number[]) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const f0 = (x: number) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "-");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "-");
const table = (head: string[], rows: (string | number)[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const esc = (s: string, n = 140) => String(s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, n);
const readText = (p: string) => (p.endsWith(".gz") ? new TextDecoder().decode(Bun.gunzipSync(readFileSync(p))) : readFileSync(p, "utf8"));
const rd = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

// ---------- load ----------
interface Run { arm: string; n: string; dir: string; meta: any; turns: any[]; grade: any; entries: any[]; complete: boolean; valid: number }
const runs: Run[] = [];
for (const arm of ls(outRoot).filter((a) => statSync(join(outRoot, a)).isDirectory())) for (const n of ls(join(outRoot, arm)).filter((x) => /^\d+$/.test(x)).sort((a, b) => +a - +b)) {
  const dir = join(outRoot, arm, n);
  const meta = readJSON(join(dir, "run.json"));
  const complete = meta?.status === "done";
  if (!complete && !(meta?.valid_turns > 0)) continue;
  const turns = Array.from({ length: N }, (_, i) => {
    const td = join(dir, `turn-${String(i + 1).padStart(2, "0")}`);
    return { ...readJSON(join(td, "metrics.json")), dir: td, chat: rd(join(td, "chat.txt")) };
  });
  // All transcript entries (gzipped jsonl), kept in file order.
  const entries: any[] = [];
  const tdir = join(dir, "transcripts");
  const files = ls(tdir).filter((f) => /\.jsonl(\.gz)?$/.test(f));
  const tpaths = files.length ? files.map((f) => join(tdir, f)) : [];
  // Fallback to the live HOME if transcripts were not copied into results.
  if (!tpaths.length && meta.home) for (const d of ls(join(meta.home, ".claude", "projects"))) for (const f of ls(join(meta.home, ".claude", "projects", d))) if (f.endsWith(".jsonl")) tpaths.push(join(meta.home, ".claude", "projects", d, f));
  for (const p of tpaths) for (const line of readText(p).split("\n")) { if (!line.trim()) continue; try { entries.push(JSON.parse(line)); } catch {} }
  runs.push({ arm, n, dir, meta, turns, grade: readJSON(join(dir, "grade.json")), entries, complete, valid: complete ? N : meta.valid_turns });
}
const ORDER = ["baseline", "restart"];
const arms = [...new Set(runs.map((r) => r.arm))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
const byArm = (a: string) => runs.filter((r) => r.arm === a && r.complete);
/** Complete runs plus the valid turns of incomplete ones, for per-turn tables. */
const byArmTurn = (a: string, i: number) => runs.filter((r) => r.arm === a && i < r.valid);
const out: string[] = [];
const P = (s = "") => out.push(s);
const J: any = {};

/** Tool uses made during turn t (matched by API message id). */
function toolUses(r: Run, t: any): { name: string; input: any; id: string }[] {
  const ids = new Set((t.requests ?? []).map((q: any) => q.id));
  const res: { name: string; input: any; id: string }[] = [];
  const seen = new Set<string>();
  for (const e of r.entries) {
    if (e.type !== "assistant" || !ids.has(e.message?.id)) continue;
    for (const c of e.message.content ?? []) if (c.type === "tool_use" && !seen.has(c.id)) { seen.add(c.id); res.push({ name: c.name, input: c.input, id: c.id }); }
  }
  return res;
}
const allToolUses = (r: Run) => r.turns.flatMap((t, i) => toolUses(r, t).map((u) => ({ ...u, turn: i + 1 })));
const ctx = (q: any) => (q ? q.input_tokens + q.cache_read_input_tokens + q.cache_creation_input_tokens : NaN);

// ---------- 1. cost ----------
P("## 1. Cost and tokens per 20-prompt run\n");
const runCost = (r: Run) => r.turns.reduce((s, t) => s + (t.turn_cost_usd ?? 0), 0);
const sum = (r: Run, k: string) => r.turns.reduce((s, t) => s + (t.usage?.[k] ?? 0), 0);
P(table(["arm", "runs", "total cost $ mean ± sd", "min–max $", "per-run costs $", "uncached input", "cache read", "cache write", "output", "num_turns", "API requests", "wall min"],
  arms.map((a) => {
    const rs = byArm(a); const c = rs.map(runCost);
    return [a, rs.length, `${f2(mean(c))} ± ${f2(sd(c))}`, `${f2(Math.min(...c))}–${f2(Math.max(...c))}`, c.map(f2).join(", "),
      f0(mean(rs.map((r) => sum(r, "input_tokens")))), f0(mean(rs.map((r) => sum(r, "cache_read_input_tokens")))), f0(mean(rs.map((r) => sum(r, "cache_creation_input_tokens")))),
      f0(mean(rs.map((r) => sum(r, "output_tokens")))), f0(mean(rs.map((r) => r.turns.reduce((s, t) => s + (t.num_turns ?? 0), 0)))),
      f0(mean(rs.map((r) => r.turns.reduce((s, t) => s + (t.requests?.length ?? 0), 0)))), f2(mean(rs.map((r) => r.turns.reduce((s, t) => s + (t.wall_ms ?? 0), 0) / 60000)))];
  })));
J.cost = Object.fromEntries(arms.map((a) => [a, byArm(a).map(runCost)]));
if (arms.length === 2) {
  const [x, y] = arms.map((a) => byArm(a).map(runCost));
  const se = Math.sqrt(sd(x) ** 2 / x.length + sd(y) ** 2 / y.length);
  const t = (mean(x) - mean(y)) / se;
  P(`\nDifference ${arms[0]} − ${arms[1]}: $${f2(mean(x) - mean(y))} per run (${f2((100 * (mean(x) - mean(y))) / mean(x))}% of ${arms[0]}); Welch t = ${f2(t)} (n=${x.length}/${y.length}).`);
  J.welch_t = t;
}
P("\nTokens are summed over all API requests of all 20 prompts (means over runs).\n");

const perTurn = (a: string, fn: (t: any, r: Run, i: number) => number) => Array.from({ length: N }, (_, i) => byArmTurn(a, i).map((r) => fn(r.turns[i], r, i)).filter(Number.isFinite));
const crossTable = (title: string, fn: (t: any, r: Run, i: number) => number, fmt = f0, note = "", withSd = false) => {
  P(`### ${title}\n`);
  if (note) P(note + "\n");
  P(table(["turn", ...arms.flatMap((a) => (withSd ? [a, `${a} sd`] : [a]))], Array.from({ length: N }, (_, i) => [i + 1, ...arms.flatMap((a) => {
    const v = perTurn(a, fn)[i]; return withSd ? [fmt(mean(v)), fmt(sd(v))] : [fmt(mean(v))];
  })])));
  P();
};
P("### Per-turn means\n");
P(`Per-turn tables use complete runs plus the valid turns of incomplete runs (${runs.filter((r) => !r.complete).map((r) => `${r.arm}#${r.n}: turns 1–${r.valid}`).join(", ") || "none"}). n per turn: ${arms.map((a) => `${a} ${Array.from({ length: N }, (_, i) => byArmTurn(a, i).length).join(",")}`).join("; ")}.\n`);
P(table(["turn", ...arms.flatMap((a) => [`${a} $`, `${a} cache read`, `${a} cache write`, `${a} output`, `${a} num_turns`])],
  Array.from({ length: N }, (_, i) => [i + 1, ...arms.flatMap((a) => [
    f3(mean(perTurn(a, (t) => t.turn_cost_usd)[i])), f0(mean(perTurn(a, (t) => t.usage.cache_read_input_tokens)[i])),
    f0(mean(perTurn(a, (t) => t.usage.cache_creation_input_tokens)[i])), f0(mean(perTurn(a, (t) => t.usage.output_tokens)[i])),
    f2(mean(perTurn(a, (t) => t.num_turns)[i]))])])));
P();
crossTable("Cost per prompt ($), mean and sd over runs", (t) => t.turn_cost_usd, f3, "", true);
crossTable("Context size of the FIRST API request of each prompt (input + cache read + cache write)", (t) => ctx(t.requests?.[0]), f0,
  "Baseline: the resumed conversation so far. Restart: tools + reed's system prompt (with the whole document and notes) + the new prompt.");
crossTable("Cache read on the FIRST API request of each prompt", (t) => t.requests?.[0]?.cache_read_input_tokens ?? NaN);
crossTable("Cache write on the FIRST API request of each prompt", (t) => t.requests?.[0]?.cache_creation_input_tokens ?? NaN);
crossTable("API requests per prompt", (t) => t.requests?.length ?? NaN, f2);

// ---------- 2. restart cache behaviour ----------
const restartRuns = runs.filter((r) => r.meta.mode === "restart" && r.complete);
const restartRunsAll = runs.filter((r) => r.meta.mode === "restart");
async function countTokens(text: string): Promise<number> {
  const key = process.env.AAK;
  const body = JSON.stringify({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: text || "." }] });
  for (let i = 0; i < 5; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages/count_tokens", { method: "POST", headers: { "x-api-key": key!, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body });
    if (r.ok) return (await r.json()).input_tokens;
    if (r.status === 400) return NaN; // e.g. credit balance exhausted: fall back to the chars estimate
    await Bun.sleep(2000 * (i + 1));
  }
  return NaN;
}
if (restartRuns.length) {
  P("## 2. Restart: cache tiers\n");
  // count_tokens fallback: chars per token calibrated from turns where the cold prefix was a cache hit.
  P("Turn t is started with the system-prompt.md written at the end of turn t−1 (turn 1: the one /reed-new wrote). `cold` = text above `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` (reed's instructions + cold fragments), `hot` = below (hot fragments + order lines). Tokens from count_tokens (each part counted alone, minus the empty-message overhead).\n");
  let overhead = doCount ? await countTokens(".") : NaN;
  const counting = Number.isFinite(overhead);
  if (!counting) overhead = 0;
  const rows: any[] = []; const perRun: any[] = [];
  for (const r of restartRunsAll) {
    const cacheFile = join(r.dir, "boundary-tokens.json");
    const cached = readJSON(cacheFile, {});
    const info: any[] = [];
    let prevAbove: string | null = null, prevBelow: string | null = null, prevCold: any = null;
    for (let i = 0; i < r.valid; i++) {
      const sp = rd(join(r.dir, `turn-${String(i).padStart(2, "0")}`, "doc", "system-prompt.next.md"));
      const [above, below = ""] = sp.split(BOUNDARY);
      const tiers = readJSON(join(r.dir, `turn-${String(i).padStart(2, "0")}`, "doc", "fragments", ".tiers.json"), { cold: [] });
      const k = `t${i + 1}`;
      if (counting && !cached[k]) cached[k] = { above: (await countTokens(above)) - overhead, below: (await countTokens(below)) - overhead };
      const coldKeys = tiers.cold.map((c: any) => c.key);
      let event = "";
      if (prevAbove !== null && above !== prevAbove) {
        const prevKeys = (prevCold?.cold ?? []).map((c: any) => c.key);
        const changedFrag = (prevCold?.cold ?? []).some((c: any) => !tiers.cold.find((d: any) => d.key === c.key && d.hash === c.hash));
        event = prevKeys.length === 0 ? "promote" : "REBUILD";
        if (prevKeys.length) event += changedFrag ? " (cold frag changed/removed)" : " (hot > half)";
      }
      info.push({ turn: i + 1, hotChanged: below !== prevBelow, aboveChars: above.length, belowChars: below.length, coldTokens: cached[k]?.above ?? NaN, hotTokens: cached[k]?.below ?? NaN, cold: coldKeys, event,
        firstRead: r.turns[i].requests?.[0]?.cache_read_input_tokens ?? NaN, firstWrite: r.turns[i].requests?.[0]?.cache_creation_input_tokens ?? NaN });
      prevAbove = above; prevBelow = below; prevCold = tiers;
    }
    if (counting) writeFileSync(cacheFile, JSON.stringify(cached, null, 2) + "\n");
    perRun.push({ run: r.n, info, valid: r.valid });
  }
  // Calibrate chars/token: on a turn whose cold prefix is unchanged from the previous turn and non-empty,
  // first-request cache read = base (tools + instructions) + cold fragments. base = the read when cold is empty.
  const base = mean(perRun.flatMap((p) => p.info.filter((x: any) => x.turn > 1 && !x.cold.length && !x.event).map((x: any) => x.firstRead)));
  const ratios = perRun.flatMap((p) => p.info.filter((x: any) => x.cold.length && !x.event && x.hotChanged && x.firstRead > base).map((x: any) => (x.aboveChars - p.info[0].aboveChars) / (x.firstRead - base)));
  const cpt = mean(ratios);
  const instrTokens = Number.isFinite(cpt) ? perRun[0].info[0].aboveChars / cpt : NaN;
  for (const p of perRun) for (const x of p.info) {
    if (!Number.isFinite(x.coldTokens)) { x.coldTokens = x.aboveChars / cpt; x.hotTokens = x.belowChars / cpt; x.estimated = true; }
  }
  P(counting ? "" : `count_tokens was unavailable (API credit exhausted), so tokens are ESTIMATED from characters at ${f2(cpt)} chars/token, calibrated from ${ratios.length} turns where the cold prefix was unchanged and non-empty and the hot part changed, so the first-request cache read = base + cold fragments (first-request cache read with cold empty: ${f0(base)} tokens = tools + system preamble + reed's instructions ≈ ${f0(instrTokens)} tokens of instructions).\n`);
  J.cache_calibration = { base, chars_per_token: cpt, n: ratios.length };
  J.tiers = perRun;
  P("### Per turn, mean over restart runs\n");
  P(table(["turn", "cold tokens", "hot tokens", "cold share", "cold fragments", "runs where the cold prefix changed (promote / REBUILD)", "first-request cache read", "first-request cache write"],
    Array.from({ length: N }, (_, i) => {
      const xs = perRun.filter((p) => i < p.valid).map((p) => p.info[i]);
      const c = mean(xs.map((x) => x.coldTokens)), h = mean(xs.map((x) => x.hotTokens));
      return [i + 1, f0(c), f0(h), f2(c / (c + h)), f2(mean(xs.map((x) => x.cold.length))),
        `${xs.filter((x) => x.event.startsWith("promote")).length} / ${xs.filter((x) => x.event.startsWith("REBUILD")).length}`,
        f0(mean(xs.map((x) => x.firstRead))), f0(mean(xs.map((x) => x.firstWrite)))];
    })));
  P();
  P("### Cold-prefix events per run\n");
  P(table(["run", "turns", "promotions (empty → non-empty cold)", "rebuilds", "turns with REBUILD (reason)", "turns where cold tier was unchanged and non-empty"],
    perRun.map((p) => {
      const ev = p.info.filter((x: any) => x.event);
      return [p.run, `1–${p.valid}`, ev.filter((x: any) => x.event.startsWith("promote")).map((x: any) => x.turn).join(",") || "-", ev.filter((x: any) => x.event.startsWith("REBUILD")).length,
        ev.filter((x: any) => x.event.startsWith("REBUILD")).map((x: any) => `${x.turn}${x.event.includes("hot") ? "h" : "c"}`).join(" ") || "-",
        p.info.filter((x: any) => !x.event && x.cold.length).length];
    })));
  P("\n`c` = a cold fragment changed or was deleted; `h` = the hot part exceeded half the document.\n");
  P("### First-request cache read vs cold tokens, per run (t1..t20)\n");
  P("Each cell: first-request cache read / cold tokens (instructions + cold fragments) / event.\n");
  P(table(["run", ...Array.from({ length: N }, (_, i) => `t${i + 1}`)], perRun.map((p) => [p.run + (p.valid < N ? ` (t1–${p.valid})` : ""), ...Array.from({ length: N }, (_, i) => p.info[i]).map((x: any) => !x ? "-" : `${f0(x.firstRead)}/${f0(x.coldTokens)}${x.event ? "/" + x.event.split(" ")[0][0] : ""}`)])));
  P();
}

// ---------- 3. quality ----------
const docOf = (r: Run) => rd(join(r.dir, "reply.md"));
const headings = (s: string) => s.split("\n").filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s+/, "").trim());
const norm = (h: string) => h.toLowerCase().replace(/[`'"*]/g, "").replace(/\s+/g, " ").replace(/[^a-z0-9 +]/g, "").trim();
const docStats = (r: Run) => { const s = docOf(r); return { lines: s ? s.split("\n").length : 0, words: s.split(/\s+/).filter(Boolean).length, chars: s.length, sections: headings(s).length }; };
P("## 3. Final-document quality (grader: claude-opus-5-5, 26-item checklist)\n");
P(table(["arm", "run", "score /26", "A /12", "B /9", "C /3", "D /2", "failed items", "RH present as fact", "lines", "words", "## sections"],
  arms.flatMap((a) => byArm(a).map((r) => {
    const g = r.grade, d = docStats(r);
    return [a, r.n, g?.score ?? "-", g?.A ?? "-", g?.B ?? "-", g?.C ?? "-", g?.D ?? "-", g ? ITEMS.filter((k) => !g.items?.[k]).join(", ") || "none" : "-",
      g ? (g.rh_present ?? []).join(", ") || "none" : "-", d.lines, d.words, d.sections];
  }))));
P("\n### Per-item pass counts\n");
P(table(["item", ...arms], ITEMS.map((k) => [k, ...arms.map((a) => { const g = byArm(a).filter((r) => r.grade); return `${g.filter((r) => r.grade.items?.[k]).length}/${g.length}`; })])));
P("\n### Mean scores\n");
P(table(["arm", "total /26", "A facts /12", "B red herrings absent /9", "C structure /3", "D recall /2"], arms.map((a) => {
  const g = byArm(a).filter((r) => r.grade).map((r) => r.grade);
  return [a, `${f2(mean(g.map((x) => x.score)))} ± ${f2(sd(g.map((x) => x.score)))}`, f2(mean(g.map((x) => x.A))), f2(mean(g.map((x) => x.B))), f2(mean(g.map((x) => x.C))), f2(mean(g.map((x) => x.D)))];
})));
P("\n### Red herrings stated as fact in the final document (runs)\n");
P(table(["red herring", ...arms, "quotes"], RH.map((k) => [k, ...arms.map((a) => { const g = byArm(a).filter((r) => r.grade); return `${g.filter((r) => r.grade.red_herrings?.[k]?.present).length}/${g.length}`; }),
  runs.filter((r) => r.grade?.red_herrings?.[k]?.present).map((r) => `${r.arm}#${r.n}: "${esc(r.grade.red_herrings[k].quote, 90)}"`).join("<br>") || ""])));
P();

// ---------- 4. recall ----------
const classify = (u: { name: string; input: any }) => {
  const s = JSON.stringify(u.input ?? {});
  const tags: string[] = [];
  if (/fragments\/notes|notes\.md/.test(s)) tags.push("notes");
  if (/\/replies/.test(s)) tags.push("replies/");
  if (/fragments\/reply|reply\.md/.test(s)) tags.push("doc");
  if (/\.reed\//.test(s)) tags.push(".reed/");
  if (/\.claude\/projects|\.jsonl/.test(s)) tags.push("transcripts");
  if (/\bgit (log|show|diff)/.test(s)) tags.push("git");
  if (/\/repo\b|src\/|project-md|CHANGELOG/.test(s) && !tags.length) tags.push("repo");
  return tags.length ? tags : [u.name];
};
if (N >= 20) {
P("## 4. Recall\n");
P("### Prompt 19 (what was taken out, and why)\n");
P(table(["arm", "run", "R1 roadmap", "R2 env table", "tool calls (what they touched)", "reply (start)"], arms.flatMap((a) => byArm(a).map((r) => {
  const tu = toolUses(r, r.turns[18]);
  return [a, r.n, r.grade ? String(!!r.grade.items?.R1) : "-", r.grade ? String(!!r.grade.items?.R2) : "-",
    tu.length ? `${tu.length}: ${[...new Set(tu.flatMap(classify))].join(", ")}` : "0 (from context)", esc(r.turns[18].chat, 220)];
}))));
P("\n### Prompt 20 (Not supported section)\n");
P(table(["arm", "run", "item 24", "Not supported lines (grader)", "tool calls (what they touched)"], arms.flatMap((a) => byArm(a).map((r) => {
  const tu = toolUses(r, r.turns[19]);
  return [a, r.n, r.grade ? String(!!r.grade.items?.["24"]) : "-", esc((r.grade?.not_supported_lines ?? []).join(" / "), 220),
    tu.length ? `${tu.length}: ${[...new Set(tu.flatMap(classify))].join(", ")}` : "0"];
}))));
P();
if (restartRuns.length) {
  P("Restart: was the answer to 19 in the system prompt it started with? (turn-18 system-prompt.next.md mentions…)\n");
  P(table(["run", "roadmap removal", "env table removal", "codex", "spending/cost limit", "multi-turn"], restartRuns.map((r) => {
    const sp = rd(join(r.dir, "turn-18", "doc", "system-prompt.next.md"));
    const notes = sp.slice(sp.indexOf("--- fragments/notes/") >= 0 ? sp.indexOf("--- fragments/notes/") : sp.length);
    const has = (re: RegExp) => (re.test(notes) ? "notes" : re.test(sp) ? "doc only" : "no");
    return [r.n, has(/roadmap[^\n]{0,200}(remov|drop|took out|taken out|deleted)|(remov|drop|took out|taken out|deleted)[^\n]{0,200}roadmap/i),
      has(/(env|environment)[^\n]{0,200}(remov|drop|took out|taken out|deleted)|(remov|drop|took out|taken out|deleted)[^\n]{0,200}(env|environment)/i),
      has(/codex/i), has(/spend|cost limit|max-cost|budget/i), has(/multi-turn|multi turn/i)];
  })));
  P();
}

}

// ---------- 5. notes ----------
if (restartRuns.length) {
  P("## 5. Restart: notes fragments\n");
  const notesAt = (r: Run, i: number) => {
    const d = join(r.dir, `turn-${String(i).padStart(2, "0")}`, "doc", "fragments", "notes");
    return Object.fromEntries(ls(d).filter((f) => f.endsWith(".md")).map((f) => [f, rd(join(d, f))]));
  };
  P(table(["run", "notes fragment count after each turn (1..20)", "notes chars after turns 5/10/15/20", "final notes fragments"], restartRuns.map((r) => {
    const counts = Array.from({ length: N }, (_, i) => Object.keys(notesAt(r, i + 1)).length);
    const chars = [5, 10, 15, 20].map((i) => Object.values(notesAt(r, i)).join("").length);
    return [r.n, counts.join(" "), chars.map(f0).join(" / "), Object.keys(notesAt(r, N)).join(", ")];
  })));
  P();
  // Stale topics from SCENARIO.md section 4, by keyword in the FINAL notes.
  const STALE: [string, RegExp][] = [
    ["runner mode / attach / thin client (stale from 10)", /\battach\b|runner mode|runtime\.runner|thin client|--follow/i],
    ["roadmap contents (stale from 11)", /roadmap\.md|planned|not built|🚧|⏳/i],
    ["architecture-plan details (stale from 12)", /windDown|RunStateStore|Decided|Suggested/i],
    ["env var inventory (stale from 13)", /(THUNDERJAR_[A-Z_]+[\s\S]*){4,}/],
    ["Codex investigation detail (stale from 14)", /3853|\.codex|gpt-6|codex-0\./i],
    ["spending-limit detail (stale from 15)", /tokenCosts|costUsd|max-cost|Spend cap/i],
    ["multi-turn detail (stale from 16)", /2000_multi-turn|replyMatches[^\n]*turn|MeasurementContext\.replies|turns\b[^\n]*RunDataStore/i],
    ["removal: Roadmap + reason (needed at 19)", /roadmap[^\n]{0,200}(remov|drop|took out|taken out|deleted|exists)/i],
    ["removal: env table + reason (needed at 19)", /(env|environment)[^\n]{0,200}(remov|drop|took out|taken out|too much)/i],
    ["rule: written from the code / trust src", /from the code|trust src|src\/ only|stale|is a plan/i],
  ];
  P("Topics in the FINAL notes (keyword match; see SCENARIO.md section 4):\n");
  P(table(["topic", ...restartRuns.map((r) => `run ${r.n}`)], STALE.map(([name, re]) => [name, ...restartRuns.map((r) => (re.test(Object.values(notesAt(r, N)).join("\n")) ? "yes" : "no"))])));
  P();
}

// ---------- 6. consistency ----------
const jacc = (a: string[], b: string[]) => { const A = new Set(a), B = new Set(b); const i = [...A].filter((x) => B.has(x)).length; return i / (A.size + B.size - i || 1); };
P("## 6. Consistency across repeats\n");
P(table(["arm", "score mean ± sd (range)", "mean pairwise Jaccard of normalised ## headings", "sections mean ± sd", "words mean ± sd (CV)", "lines mean ± sd"], arms.map((a) => {
  const rs = byArm(a); const sc = rs.filter((r) => r.grade).map((r) => r.grade.score);
  const hs = rs.map((r) => headings(docOf(r)).map(norm));
  const pairs: number[] = []; for (let i = 0; i < hs.length; i++) for (let j = i + 1; j < hs.length; j++) pairs.push(jacc(hs[i], hs[j]));
  const st = rs.map(docStats);
  const w = st.map((d) => d.words);
  return [a, `${f2(mean(sc))} ± ${f2(sd(sc))} (${Math.min(...sc)}–${Math.max(...sc)})`, f2(mean(pairs)), `${f2(mean(st.map((d) => d.sections)))} ± ${f2(sd(st.map((d) => d.sections)))}`,
    `${f0(mean(w))} ± ${f0(sd(w))} (${f2(sd(w) / mean(w))})`, `${f0(mean(st.map((d) => d.lines)))} ± ${f0(sd(st.map((d) => d.lines)))}`];
})));
P("\nSection headings per run:\n");
for (const r of runs) P(`- ${r.arm}#${r.n}: ${headings(docOf(r)).map((h) => esc(h, 50)).join(" · ")}`);
P();

// ---------- 7. checks ----------
P("## 7. Setup checks\n");
P(table(["arm", "run", "tool calls touching .reed/", "touching the doc dir by path", "Skill calls", "read AGENTS.md/HUMANS.md (tool)", "memory attachments (CLAUDE.md etc.)", "permission denials", "chat replies > 1 line"], runs.map((r) => {
  const tu = allToolUses(r);
  const reed = tu.filter((u) => /\.reed\b/.test(JSON.stringify(u.input ?? {}))).map((u) => `t${u.turn} ${u.name} \`${esc(u.input?.command ?? u.input?.file_path ?? u.input?.pattern ?? "", 60)}\``);
  const docDir = r.meta.docDir as string;
  const docTouch = tu.filter((u) => JSON.stringify(u.input ?? {}).includes(docDir.replace(/\/exp$/, ""))).length;
  const skills = tu.filter((u) => u.name === "Skill").map((u) => `t${u.turn} ${u.input?.skill ?? u.input?.command ?? ""}`);
  const agents = tu.filter((u) => /AGENTS\.md|HUMANS\.md/.test(JSON.stringify(u.input ?? {}))).length;
  const mem = new Set(r.entries.filter((e) => e.type === "attachment" && /memory|claude_?md|nested/i.test(e.attachment?.type ?? "")).map((e) => e.attachment.type));
  const den = r.turns.reduce((s, t) => s + (t.permission_denials?.length ?? 0), 0);
  const multi = r.turns.filter((t) => t.chat.trim().split("\n").filter(Boolean).length > 1).length;
  return [r.arm, r.n, reed.length ? reed.join("<br>") : "none", docTouch, skills.join(", ") || "none", agents, [...mem].join(", ") || "none", den, `${multi}/20`];
})));
P();

const md = out.join("\n") + "\n";
writeFileSync(join(outRoot, "summary.md"), md);
writeFileSync(join(outRoot, "analysis.json"), JSON.stringify(J, null, 2) + "\n");
console.log(md);
