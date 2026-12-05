import { existsSync, mkdirSync } from "node:fs";
import { initFragments } from "../fragments";
import { join } from "node:path";
import { PRIME_PROMPT, SLUG, readState, readStdin, sessionsRoot, writeState } from "../state";
import { startReset } from "../reset";
import { writeSystemPrompt } from "../systemPrompt";

const CMD = /^\/(reed-new|reed-switch)\s+(\S+)$/;
const FORK = /^\/reed-fork\s+(\S+)\s+([\s\S]+)$/;
const block = (reason: string) => { console.log(JSON.stringify({ decision: "block", reason })); };
const context = (ctx: string) => {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ctx } }));
};

export function forkInstructions(from: string, fromDir: string, name: string, dir: string, ask: string): string {
  return `reed fork: the user is starting a new session "${name}" from "${from}".

Write the new session's fragment files (one \`##\` section per file, filenames
listed in order.txt in document order), then reply with one line saying what you wrote:
- ${dir}/fragments/reply/: fragments for a brand new reply.md that answers the
  user's instructions below. Do not copy the old reply over; reuse only what
  these instructions need.
- ${dir}/fragments/notes/: only the notes from ${fromDir}/notes.md that are
  relevant to the new session, plus anything the next session needs from this one.

Leave the files in ${fromDir} unchanged. After this reply the context is cleared
and the session continues in "${name}".

User's instructions:
${ask.trim()}`;
}

const input = await readStdin();
const prompt: string = (input.prompt ?? "").trim();
const root = await sessionsRoot();
const m = prompt.match(CMD);
const f = prompt.match(FORK);

if (m) {
  const [, cmd, name] = m;
  const dir = join(root, name);
  if (!SLUG.test(name)) block(`Invalid session name "${name}". Use lowercase letters, digits and hyphens.`);
  else if (cmd === "reed-new" && existsSync(dir)) block(`Session "${name}" already exists. Use /reed-switch ${name}.`);
  else if (cmd === "reed-switch" && !existsSync(dir)) block(`No session "${name}" at ${dir}.`);
  else {
    if (cmd === "reed-new") {
      mkdirSync(dir, { recursive: true });
      initFragments(dir);
    }
    writeState({ activeSession: name, phase: "idle" });
    await writeSystemPrompt();
    if (startReset()) writeState({ phase: "resetting" });
    block(cmd === "reed-new" ? `Created and switched to ${name}.` : `Switched to ${name}.`);
  }
} else if (f) {
  const [, name, ask] = f;
  const dir = join(root, name);
  const from = readState().activeSession;
  if (!SLUG.test(name)) block(`Invalid session name "${name}". Use lowercase letters, digits and hyphens.`);
  else if (existsSync(dir)) block(`Session "${name}" already exists. Use /reed-switch ${name}.`);
  else if (!from) block("No reed session to fork. Run /reed-new <name>.");
  else {
    mkdirSync(dir, { recursive: true });
    initFragments(dir);
    // The agent writes the files this turn; Stop then resets into the new session.
    writeState({ activeSession: name, phase: "idle" });
    context(forkInstructions(from, join(root, from), name, dir, ask));
  }
} else if (/^\/reed-(new|switch|fork)\b/.test(prompt)) {
  block("Usage: /reed-new <name>, /reed-switch <name> or /reed-fork <name> <instructions>");
} else if (prompt !== PRIME_PROMPT) {
  const { activeSession } = readState();
  if (!activeSession) block("No reed session. Run /reed-new <name>.");
  else if (!existsSync(join(root, activeSession))) block(`No reed session: ${join(root, activeSession)} is missing. Run /reed-new <name>.`);
}
