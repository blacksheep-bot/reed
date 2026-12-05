// Restart-per-turn: the document travels in the system prompt, not in hook context.
// Claude Code gives the text above a __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ line its own
// cache breakpoint (only with --system-prompt[-file]), so fragments above it ("cold")
// are a cache hit in the next process as long as that part is byte-identical.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDir, readOr, readState, sessionsRoot } from "./state";
import { KINDS, listFragments, readTouch } from "./fragments";

export const BOUNDARY = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";
export const promptPath = (root = projectDir()) => join(root, ".reed", "system-prompt.md");
const tiersPath = (session: string) => join(session, "fragments", ".tiers.json");
const hotFraction = () => Number(process.env.REED_HOT_FRACTION ?? 0.5);
const coldAfter = () => Number(process.env.REED_COLD_AFTER ?? 3);

interface Tiers { cold: { key: string; hash: string }[] }

export function basePrompt(name: string, dir: string): string {
  return `You are Claude Code, running inside reed: a wrapper in which your answer to the
user is a living markdown document and your context is wiped after every reply.

Work carefully and concisely. Use your tools to read files, search and run
commands; check facts in the files rather than guessing. Do what was asked and
no more. Say plainly when something failed or was not checked.

You are working in reed session "${name}" at ${dir}.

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

Every fragment follows, as of the start of this turn. They are NOT in
document order (long-unchanged fragments come first); the document order is
listed at the end.`;
}

/**
 * Split fragments into cold (above the cache boundary) and hot (below).
 * The cold list is kept exactly as it was while none of its fragments changed, so
 * that part of the prompt stays byte-identical. It is recomputed (one cache rewrite)
 * when a cold fragment changes or the hot part outgrows REED_HOT_FRACTION of the doc.
 */
export function chooseTiers(session: string): { cold: string[]; hot: string[] } {
  const touch = readTouch(session);
  const all = KINDS.flatMap((k) => listFragments(session, k).map((f) => `${k}/${f}`));
  const size = (k: string) => readOr(join(session, "fragments", k)).length;
  let prev: Tiers = { cold: [] };
  try { prev = JSON.parse(readOr(tiersPath(session)) || '{"cold":[]}'); } catch {}

  let cold: string[] | null =
    prev.cold.length && prev.cold.every((c) => touch.files[c.key]?.hash === c.hash) ? prev.cold.map((c) => c.key) : null;
  if (cold) {
    const total = all.reduce((n, k) => n + size(k), 0);
    const hot = all.filter((k) => !cold!.includes(k)).reduce((n, k) => n + size(k), 0);
    if (total && hot / total > hotFraction()) cold = null;
  }
  // Re-tier: cold = everything unchanged for REED_COLD_AFTER turns (default 3).
  if (!cold) cold = all.filter((k) => touch.files[k] && touch.files[k].turn <= touch.turn - coldAfter());

  writeFileSync(tiersPath(session), JSON.stringify({ cold: cold.map((key) => ({ key, hash: touch.files[key].hash })) }, null, 2) + "\n");
  return { cold, hot: all.filter((k) => !cold!.includes(k)) };
}

export function buildSystemPrompt(name: string, session: string): string {
  const { cold, hot } = chooseTiers(session);
  const show = (key: string) => `--- fragments/${key} ---\n${readOr(join(session, "fragments", key)).trim()}`;
  const order = KINDS.map((k) => `${k} order: ${listFragments(session, k).join(", ") || "(empty)"}`).join("\n");
  return [basePrompt(name, session), ...cold.map(show), BOUNDARY, ...hot.map(show), order].join("\n\n") + "\n";
}

/** Write .reed/system-prompt.md for the active session (or remove it when there is none). */
export async function writeSystemPrompt(): Promise<string | null> {
  const { activeSession } = readState();
  const path = promptPath();
  if (!activeSession) { rmSync(path, { force: true }); return null; }
  mkdirSync(join(projectDir(), ".reed"), { recursive: true });
  writeFileSync(path, buildSystemPrompt(activeSession, join(await sessionsRoot(), activeSession)));
  return path;
}
