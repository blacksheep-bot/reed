import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRIME_PROMPT, log, projectDir, readState, readStdin, sessionsRoot, writeState } from "../state";
import { build, recordTouches } from "../fragments";
import { applyVotes, voteRequest } from "../votes";
import { startReset } from "../reset";
import { commitTurn } from "../history";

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

const dir = state.activeSession ? join(await sessionsRoot(), state.activeSession) : "";
const realTurn = !wasPriming && state.phase === "idle" && !!dir && existsSync(dir);

// The reply to commit is the one from the first stop, not the post-vote repeat.
const pending = join(projectDir(), ".reed", "pending-turn.json");
let turn = { prompt, reply: input.last_assistant_message ?? lastAssistantReply(entries) };

// Second stop of a turn: the agent has just voted.
if (realTurn && input.stop_hook_active) {
  applyVotes(dir);
  try { turn = JSON.parse(readFileSync(pending, "utf8")); } catch {}
} else if (state.activeSession) {
  await recordReply(state.activeSession, turn.prompt, turn.reply, wasPriming);
  // First stop of a real turn: send the agent back to vote before resetting.
  const ask = realTurn ? voteRequest(dir) : null;
  if (ask) {
    writeFileSync(pending, JSON.stringify(turn));
    console.log(JSON.stringify({ decision: "block", reason: ask }));
    process.exit(0);
  }
}

if (wasPriming) writeState({ phase: "idle" });
else if (realTurn) {
  build(dir);
  recordTouches(dir);
  commitTurn(dir, turn.prompt, turn.reply);
  if (startReset()) writeState({ phase: "resetting" });
}
