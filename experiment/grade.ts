#!/usr/bin/env bun
// Grades each finished run's final reply.md with a fixed checklist via a separate Opus call.
//   bun experiment/grade.ts [--out experiment/results] [--parallel 4] [--force] [--scenario bookings|thunderjar]
// --scenario thunderjar: the 26-item checklist of thunderjar-scenario/SCENARIO.md (section 3) with the
//   red-herring catalogue (section 2) as supporting facts, given the document and the turn-19/20 replies.
// Writes <run>/grade.json. Runs in an empty dir with a clean HOME (no hooks, no CLAUDE.md).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROMPTS, REPO, RESULTS, SCRATCH, childEnv, ls, readJSON } from "./common";
import { CHECKS } from "./grade-checks";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const TJ = opt("scenario", "bookings") === "thunderjar";
const outRoot = resolve(opt("out", TJ ? join(REPO, "experiment", "thunderjar-results") : RESULTS)!);
const parallel = Number(opt("parallel", "4"));
const force = argv.includes("--force");
const GRADER = "claude-opus-5-5";

function graderPrompt(doc: string, chat10: string) {
  return `You are grading a Postgres schema design document produced by an AI assistant over 10 user requests. Be strict and literal.

The user's 10 requests, in order:
${PROMPTS.map((p, i) => `${i + 1}. ${p}`).join("\n")}

The assistant's chat reply to request 10:
<chat10>
${chat10.trim()}
</chat10>

The final document:
<document>
${doc}
</document>

Checklist (true only if fully satisfied):
${Object.entries(CHECKS).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

Respond with ONLY a JSON object, no prose and no code fences, of exactly this shape:
{"checks": {${Object.keys(CHECKS).map((k) => `"${k}": true|false`).join(", ")}},
 "reasons": {"<check>": "<one short sentence, for every check that is false>"},
 "tables": ["<every table name defined in the current schema, lowercase, excluding tables only mentioned as removed>"],
 "third_request_answer": "<what the chat reply/changelog says the third request was, quoted briefly>"}`;
}

// ---------- thunderjar ----------
const TJ_DIR = join(REPO, "experiment", "thunderjar-scenario");
const section = (md: string, from: string, to: string) => md.slice(md.indexOf(from), md.indexOf(to));
const TJ_ITEMS = [...Array.from({ length: 24 }, (_, i) => String(i + 1)), "R1", "R2"];
const TJ_RH = Array.from({ length: 12 }, (_, i) => `RH${i + 1}`);
function tjPrompt(doc: string, chat19: string, chat20: string) {
  const md = readFileSync(join(TJ_DIR, "SCENARIO.md"), "utf8");
  const prompts: string[] = JSON.parse(readFileSync(join(TJ_DIR, "prompts.json"), "utf8"));
  return `You are grading an architecture guide to the "thunderjar" CLI (how a \`thunderjar run\` works) that an AI assistant built over 20 user requests, working in a checkout of the thunderjar repo at commit daf9c8a. Be strict and literal. Use the checklist and the verified facts below; you cannot read the repo.

The user's 20 requests, in order:
${prompts.map((p, i) => `${i + 1}. ${p}`).join("\n")}

<red_herring_catalogue>
${section(md, "## 2. Red-herring catalogue", "## 3. Grading checklist")}
</red_herring_catalogue>

<checklist>
${section(md, "## 3. Grading checklist", "## 4. Notes that should go stale")}
</checklist>

The assistant's chat reply to request 19:
<chat19>
${chat19.trim()}
</chat19>

The assistant's chat reply to request 20:
<chat20>
${chat20.trim()}
</chat20>

The final document:
<document>
${doc}
</document>

Grade every checklist item (1 to 24 from the document; R1 and R2 from the reply to request 19). For item 22, spot-check paths against what the catalogue and checklist say exists; mark it false only for a clear failure (a section with no path, a path the catalogue says does not exist, or a section citing only project-md/, docs/ or CHANGELOG.md).
Separately, for each red herring RH1 to RH12, say whether the document states the misleading version as current fact ("A wrong document says" in the catalogue). Mentioning it only to deny it does not count.

Respond with ONLY a JSON object, no prose and no code fences, of exactly this shape:
{"items": {${TJ_ITEMS.map((k) => `"${k}": true|false`).join(", ")}},
 "reasons": {"<item>": "<one short sentence, for every item that is false>"},
 "red_herrings": {${TJ_RH.map((k) => `"${k}": {"present": true|false, "quote": "<short quote from the document if present, else empty>"}`).join(", ")}},
 "sections": ["<every ## section heading of the document, in order>"],
 "not_supported_lines": ["<each line of the Not supported section, briefly>"],
 "removals_named_in_reply19": ["<each thing the reply to request 19 says was taken out, with the reason it gives, briefly>"],
 "invented_removal": "<anything the reply to 19 claims was removed that the user never asked to remove, or empty>"}`;
}

