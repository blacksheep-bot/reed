#!/usr/bin/env bun
// Aggregates results into markdown tables: bun experiment/analyze.ts [--out experiment/results] > summary.md
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RESULTS, ls, readJSON } from "./common";
import { CHECKS } from "./grade-checks";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const outRoot = resolve(opt("out", RESULTS)!);
const ORDER = ["baseline", "main", "concept-fragments", "concept-note-votes", "concept-commit-history", "concept-combined"];

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const sd = (a: number[]) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const f0 = (x: number) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "-");
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "-");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "-");
const table = (head: string[], rows: (string | number)[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

/** Transcripts are stored gzipped in the repo. */
const readText = (p: string) => (p.endsWith(".gz") ? new TextDecoder().decode(Bun.gunzipSync(readFileSync(p))) : readFileSync(p, "utf8"));
interface Run { arm: string; n: string; dir: string; meta: any; turns: any[]; grade: any; transcripts: string }
const runs: Run[] = [];
for (const arm of ls(outRoot).filter((a) => statSync(join(outRoot, a)).isDirectory())) for (const n of ls(join(outRoot, arm)).filter((x) => /^\d+$/.test(x)).sort((a, b) => +a - +b)) {
  const dir = join(outRoot, arm, n);
  const meta = readJSON(join(dir, "run.json"));
  if (meta?.status !== "done") continue;
  const turns = ls(dir).filter((d) => d.startsWith("turn-")).sort().map((t) => ({ ...readJSON(join(dir, t, "metrics.json")), dir: join(dir, t) }));
  // total_cost_usd is cumulative across --resume'd invocations of one session: per-prompt cost is the difference.
  turns.forEach((t, i) => { const p = turns[i - 1]; t.cost = (t.total_cost_usd ?? 0) - (p && p.session_id === t.session_id ? p.total_cost_usd ?? 0 : 0); });
  runs.push({ arm, n, dir, meta, turns, grade: readJSON(join(dir, "grade.json")), transcripts: join(dir, "transcripts") });
}
const arms = [...new Set(runs.map((r) => r.arm))].sort((a, b) => (ORDER.indexOf(a) + 99 * +(ORDER.indexOf(a) < 0)) - (ORDER.indexOf(b) + 99 * +(ORDER.indexOf(b) < 0)) || a.localeCompare(b));
const byArm = (a: string) => runs.filter((r) => r.arm === a);
const out: string[] = [];
const P = (s = "") => out.push(s);

// ---------- 1. cost ----------
P("## Cost and tokens per 10-prompt run\n");
P(table(["arm", "runs", "total cost $ mean ± sd", "min–max $", "input", "cache read", "cache write", "output", "agent turns (num_turns)", "wall min"],
  arms.map((a) => {
    const rs = byArm(a);
    const tot = (k: string) => rs.map((r) => r.turns.reduce((s, t) => s + (t.usage?.[k] ?? 0), 0));
    const cost = rs.map((r) => r.turns.reduce((s, t) => s + t.cost, 0));
    return [a, rs.length, `${f2(mean(cost))} ± ${f2(sd(cost))}`, `${f2(Math.min(...cost))}–${f2(Math.max(...cost))}`,
      f0(mean(tot("input_tokens"))), f0(mean(tot("cache_read_input_tokens"))), f0(mean(tot("cache_creation_input_tokens"))), f0(mean(tot("output_tokens"))),
      f0(mean(rs.map((r) => r.turns.reduce((s, t) => s + (t.num_turns ?? 0), 0)))),
      f2(mean(rs.map((r) => r.turns.reduce((s, t) => s + (t.wall_ms ?? 0), 0) / 60000)))];
  })));
P("\nTokens are summed over all API requests of all 10 prompts (means over runs). `input` is uncached input.\n");

const perTurn = (a: string, fn: (t: any) => number) => Array.from({ length: 10 }, (_, i) => mean(byArm(a).map((r) => r.turns[i]).filter(Boolean).map(fn)));
const crossTable = (title: string, fn: (t: any) => number, fmt = f0, note = "") => {
  P(`### ${title}\n`);
  if (note) P(note + "\n");
  P(table(["turn", ...arms], Array.from({ length: 10 }, (_, i) => [i + 1, ...arms.map((a) => fmt(perTurn(a, fn)[i]))])));
  P();
};
P("## Per-turn means (all arms)\n");
crossTable("Cost per prompt ($)", (t) => t.cost, f3);
crossTable("Cache-read tokens per prompt (sum over requests)", (t) => t.usage.cache_read_input_tokens);
crossTable("Cache-write tokens per prompt", (t) => t.usage.cache_creation_input_tokens);
crossTable("Uncached input tokens per prompt", (t) => t.usage.input_tokens);
crossTable("Output tokens per prompt", (t) => t.usage.output_tokens);
crossTable("num_turns per prompt (agent turns, includes vote round where applicable)", (t) => t.num_turns, f2);
crossTable("API requests per prompt (from transcript)", (t) => t.requests?.length ?? NaN, f2);
const ctx = (r: any) => (r ? r.input_tokens + r.cache_read_input_tokens + r.cache_creation_input_tokens : NaN);
crossTable("Context size of the FIRST API request of the prompt (input+cache read+cache write)", (t) => ctx(t.requests?.[0]));
crossTable("Cache read on the FIRST API request of the prompt", (t) => t.requests?.[0]?.cache_read_input_tokens ?? NaN, f0,
  "For reed arms every prompt is a fresh process, so this is what the new session got from the prompt cache before doing anything.");
crossTable("Cache write on the FIRST API request of the prompt", (t) => t.requests?.[0]?.cache_creation_input_tokens ?? NaN);

// ---------- 2. quality ----------
const docStats = (r: Run) => {
  const p = join(r.dir, "reply.md");
  const s = existsSync(p) ? readFileSync(p, "utf8") : "";
  return { lines: s ? s.split("\n").length : 0, words: s.split(/\s+/).filter(Boolean).length, createTables: (s.match(/create\s+table/gi) ?? []).length };
};
P("## Final-document quality (grader: claude-opus-5-5, 12-point checklist)\n");
const keys = Object.keys(CHECKS);
P(table(["arm", "run", "score", "failed checks", "lines", "words", "tables (grader)", "CREATE TABLE count"],
  arms.flatMap((a) => byArm(a).map((r) => {
    const d = docStats(r);
    const g = r.grade;
    return [a, r.n, g ? `${g.score}/${g.max}` : "-", g ? keys.filter((k) => !g.checks?.[k]).join(", ") || "none" : "-", d.lines, d.words, g?.tables?.length ?? "-", d.createTables];
  }))));
P("\n### Checklist pass counts per arm\n");
P(table(["check", ...arms], keys.map((k) => [k, ...arms.map((a) => { const g = byArm(a).filter((r) => r.grade); return `${g.filter((r) => r.grade.checks?.[k]).length}/${g.length}`; })])));
P();

// ---------- 3. consistency ----------
const jacc = (a: string[], b: string[]) => { const A = new Set(a), B = new Set(b); const i = [...A].filter((x) => B.has(x)).length; return i / (A.size + B.size - i || 1); };
P("## Consistency across repeats\n");
P(table(["arm", "score mean ± sd (range)", "mean pairwise Jaccard of table-name sets", "tables mean ± sd", "lines mean ± sd (CV)", "words mean ± sd"],
  arms.map((a) => {
    const rs = byArm(a); const g = rs.filter((r) => r.grade);
    const sc = g.map((r) => r.grade.score);
    const ts = g.map((r) => (r.grade.tables ?? []).map((t: string) => t.toLowerCase()));
    const pairs: number[] = []; for (let i = 0; i < ts.length; i++) for (let j = i + 1; j < ts.length; j++) pairs.push(jacc(ts[i], ts[j]));
    const ls_ = rs.map((r) => docStats(r).lines), ws = rs.map((r) => docStats(r).words);
    return [a, `${f2(mean(sc))} ± ${f2(sd(sc))} (${Math.min(...sc)}–${Math.max(...sc)})`, f2(mean(pairs)),
      `${f2(mean(ts.map((t) => t.length)))} ± ${f2(sd(ts.map((t) => t.length)))}`,
      `${f0(mean(ls_))} ± ${f0(sd(ls_))} (${f2(sd(ls_) / mean(ls_))})`, `${f0(mean(ws))} ± ${f0(sd(ws))}`];
  })));
P();

// ---------- 4. turn 10: how did the agent recall request 3? ----------
function toolUses(r: Run, t: any): { name: string; input: any }[] {
  const ids = new Set((t.requests ?? []).map((q: any) => q.id));
  const out: { name: string; input: any }[] = [];
  for (const f of ls(r.transcripts).filter((f) => /\.jsonl(\.gz)?$/.test(f))) {
    for (const line of readText(join(r.transcripts, f)).split("\n")) {
      if (!line.includes('"tool_use"')) continue;
      let e: any; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== "assistant" || !ids.has(e.message?.id)) continue;
      for (const c of e.message.content ?? []) if (c.type === "tool_use") out.push({ name: c.name, input: c.input });
    }
  }
  return out;
}
P("## Prompt 10: recalling the third request\n");
P(table(["arm", "run", "grader: third_request", "ran git (Bash)", "looked at replies/", "tool calls", "what the agent said request 3 was"],
  arms.flatMap((a) => byArm(a).map((r) => {
    const t = r.turns[9]; const tu = toolUses(r, t);
    const git = tu.filter((u) => u.name === "Bash" && /\bgit\b/.test(u.input?.command ?? "")).map((u) => "`" + String(u.input.command).slice(0, 60).replace(/\|/g, "\\|") + "`");
    const rep = tu.filter((u) => JSON.stringify(u.input ?? {}).includes("replies"));
    return [a, r.n, r.grade ? String(!!r.grade.checks?.third_request) : "-", git.length ? git.join("<br>") : "no", rep.length ? `yes (${rep.map((u) => u.name).join(",")})` : "no",
      tu.length, String(r.grade?.third_request_answer ?? "").slice(0, 120).replace(/\|/g, "\\|").replace(/\n/g, " ")];
  }))));
P();

// ---------- 5. notes pruning ----------
const notesAt = (r: Run, i: number) => {
  const d = join(r.turns[i].dir, "doc", "fragments", "notes");
  return Object.fromEntries(ls(d).filter((f) => f.endsWith(".md")).map((f) => [f, readFileSync(join(d, f), "utf8")]));
};
const pruned = runs.filter((r) => existsSync(join(r.turns[0].dir, "doc", "fragments", "notes")));
if (pruned.length) {
  P("## Notes fragments over time (fragment-based arms)\n");
  P("Deleted = present after turn t-1, absent after turn t. `votes` if reed.log records a vote deletion of that file, otherwise the agent removed it. Tag-related = filename or content mentions tag.\n");
  const rows: any[] = [];
  for (const r of pruned) {
    const logTxt = existsSync(join(r.dir, "final", ".reed", "reed.log")) ? readFileSync(join(r.dir, "final", ".reed", "reed.log"), "utf8") : "";
    const voted = new Set([...logTxt.matchAll(/deleted notes fragment (\S+)/g)].map((m) => m[1]));
    const dels: string[] = []; let tagNotes: string[] = [];
    let prev: Record<string, string> = {};
    for (let i = 0; i < r.turns.length; i++) {
      const cur = notesAt(r, i);
      for (const f of Object.keys(prev)) if (!(f in cur)) {
        const tag = /tag/i.test(f + prev[f]);
        dels.push(`${f} @t${i + 1} (${voted.has(f) ? "votes" : "agent"}${tag ? ", tag" : ""})`);
      }
      prev = cur;
    }
    const final = notesAt(r, r.turns.length - 1);
    tagNotes = Object.entries(final).filter(([f, c]) => /\btag/i.test(f + c)).map(([f]) => f);
    const counts = r.turns.map((_, i) => Object.keys(notesAt(r, i)).length).join(" ");
    rows.push([r.arm, r.n, counts, dels.join("<br>") || "none", tagNotes.join(", ") || "none"]);
  }
  P(table(["arm", "run", "notes fragment count after each turn", "deleted fragments", "final notes fragments mentioning tag*"], rows));
  P();
}
P("## Final notes mentioning tagging (all reed arms)\n");
P(table(["arm", "run", "notes.md lines", "lines mentioning tag*"], runs.filter((r) => existsSync(join(r.dir, "final", "notes.md"))).map((r) => {
  const s = readFileSync(join(r.dir, "final", "notes.md"), "utf8");
  return [r.arm, r.n, s.split("\n").length, s.split("\n").filter((l) => /\btag/i.test(l)).length];
})));

const md = out.join("\n") + "\n";
writeFileSync(join(outRoot, "summary.md"), md);
console.log(md);

// ---------- 6. was the SessionStart context actually injected? ----------
// Claude Code persists large hook additionalContext to a file and injects only a ~2KB preview.
function sessionStartCtx(r: Run, t: any): string {
  let f = join(r.transcripts, `${t.session_id}.jsonl`);
  if (!existsSync(f)) f += ".gz";
  if (!existsSync(f)) return "?";
  for (const line of readText(f).split("\n")) {
    if (!line.includes("hook_additional_context")) continue;
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    const c = [e.attachment?.content ?? []].flat().join("");
    if (!c) continue;
    const m = c.match(/^<persisted-output>\s*Output too large \(([\d.]+\s*[KM]?B)\)/);
    return m ? `P ${m[1]}` : `${(c.length / 1024).toFixed(1)}KB`;
  }
  return "none";
}
const reedRuns = runs.filter((r) => r.arm !== "baseline");
if (reedRuns.length) {
  const o: string[] = [];
  o.push("## SessionStart context: injected inline or persisted to a file?\n");
  o.push("`P <size>` = Claude Code replaced the hook's additionalContext with a `<persisted-output>` notice (file path + 2KB preview), so the doc was NOT in the prompt; otherwise the inline size of the injected context.\n");
  o.push(table(["arm", "run", ...Array.from({ length: 10 }, (_, i) => `t${i + 1}`)], reedRuns.map((r) => [r.arm, r.n, ...r.turns.map((t) => sessionStartCtx(r, t))])));
  const md2 = o.join("\n") + "\n";
  writeFileSync(join(outRoot, "summary.md"), md + "\n" + md2);
  console.log(md2);
}
