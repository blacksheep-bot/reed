import { join } from "node:path";
import { readOr, readState, readStdin, sessionsRoot, writeState } from "../state";

export function instructions(name: string, dir: string, reply: string, notes: string): string {
  return `You are working in reed session "${name}".

- reply.md is the user's answer. It is the current state, not a transcript.
  Edit it in place: fold new requests into the existing structure
  (add a column, fix a row) rather than appending sections.
- notes.md is for you. Keep sources, assumptions and anything the next
  session needs. Your context is cleared after every reply; anything not
  in these two files is lost.
- Never put the answer in chat. Your chat reply has this format:
    <one line saying what changed>

    Changed: <the sections you touched>
    Why: <one or two lines on how you read the request>
  A hook commits every turn in ${dir} with the user's prompt and this
  reply as the commit message.
- That commit log is the history of what the user has asked for. When a
  request refers to something earlier, or you need to know how the answer
  got to its current state, run \`git -C ${dir} log\` (and
  \`git -C ${dir} show <sha>\`) before answering.

Files: ${dir}/reply.md and ${dir}/notes.md

--- reply.md ---
${reply}
--- notes.md ---
${notes}`;
}

const input = await readStdin();
const { activeSession } = readState();
if (activeSession) {
  const dir = join(await sessionsRoot(), activeSession);
  const ctx = instructions(activeSession, dir, readOr(join(dir, "reply.md")), readOr(join(dir, "notes.md")));
  if (input.source === "clear") writeState({ phase: "priming" });
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }));
}