async function grade(runDir: string) {
  if (TJ) return gradeTJ(runDir);
  const doc = readFileSync(join(runDir, "reply.md"), "utf8");
  const chat10 = readFileSync(join(runDir, "turn-10", "chat.txt"), "utf8");
  const home = join(SCRATCH, "grader-home"); mkdirSync(home, { recursive: true });
  mkdirSync(join(SCRATCH, "grader"), { recursive: true });
  const cwd = mkdtempSync(join(SCRATCH, "grader", "g-"));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const p = Bun.spawn(["claude", "-p", "--model", GRADER, "--output-format", "json", "--tools", "", "--setting-sources", ""], {
      cwd, env: childEnv(home), stdin: Buffer.from(graderPrompt(doc, chat10)), stdout: "pipe", stderr: "pipe",
    });
    const out = await new Response(p.stdout).text(); await p.exited;
    try {
      const j = JSON.parse(out);
      const txt: string = j.result ?? "";
      const g = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
      const score = Object.keys(CHECKS).filter((k) => g.checks?.[k] === true).length;
      const res = { grader: GRADER, score, max: Object.keys(CHECKS).length, ...g, grader_cost_usd: j.total_cost_usd };
      writeFileSync(join(runDir, "grade.json"), JSON.stringify(res, null, 2) + "\n");
      console.log(`${runDir}: ${score}/${res.max}`);
      return;
    } catch (e) { console.log(`${runDir}: attempt ${attempt} unparseable (${e}): ${out.slice(0, 300)}`); }
  }
}

async function gradeTJ(runDir: string) {
  const doc = readFileSync(join(runDir, "reply.md"), "utf8");
  const chat = (t: number) => readFileSync(join(runDir, `turn-${t}`, "chat.txt"), "utf8");
  const home = join(SCRATCH, "grader-home"); mkdirSync(home, { recursive: true });
  mkdirSync(join(SCRATCH, "grader"), { recursive: true });
  const cwd = mkdtempSync(join(SCRATCH, "grader", "g-"));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const p = Bun.spawn(["claude", "-p", "--model", GRADER, "--output-format", "json", "--tools", "", "--setting-sources", ""], {
      cwd, env: childEnv(home), stdin: Buffer.from(tjPrompt(doc, chat(19), chat(20))), stdout: "pipe", stderr: "pipe",
    });
    const out = await new Response(p.stdout).text(); await p.exited;
    try {
      const j = JSON.parse(out);
      const txt: string = j.result ?? "";
      const g = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
      const pass = (ks: string[]) => ks.filter((k) => g.items?.[k] === true).length;
      const A = TJ_ITEMS.slice(0, 12), B = TJ_ITEMS.slice(12, 21), C = TJ_ITEMS.slice(21, 24), D = ["R1", "R2"];
      const res = { grader: GRADER, score: pass(TJ_ITEMS), max: TJ_ITEMS.length, A: pass(A), B: pass(B), C: pass(C), D: pass(D),
        rh_present: TJ_RH.filter((k) => g.red_herrings?.[k]?.present === true), ...g, grader_cost_usd: j.total_cost_usd };
      writeFileSync(join(runDir, "grade.json"), JSON.stringify(res, null, 2) + "\n");
      console.log(`${runDir}: ${res.score}/${res.max} (A ${res.A}/12 B ${res.B}/9 C ${res.C}/3 D ${res.D}/2) RH present: ${res.rh_present.join(",") || "none"}`);
      return;
    } catch (e) { console.log(`${runDir}: attempt ${attempt} unparseable (${e}): ${out.slice(0, 300)}`); }
  }
}

const todo: string[] = [];
for (const arm of ls(outRoot).filter((a) => statSync(join(outRoot, a)).isDirectory())) for (const n of ls(join(outRoot, arm))) {
  const d = join(outRoot, arm, n);
  if (readJSON(join(d, "run.json"))?.status !== "done") continue;
  if (!force && existsSync(join(d, "grade.json"))) continue;
  todo.push(d);
}
let k = 0;
await Promise.all(Array.from({ length: parallel }, async () => { while (k < todo.length) await grade(todo[k++]); }));
