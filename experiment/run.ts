#!/usr/bin/env bun
// Runs the 10-prompt experiment for a list of arms.
//
//   bun experiment/run.ts --arms baseline,origin/main,origin/concept/fragments --repeats 3 [--parallel 4]
//                         [--prompts 10] [--out experiment/results] [--max-cost 5] [--bash full|restricted]
//
// An arm is "baseline" or a git ref of the reed repo (optionally "label=ref"). Results go to
// <out>/<label>/<n>/ with n = next free run number for that arm.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PROMPTS, REPO, RESULTS, SCRATCH, childEnv, ls, parseArm } from "./common";

const MODEL = "claude-sonnet-5-5";
const BASELINE_PROMPT = `Keep your answer in the file reply.md in the current working directory.
- reply.md is the user's answer. It is the current state, not a transcript.
  Edit it in place: fold new requests into the existing structure
  (add a column, fix a row) rather than appending sections.
- Your chat reply is one line saying what changed. Never put the
  answer in chat.`;
// --bash full: every Bash command is pre-approved (agents edit fragments with rm/sed/python and run
//   `cd <dir> && git log`, which prefix rules deny). --bash restricted: only git/ls (the pilot setting).
const BASH_ALLOW: Record<string, string> = { full: "Bash", restricted: "Bash(git:*),Bash(ls:*)" };

// ---------- args ----------
const argv = process.argv.slice(2);
const opt = (name: string, d?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : d; };
const arms = (opt("arms") ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(parseArm);
const repeats = Number(opt("repeats", "1"));
const parallel = Number(opt("parallel", "4"));
const nPrompts = Number(opt("prompts", String(PROMPTS.length)));
const outRoot = resolve(opt("out", RESULTS)!);
const maxCost = Number(opt("max-cost", "5"));
const bashMode = opt("bash", "full")!;
if (!BASH_ALLOW[bashMode]) { console.error("--bash must be full or restricted"); process.exit(2); }
const TOOL_ARGS = [
  "--tools", "Read,Write,Edit,Glob,Grep,Bash",
  "--allowedTools", `Read,Write,Edit,Glob,Grep,${BASH_ALLOW[bashMode]}`,
  "--disallowedTools", "WebSearch,WebFetch,Task,Agent",
];
if (!arms.length) { console.error("usage: bun experiment/run.ts --arms baseline,origin/main[,label=ref...] --repeats N"); process.exit(2); }

const sh = (cmd: string[], cwd?: string, env?: Record<string, string>) => {
  const p = Bun.spawnSync(cmd, { cwd, env: env ?? (process.env as any) });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
};
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);

// ---------- per-ref worktree ----------
function prepareRef(label: string, ref: string): { wt: string; sha: string } {
  const sha = sh(["git", "-C", REPO, "rev-parse", `${ref}^{commit}`]);
  const wt = join(SCRATCH, "worktrees", label);
  if (!existsSync(wt)) sh(["git", "-C", REPO, "worktree", "add", "--detach", wt, sha]);
  else sh(["git", "-C", wt, "checkout", "--detach", "--force", sha]);
  if (!existsSync(join(wt, "node_modules"))) sh(["bun", "install"], wt);
  return { wt, sha };
}

/** The ref's .claude/settings.json with $CLAUDE_PROJECT_DIR script paths pointing at the ref worktree. */
function settingsFor(wt: string): any {
  const s = JSON.parse(readFileSync(join(wt, ".claude", "settings.json"), "utf8"));
  delete s.statusLine;
  for (const groups of Object.values<any>(s.hooks ?? {}))
    for (const g of groups) for (const h of g.hooks ?? [])
      if (typeof h.command === "string") h.command = h.command.replaceAll("$CLAUDE_PROJECT_DIR", wt).replaceAll("${CLAUDE_PROJECT_DIR}", wt);
  return s;
}

// ---------- transcript: per-API-request usage ----------
function transcriptPath(home: string, sessionId: string): string | null {
  const root = join(home, ".claude", "projects");
  for (const d of ls(root)) { const p = join(root, d, `${sessionId}.jsonl`); if (existsSync(p)) return p; }
  return null;
}
function requestsIn(path: string | null, seen: Set<string>) {
  if (!path) return [];
  const byId = new Map<string, any>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant" || !e.message?.usage) continue;
    const id = e.message.id ?? e.requestId ?? e.uuid;
    if (seen.has(id)) continue;
    byId.set(id, { id, model: e.message.model, ...pickUsage(e.message.usage) });
  }
  for (const id of byId.keys()) seen.add(id);
  return [...byId.values()];
}
const pickUsage = (u: any) => ({
  input_tokens: u?.input_tokens ?? 0,
  cache_read_input_tokens: u?.cache_read_input_tokens ?? 0,
  cache_creation_input_tokens: u?.cache_creation_input_tokens ?? 0,
  output_tokens: u?.output_tokens ?? 0,
});

