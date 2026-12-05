import { readFileSync } from "node:fs";
import { PRIME_PROMPT, readState, readStdin, writeState } from "../state";
import { startReset } from "../reset";

/** Last real user prompt text from the transcript (jsonl). */
function lastUserPrompt(path?: string): string {
  if (!path) return "";
  try {
    const lines = readFileSync(path, "utf8").trim().split("\n").reverse();
    for (const l of lines) {
      const e = JSON.parse(l);
      if (e.type !== "user") continue;
      const c = e.message?.content;
      if (typeof c === "string") return c;
      const t = Array.isArray(c) ? c.find((p: any) => p.type === "text") : null;
      if (t) return t.text;
    }
  } catch {}
  return "";
}

const input = await readStdin();
const state = readState();
const wasPriming = state.phase === "priming" || lastUserPrompt(input.transcript_path).startsWith(PRIME_PROMPT.slice(0, 20));

if (wasPriming) writeState({ phase: "idle" });
else if (state.phase === "idle" && state.activeSession) {
  if (startReset()) writeState({ phase: "resetting" });
}
