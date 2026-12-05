#!/usr/bin/env bun
// Grades each finished run's final reply.md with a fixed checklist via a separate Opus call.
//   bun experiment/grade.ts [--out experiment/results] [--parallel 4] [--force]
// Writes <run>/grade.json. Runs in an empty dir with a clean HOME (no hooks, no CLAUDE.md).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROMPTS, RESULTS, SCRATCH, childEnv, ls, readJSON } from "./common";
import { CHECKS } from "./grade-checks";

const argv = process.argv.slice(2);
const opt = (n: string, d?: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const outRoot = resolve(opt("out", RESULTS)!);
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

async function grade(runDir: string) {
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

const todo: string[] = [];
for (const arm of ls(outRoot).filter((a) => statSync(join(outRoot, a)).isDirectory())) for (const n of ls(join(outRoot, arm))) {
  const d = join(outRoot, arm, n);
  if (readJSON(join(d, "run.json"))?.status !== "done") continue;
  if (!force && existsSync(join(d, "grade.json"))) continue;
  todo.push(d);
}
let k = 0;
await Promise.all(Array.from({ length: parallel }, async () => { while (k < todo.length) await grade(todo[k++]); }));
