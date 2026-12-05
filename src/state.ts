import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type Phase = "idle" | "resetting" | "priming";
export interface State { activeSession: string | null; phase: Phase }

export const PRIME_PROMPT = 'reed: session ready. Reply "ack" only. Do nothing else.';
export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function projectDir(): string {
  return resolve(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
}

export async function sessionsRoot(root = projectDir()): Promise<string> {
  let rel = "project-md/sessions";
  const rc = join(root, ".reed-rc.ts");
  if (existsSync(rc)) {
    const mod = await import(rc);
    if (mod.default?.sessionsRoot) rel = mod.default.sessionsRoot;
  }
  return resolve(root, rel);
}

const statePath = (root = projectDir()) => join(root, ".reed", "state.json");

export function readState(root = projectDir()): State {
  try {
    const s = JSON.parse(readFileSync(statePath(root), "utf8"));
    return { activeSession: s.activeSession ?? null, phase: s.phase ?? "idle" };
  } catch {
    return { activeSession: null, phase: "idle" };
  }
}

export function writeState(patch: Partial<State>, root = projectDir()): State {
  const next = { ...readState(root), ...patch };
  mkdirSync(join(root, ".reed"), { recursive: true });
  writeFileSync(statePath(root), JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function log(msg: string, root = projectDir()) {
  mkdirSync(join(root, ".reed"), { recursive: true });
  appendFileSync(join(root, ".reed", "reed.log"), `${new Date().toISOString()} ${msg}\n`);
}

export async function readStdin(): Promise<any> {
  const text = await Bun.stdin.text();
  try { return text.trim() ? JSON.parse(text) : {}; } catch { return {}; }
}

export function readOr(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}