// ---------- one run ----------
async function claude(args: string[], cwd: string, env: Record<string, string>) {
  const p = Bun.spawn(["claude", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), 20 * 60_000);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited; clearTimeout(timer);
  let json: any = null;
  try { json = JSON.parse(out); } catch {}
  return { json, out, err, code: p.exitCode };
}

async function runOne(arm: { label: string; ref: string | null }, n: number, refInfo?: { wt: string; sha: string }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = join(SCRATCH, "runs", arm.label, `${n}-${stamp}`);
  const home = join(SCRATCH, "homes", arm.label, `${n}-${stamp}`);
  const res = join(outRoot, arm.label, String(n));
  mkdirSync(runDir, { recursive: true }); mkdirSync(home, { recursive: true }); mkdirSync(res, { recursive: true });
  const env = childEnv(home, { CLAUDE_PROJECT_DIR: runDir });
  const meta: any = { arm: arm.label, ref: arm.ref, sha: refInfo?.sha ?? null, run: n, runDir, model: MODEL, bash: bashMode, toolArgs: TOOL_ARGS, started: new Date().toISOString(), turns: [], status: "running" };
  const saveMeta = () => writeFileSync(join(res, "run.json"), JSON.stringify(meta, null, 2) + "\n");

  // Project setup.
  let docDir = runDir; // where reply.md lives
  if (refInfo) {
    mkdirSync(join(runDir, ".claude"), { recursive: true });
    writeFileSync(join(runDir, ".claude", "settings.json"), JSON.stringify(settingsFor(refInfo.wt), null, 2) + "\n");
    const rc = join(refInfo.wt, ".reed-rc.ts");
    if (existsSync(rc)) cpSync(rc, join(runDir, ".reed-rc.ts"));
    const p = Bun.spawnSync(["bun", join(refInfo.wt, "src", "hooks", "user-prompt-submit.ts")], {
      cwd: runDir, env, stdin: Buffer.from(JSON.stringify({ prompt: "/reed-new exp" })),
    });
    meta.reedNew = p.stdout.toString().trim();
    const root = Bun.spawnSync(["bun", "-e", `import { sessionsRoot } from ${JSON.stringify(join(refInfo.wt, "src", "state.ts"))}; console.log(await sessionsRoot());`], { cwd: runDir, env });
    docDir = join(root.stdout.toString().trim(), "exp");
    if (!existsSync(docDir)) throw new Error(`${arm.label}#${n}: /reed-new did not create ${docDir}: ${meta.reedNew} ${p.stderr}`);
  }
  meta.docDir = docDir;
  saveMeta();

  const snapshot = (dest: string, withReplies = false) => {
    mkdirSync(dest, { recursive: true });
    if (!refInfo) { if (existsSync(join(runDir, "reply.md"))) cpSync(join(runDir, "reply.md"), join(dest, "reply.md")); return; }
    cpSync(docDir, dest, { recursive: true, filter: (src) =>
      !src.startsWith(join(docDir, ".git")) && (withReplies || !src.startsWith(join(docDir, "replies"))) });
  };

  let sessionId: string | null = null;
  const seen = new Set<string>();
  let total = 0;
  let prevSession: string | null = null, prevCum = 0; // with --resume, total_cost_usd is cumulative over the session
  for (let i = 0; i < nPrompts; i++) {
    const prompt = PROMPTS[i];
    const args = ["-p", prompt, "--model", MODEL, "--output-format", "json", "--permission-mode", "acceptEdits", ...TOOL_ARGS];
    if (!refInfo) { args.push("--append-system-prompt", BASELINE_PROMPT); if (sessionId) args.push("--resume", sessionId); }
    const t0 = Date.now();
    const r = await claude(args, runDir, env);
    const td = join(res, `turn-${String(i + 1).padStart(2, "0")}`);
    mkdirSync(td, { recursive: true });
    if (!r.json) {
      writeFileSync(join(td, "error.txt"), `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`);
      meta.status = `failed at turn ${i + 1}`; saveMeta();
      log(`${arm.label}#${n} turn ${i + 1} FAILED (exit ${r.code})`);
      return meta;
    }
    const j = r.json;
    if (!refInfo) sessionId = j.session_id;
    const tp = transcriptPath(home, j.session_id);
    const requests = requestsIn(tp, seen);
    const m = {
      turn: i + 1, prompt, session_id: j.session_id, is_error: j.is_error, subtype: j.subtype,
      turn_cost_usd: (j.total_cost_usd ?? 0) - (j.session_id === prevSession ? prevCum : 0),
      total_cost_usd: j.total_cost_usd, num_turns: j.num_turns, duration_ms: j.duration_ms, wall_ms: Date.now() - t0,
      usage: pickUsage(j.usage), iterations: j.usage?.iterations ?? [], requests,
      permission_denials: j.permission_denials ?? [], raw: j,
    };
    total += m.turn_cost_usd; prevSession = j.session_id; prevCum = j.total_cost_usd ?? 0;
    writeFileSync(join(td, "metrics.json"), JSON.stringify(m, null, 2) + "\n");
    writeFileSync(join(td, "chat.txt"), (j.result ?? "") + "\n");
    snapshot(join(td, "doc"));
    meta.turns.push({ turn: i + 1, cost: m.turn_cost_usd, ...m.usage, num_turns: j.num_turns, requests: requests.length, is_error: j.is_error });
    meta.total_cost_usd = total; saveMeta();
    log(`${arm.label}#${n} turn ${i + 1}: $${m.turn_cost_usd.toFixed(3)} (run $${total.toFixed(2)}) ${String(j.result ?? "").slice(0, 90).replace(/\n/g, " ")}`);
    if (total > maxCost) { meta.status = `aborted: cost $${total.toFixed(2)} > $${maxCost}`; saveMeta(); log(`${arm.label}#${n} ${meta.status}`); return meta; }
  }
  // Final artefacts.
  snapshot(join(res, "final"), true);
  if (existsSync(join(runDir, ".reed"))) cpSync(join(runDir, ".reed"), join(res, "final", ".reed"), { recursive: true });
  const tdir = join(res, "transcripts"); mkdirSync(tdir, { recursive: true });
  for (const d of ls(join(home, ".claude", "projects"))) cpSync(join(home, ".claude", "projects", d), tdir, { recursive: true });
  Bun.spawnSync(["bash", "-c", 'find . -name "*.jsonl" -exec gzip -9 {} +'], { cwd: tdir }); // keep the repo small
  if (existsSync(join(docDir, ".git"))) {
    const g = Bun.spawnSync(["git", "-C", docDir, "log", "--stat", "--format=commit %H%n%ad%n%n%B"]);
    writeFileSync(join(res, "final", "git-log.txt"), g.stdout.toString());
  }
  const finalReply = join(docDir, "reply.md");
  if (existsSync(finalReply)) cpSync(finalReply, join(res, "reply.md"));
  meta.status = "done"; meta.finished = new Date().toISOString(); saveMeta();
  log(`${arm.label}#${n} done, $${total.toFixed(2)}`);
  return meta;
}

// ---------- schedule ----------
const perArm: (() => Promise<any>)[][] = [];
for (const arm of arms) {
  const armJobs: (() => Promise<any>)[] = []; perArm.push(armJobs);
  const refInfo = arm.ref ? prepareRef(arm.label, arm.ref) : undefined;
  if (refInfo) log(`${arm.label}: ${arm.ref} @ ${refInfo.sha.slice(0, 10)} in ${refInfo.wt}`);
  const taken = ls(join(outRoot, arm.label)).map(Number).filter((x) => x > 0);
  let next = taken.length ? Math.max(...taken) + 1 : 1;
  for (let r = 0; r < repeats; r++) {
    const n = next++;
    mkdirSync(join(outRoot, arm.label, String(n)), { recursive: true }); // reserve
    armJobs.push(() => runOne(arm, n, refInfo).catch((e) => { log(`${arm.label}#${n} error: ${e}`); return { error: String(e) }; }));
  }
}
// Interleave arms so parallel slots mix arms.
const jobs = Array.from({ length: Math.max(...perArm.map((a) => a.length)) }, (_, i) => perArm.map((a) => a[i]).filter(Boolean)).flat();
let k = 0;
await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
  while (k < jobs.length) await jobs[k++]();
}));
log("all done");
