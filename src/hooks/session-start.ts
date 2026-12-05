import { join } from "node:path";
import { readState, readStdin, sessionsRoot, writeState } from "../state";
import { injectionOrder, listFragments } from "../fragments";

export function instructions(name: string, dir: string): string {
  return `You are working in reed session "${name}" at ${dir}.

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
- At the end of each turn you will be asked to vote on whether each notes
  fragment is still relevant. Fragments voted irrelevant several turns
  running are deleted for you, so keep one topic per fragment.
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

The fragments follow, least recently changed first. That is NOT document
order; the document order is listed at the end.`;
}

const input = await readStdin();
const { activeSession } = readState();
if (activeSession) {
  const dir = join(await sessionsRoot(), activeSession);
  const frags = injectionOrder(dir).map((f) => `--- fragments/${f.key} ---\n${f.content}`);
  const order = (["reply", "notes"] as const).map((k) => `${k} order: ${listFragments(dir, k).join(", ") || "(empty)"}`);
  const ctx = [instructions(activeSession, dir), ...frags, order.join("\n")].join("\n\n");
  if (input.source === "clear") writeState({ phase: "priming" });
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }));
}
