// Fragments are the source of truth. reply.md / notes.md are build output.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOr } from "./state";

export const KINDS = ["reply", "notes"] as const;
export type Kind = (typeof KINDS)[number];
export interface Touch { turn: number; files: Record<string, { hash: string; turn: number }> }

export const fragDir = (session: string, kind: Kind) => join(session, "fragments", kind);
const touchPath = (session: string) => join(session, "fragments", ".touch.json");
const hash = (s: string) => createHash("sha1").update(s).digest("hex");

export function initFragments(session: string) {
  for (const k of KINDS) {
    mkdirSync(fragDir(session, k), { recursive: true });
    writeFileSync(join(fragDir(session, k), "order.txt"), "");
  }
  build(session);
}

/** Fragment filenames in document order: order.txt first, unlisted files after, alphabetically. */
export function listFragments(session: string, kind: Kind): string[] {
  let files: string[] = [];
  try { files = readdirSync(fragDir(session, kind)).filter((f) => f.endsWith(".md")).sort(); } catch {}
  const order = readOr(join(fragDir(session, kind), "order.txt")).split("\n").map((l) => l.trim());
  const listed = [...new Set(order)].filter((f) => files.includes(f));
  return [...listed, ...files.filter((f) => !listed.includes(f))];
}

/** Rebuild reply.md and notes.md from fragments, in document order. */
export function build(session: string) {
  for (const k of KINDS) {
    const parts = listFragments(session, k)
      .map((f) => readOr(join(fragDir(session, k), f)).trim())
      .filter(Boolean);
    writeFileSync(join(session, `${k}.md`), parts.length ? parts.join("\n\n") + "\n" : "");
  }
}

export function readTouch(session: string): Touch {
  try { return JSON.parse(readOr(touchPath(session))); } catch { return { turn: 0, files: {} }; }
}

/** Advance the turn counter and stamp every fragment whose content changed. */
export function recordTouches(session: string): Touch {
  const prev = readTouch(session);
  const next: Touch = { turn: prev.turn + 1, files: {} };
  for (const k of KINDS)
    for (const f of listFragments(session, k)) {
      const key = `${k}/${f}`;
      const h = hash(readOr(join(fragDir(session, k), f)));
      const old = prev.files[key];
      next.files[key] = old && old.hash === h ? old : { hash: h, turn: next.turn };
    }
  writeFileSync(touchPath(session), JSON.stringify(next, null, 2) + "\n");
  return next;
}

/** All fragments, least recently touched first, so the stable ones form a cacheable prefix. */
export function injectionOrder(session: string): { key: string; content: string }[] {
  const touch = readTouch(session);
  const all = KINDS.flatMap((k) => listFragments(session, k).map((f) => `${k}/${f}`));
  const turnOf = (key: string) => touch.files[key]?.turn ?? touch.turn + 1;
  return all
    .sort((a, b) => turnOf(a) - turnOf(b) || a.localeCompare(b))
    .map((key) => ({ key, content: readOr(join(session, "fragments", key)).trim() }));
}
