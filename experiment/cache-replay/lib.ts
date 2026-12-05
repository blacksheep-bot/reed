// Shared code for the cache-replay experiment: load fragment snapshots, render
// requests in the three layouts, place cache markers, count tokens, simulate the cache.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { PROMPTS } from "../common";

export const HERE = import.meta.dir;
export const RESULTS = join(HERE, "results");
export const SNAP = resolve(HERE, "..", "results");
export const MODEL = "claude-sonnet-5-5";
export const KINDS = ["reply", "notes"] as const;
export { PROMPTS };

export const sha = (s: string) => createHash("sha1").update(s).digest("hex");

export interface Frag { key: string; content: string; lc: number; docIdx: number }
/** state[k] = fragments after turn k (k = 0 is the empty state before turn 1). */
export interface Seq { arm: string; run: string; states: Frag[][]; orderLines: string[]; touchMismatches: number }

function listFragments(dir: string): string[] {
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort(); } catch {}
  const order = existsSync(join(dir, "order.txt")) ? readFileSync(join(dir, "order.txt"), "utf8").split("\n").map((l) => l.trim()) : [];
  const listed = [...new Set(order)].filter((f) => files.includes(f));
  return [...listed, ...files.filter((f) => !listed.includes(f))];
}

/** Load a run; derive "last changed turn" by hashing raw fragment contents across consecutive snapshots. */
export function loadSeq(arm: string, run: string): Seq {
  const states: Frag[][] = [[]];
  const orderLines = ["reply order: (empty)\nnotes order: (empty)"];
  let prev = new Map<string, { h: string; lc: number }>();
  let touchMismatches = 0;
  for (let k = 1; k <= 10; k++) {
    const base = join(SNAP, arm, run, `turn-${String(k).padStart(2, "0")}`, "doc", "fragments");
    const cur = new Map<string, { h: string; lc: number }>();
    const frags: Frag[] = [];
    const ol: string[] = [];
    for (const kind of KINDS) {
      const names = listFragments(join(base, kind));
      ol.push(`${kind} order: ${names.join(", ") || "(empty)"}`);
      for (const f of names) {
        const key = `${kind}/${f}`;
        const raw = readFileSync(join(base, kind, f), "utf8");
        const h = sha(raw);
        const old = prev.get(key);
        const lc = old && old.h === h ? old.lc : k;
        cur.set(key, { h, lc });
        frags.push({ key, content: raw.trim(), lc, docIdx: frags.length });
      }
    }
    // cross-check against reed's own touch record
    const tp = join(base, ".touch.json");
    if (existsSync(tp)) {
      const t = JSON.parse(readFileSync(tp, "utf8"));
      for (const fr of frags) if (t.files[fr.key]?.turn !== fr.lc) touchMismatches++;
    }
    prev = cur;
    states.push(frags.filter((f) => f.content.length > 0));
    orderLines.push(ol.join("\n"));
  }
  return { arm, run, states, orderLines, touchMismatches };
}

