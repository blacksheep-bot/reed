// Live replay against the Messages API.
//   bun replay.ts concept-fragments:1:1:L3:recency [more jobs...]   (arm:run:scale:layout:policy)
// Each job is one sequence of 10 requests sent strictly in order, with a fresh random nonce at the
// very start of the system prompt so no two sequences (or reruns) can share cache entries.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { MODEL, PROMPTS, RESULTS, api, docBlocks, loadSeq, markers, pool, systemPrompt, tailText, tokSync, type Layout, type Policy } from "./lib";

const LIVE = join(RESULTS, "live");
mkdirSync(LIVE, { recursive: true });
const MAX_USD = Number(process.env.MAX_USD ?? 4);
const SPENT = join(LIVE, "spend.json");
let spent: number = existsSync(SPENT) ? JSON.parse(readFileSync(SPENT, "utf8")).usd : 0;
const price = (u: any) => (u.input_tokens * 2 + u.cache_creation_input_tokens * 2.5 + u.cache_read_input_tokens * 0.1 + u.output_tokens * 10) / 1e6;
const sysText = systemPrompt();

async function job(spec: string) {
  const [arm, run, scaleS, L, P] = spec.split(":") as [string, string, string, Layout, Policy];
  const scale = Number(scaleS);
  const out = join(LIVE, `${arm}-${run}-x${scale}-${L}-${P}.json`);
  if (existsSync(out)) { console.log("skip (exists)", out); return; }
  const s = loadSeq(arm, run);
  const nonce = randomBytes(12).toString("hex");
  const reqs: any[] = [];
  for (let k = 0; k < 10; k++) {
    if (spent > MAX_USD) throw new Error(`spend cap reached: $${spent.toFixed(3)}`);
    const blocks = docBlocks(s, k, L, scale);
    const marks = markers(blocks, P, k);
    const tail = tailText(s, k, PROMPTS[k]);
    const content = [
      ...blocks.map((b, i) => ({ type: "text", text: b.text, ...(marks.includes(i + 1) ? { cache_control: { type: "ephemeral" } } : {}) })),
      { type: "text", text: tail },
    ];
    const body = {
      model: MODEL, max_tokens: 1,
      system: [{ type: "text", text: `[run nonce ${nonce}]\n${sysText}`, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content }],
    };
    const t0 = Date.now();
    const r = await api("messages", body);
    const u = r.usage;
    spent += price(u);
    writeFileSync(SPENT, JSON.stringify({ usd: spent }));
    reqs.push({
      turn: k + 1, id: r.id, stop_reason: r.stop_reason, ms: Date.now() - t0, startedAt: t0,
      usage: { input_tokens: u.input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens, cache_read_input_tokens: u.cache_read_input_tokens, output_tokens: u.output_tokens, cache_creation: u.cache_creation },
      marks, nBlocks: blocks.length, estDocTokens: blocks.reduce((a, b) => a + tokSync(b.text), 0), estTailTokens: tokSync(tail),
    });
    console.log(spec, `t${k + 1}`, r.stop_reason, `in=${u.input_tokens} w=${u.cache_creation_input_tokens} r=${u.cache_read_input_tokens}`, `spent $${spent.toFixed(3)}`);
  }
  writeFileSync(out, JSON.stringify({ arm, run, scale, layout: L, policy: P, model: MODEL, nonce, requests: reqs }, null, 1));
}

await pool(process.argv.slice(2), Number(process.env.PAR ?? 4), job);
console.log(`total spent (this + earlier invocations): $${spent.toFixed(3)}`);
