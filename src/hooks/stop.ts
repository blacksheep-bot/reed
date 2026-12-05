import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRIME_PROMPT, log, readState, readStdin, sessionsRoot, writeState } from "../state";
import { build, recordTouches } from "../fragments";
import { startReset } from "../reset";
import { writeSystemPrompt } from "../systemPrompt";

function readTranscript(path?: string): any[] {
  if (!path) return [];
  try {
    return readFileSync(path, "utf8").trim().split("\n").flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
  } catch { return []; }
}

const textOf = (c: any): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : "";

/** Last real user prompt text from the transcript. */
export function lastUserPrompt(entries: any[]): string {
  for (const e of [...entries].reverse()) {
    if (e.type !== "user") continue;
    const t = textOf(e.message?.content);
    if (t) return t;
  }
  return "";
}

/** Assistant text written since the last user prompt. */
export function lastAssistantReply(entries: any[]): string {
  const out: string[] = [];
  for (const e of [...entries].reverse()) {
    if (e.type === "user" && textOf(e.message?.content)) break;
    if (e.type === "assistant") {
      const t = textOf(e.message?.content);
      if (t) out.unshift(t);
    }
  }
  return out.join("\n\n");
}

/** Save the agent's reply to <session>/replies/<timestamp>.md so the user can follow along. */
async function recordReply(session: string, prompt: string, reply: string, priming: boolean) {
  try {
    const dir = join(await sessionsRoot(), session, "replies");
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const body = `# ${stamp}${priming ? " (priming)" : ""}\n\n## Prompt\n\n${prompt}\n\n## Reply\n\n${reply}\n`;
    writeFileSync(join(dir, `${stamp}${priming ? "-priming" : ""}.md`), body);
  } catch (e) {
    log(`recordReply failed: ${e}`);
  }
}

const input = await readStdin();
const state = readState();
const entries = readTranscript(input.transcript_path);
const prompt = lastUserPrompt(entries);
const wasPriming = state.phase === "priming" || prompt.startsWith(PRIME_PROMPT.slice(0, 20));

if (state.activeSession) {
  const reply = input.last_assistant_message ?? lastAssistantReply(entries);
  await recordReply(state.activeSession, prompt, reply, wasPriming);
}

if (wasPriming) writeState({ phase: "idle" });
else if (state.phase === "idle" && state.activeSession) {
  const dir = join(await sessionsRoot(), state.activeSession);
  if (existsSync(dir)) { build(dir); recordTouches(dir); await writeSystemPrompt(); }
  if (startReset()) writeState({ phase: "resetting" });
}