// ---------- deterministic 10x filler ----------
function rng(seedStr: string) {
  let a = parseInt(sha(seedStr).slice(0, 8), 16) >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const GENERIC = ("the a table column index query row tenant business customer staff practitioner appointment payment refund deposit service " +
  "booking schedule constraint foreign key unique timestamp audit log soft delete recurrence rule exception status amount currency " +
  "migration backfill lookup join partial composite cascade restrict nullable default check trigger view report owner scope").split(" ");
/** Filler unique to (run, fragment key, turn the fragment last changed): constant while the fragment is unchanged. */
export function filler(seqId: string, f: Frag, factor: number): string {
  const r = rng(`${seqId}|${f.key}|${f.lc}`);
  const own = f.content.toLowerCase().match(/[a-z_]{3,}/g) ?? [];
  const vocab = [...new Set([...own, ...GENERIC])];
  const target = Math.round(f.content.length * (factor - 1) * 1.3); // x1.3: filler tokenizes denser than markdown, so ~10x tokens
  const out: string[] = [];
  let len = 0, n = 0;
  while (len < target) {
    const words = Array.from({ length: 10 + Math.floor(r() * 12) }, () => vocab[Math.floor(r() * vocab.length)]);
    const s = `- Design log ${f.key} r${f.lc}.${++n}: ${words.join(" ")}.`;
    out.push(s); len += s.length + 1;
  }
  return out.join("\n");
}

// ---------- rendering ----------
export type Layout = "L1" | "L2" | "L3";
export type Policy = "end" | "even" | "recency";
export interface Block { text: string; lc: number }

export function renderFrag(seqId: string, f: Frag, scale: number): string {
  const body = scale > 1 ? `${f.content}\n\n${filler(seqId, f, scale)}` : f.content;
  return `--- fragments/${f.key} ---\n${body}`;
}
export function ordered(frags: Frag[], layout: Layout): Frag[] {
  if (layout !== "L3") return [...frags];
  return [...frags].sort((a, b) => a.lc - b.lc || a.key.localeCompare(b.key));
}
/** Document blocks (without system / tail). L1 = one block. */
export function docBlocks(seq: Seq, k: number, layout: Layout, scale: number): Block[] {
  const id = `${seq.arm}/${seq.run}`;
  const fr = ordered(seq.states[k], layout);
  if (!fr.length) return [];
  const texts = fr.map((f) => renderFrag(id, f, scale));
  if (layout === "L1") return [{ text: texts.join("\n\n"), lc: Math.max(...fr.map((f) => f.lc)) }];
  return fr.map((f, i) => ({ text: texts[i], lc: f.lc }));
}
export function tailText(seq: Seq, k: number, prompt: string): string {
  return `${seq.orderLines[k]}\n\nUser request: ${prompt}`;
}

/** Marker positions as 1-based doc block indices (marker after block i). Snapshot turn k. */
export function markers(blocks: Block[], policy: Policy, k: number): number[] {
  const n = blocks.length;
  if (!n) return [];
  let m: number[] = [];
  if (policy === "end") m = [n];
  if (policy === "even") m = [Math.round(n / 3), Math.round((2 * n) / 3), n];
  if (policy === "recency") {
    const before = (minLc: number) => { const i = blocks.findIndex((b) => b.lc >= minLc); return i < 0 ? n : i; };
    m = [before(k - 1), before(k), n];
  }
  return [...new Set(m.filter((x) => x >= 1 && x <= n))].sort((a, b) => a - b).slice(-3);
}

// ---------- system prompt ----------
export function systemPrompt(): string {
  const p = join(HERE, "system-prompt.txt");
  if (existsSync(p)) return readFileSync(p, "utf8");
  const ref = "8f98214d";
  const repo = resolve(HERE, "..", "..");
  const files = ["README.md", ".claude/commands/reed-new.md", ".claude/commands/reed-fork.md", "src/fragments.ts",
    "src/hooks/session-start.ts", "src/hooks/stop.ts", "src/hooks/user-prompt-submit.ts", "src/state.ts"];
  const src = files.map((f) => `=== ${f} ===\n${execSync(`git -C ${repo} show ${ref}:${f}`, { encoding: "utf8" })}`).join("\n");
  const dir = "/home/user/.reed/sessions/bookings";
  const instr = `You are working in reed session "bookings" at ${dir}.

- The user's answer lives as fragment files in ${dir}/fragments/reply/, one
  \`##\` section per file (the first fragment may hold the title and intro).
  A hook rebuilds reply.md from them after every turn. Never edit reply.md
  or notes.md directly; only edit, create or delete fragment files.
- The answer is the current state, not a transcript. Edit fragments in
  place: fold new requests into the existing structure (add a column, fix a
  row) rather than appending sections.
- To add a section, create a new fragment file and add its filename to
  fragments/reply/order.txt on the line where it should appear. order.txt
  is the document order, one filename per line.
- ${dir}/fragments/notes/ works the same way and is for you. Keep sources,
  assumptions and anything the next session needs, one topic per fragment.
  Your context is cleared after every reply; anything not in a fragment is
  lost.
- Your chat reply is one line saying what changed. Never put the answer in
  chat.

For reference, the source of the reed tool that manages this session follows.

${src}

The fragments follow in the first user message.`;
  writeFileSync(p, instr);
  return instr;
}

// ---------- API ----------
const H = () => ({ "x-api-key": process.env.AAK ?? process.env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01", "content-type": "application/json" });
export async function api(path: string, body: unknown, tries = 8): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://api.anthropic.com/v1/${path}`, { method: "POST", headers: H(), body: JSON.stringify(body) });
    const txt = await r.text();
    if (r.ok) return JSON.parse(txt);
    if (i >= tries || ![429, 500, 502, 503, 529].includes(r.status)) throw new Error(`${path} ${r.status}: ${txt.slice(0, 400)}`);
    await Bun.sleep(Math.min(20000, 1000 * 2 ** i));
  }
}

// ---------- token counts (count_tokens endpoint, memoised by text hash) ----------
const TOK = join(RESULTS, "tokens.json");
let tokCache: Record<string, number> = existsSync(TOK) ? JSON.parse(readFileSync(TOK, "utf8")) : {};
export const saveTok = () => writeFileSync(TOK, JSON.stringify(tokCache));
let baseCount: number | null = null;
async function countMsg(text: string) {
  const r = await api("messages/count_tokens", { model: MODEL, messages: [{ role: "user", content: [{ type: "text", text }] }] });
  return r.input_tokens as number;
}
/** Tokens of a text block = count(user msg with text) - count(user msg "x") + 1. Consistent estimate. */
export async function tokens(text: string): Promise<number> {
  const h = sha(text);
  if (tokCache[h] !== undefined) return tokCache[h];
  if (baseCount === null) baseCount = tokCache["__base"] ?? (tokCache["__base"] = await countMsg("x"));
  const v = (await countMsg(text)) - baseCount + 1;
  tokCache[h] = v;
  return v;
}
export const tokSync = (text: string) => { const v = tokCache[sha(text)]; if (v === undefined) throw new Error("uncounted"); return v; };

export async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// ---------- cache simulator ----------
/** Positions: 0 = system block, 1..n = doc blocks, n+1 = tail. Entries keyed by prefix hash at a position. */
export function simulate(reqs: { sysTok: number; blocks: Block[]; marks: number[]; tailTok: number }[]) {
  const entries = new Set<string>();
  return reqs.map((r) => {
    const texts = ["SYS", ...r.blocks.map((b) => b.text)];
    const pre: string[] = []; let h = "";
    for (const t of texts) { h = sha(h + "\u0000" + t); pre.push(h); }
    const tok = [r.sysTok, ...r.blocks.map((b) => tokSync(b.text))];
    const cum: number[] = []; let c = 0; for (const t of tok) cum.push((c += t));
    const marks = [0, ...r.marks];
    let hit = -1;
    for (const m of marks) for (let p = m; p >= Math.max(0, m - 19); p--) if (entries.has(pre[p])) { hit = Math.max(hit, p); break; }
    const last = marks[marks.length - 1];
    const read = hit >= 0 ? cum[hit] : 0;
    const written = cum[last] - read;
    for (const m of marks) entries.add(pre[m]);
    const docTotal = cum[cum.length - 1] - r.sysTok;
    const docRead = Math.max(0, read - r.sysTok);
    const docWritten = hit >= 0 ? written : written - r.sysTok;
    return { docTotal, docRead, docWritten, docUncached: docTotal - docRead - docWritten, sysRead: Math.min(read, r.sysTok), tail: r.tailTok };
  });
}

/** Oracle: tokens of the longest run of leading doc blocks identical between consecutive requests. */
export function oracle(prev: Block[], cur: Block[]): number {
  let t = 0;
  for (let i = 0; i < Math.min(prev.length, cur.length) && prev[i].text === cur[i].text; i++) t += tokSync(cur[i].text);
  return t;
}
