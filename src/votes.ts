// Relevance voting: after each turn the agent votes on the notes fragments it
// was given. Fragments voted irrelevant several turns running are deleted.
// Only notes are ever pruned; reply fragments are the user's to delete.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, readOr } from "./state";
import { fragDir, readTouch } from "./fragments";

export const threshold = () => Number(process.env.REED_VOTE_THRESHOLD ?? 3);
const votesPath = (session: string) => join(session, "fragments", "votes.json");
const strikesPath = (session: string) => join(session, "fragments", ".strikes.json");

/** Notes fragments the agent was shown at session start (i.e. known as of the previous turn). */
export function votable(session: string): string[] {
  return Object.keys(readTouch(session).files)
    .filter((k) => k.startsWith("notes/"))
    .map((k) => k.slice("notes/".length))
    .filter((f) => existsSync(join(fragDir(session, "notes"), f)));
}

/** The message that asks the agent to vote, or null when there is nothing to vote on. */
export function voteRequest(session: string): string | null {
  const files = votable(session);
  if (!files.length) return null;
  return `reed: before you finish, vote on the notes fragments you were given at the start.
Write ${votesPath(session)} as a JSON object mapping each filename to true or false:
${files.map((f) => `  ${f}`).join("\n")}
true = it was useful this turn, or a later session will plausibly need it.
false = it is stale, superseded, wrong, a dead end, or about something no longer in the answer.
Vote honestly rather than cautiously: a fragment is only deleted after ${threshold()} false votes in a row.
Write the file, then repeat your one-line reply.`;
}

/** Apply votes.json: count consecutive false votes and delete fragments that reach the threshold. */
export function applyVotes(session: string): string[] {
  let votes: Record<string, unknown> = {};
  try { votes = JSON.parse(readOr(votesPath(session)) || "{}"); } catch { log("votes.json unreadable"); }
  let strikes: Record<string, number> = {};
  try { strikes = JSON.parse(readOr(strikesPath(session)) || "{}"); } catch {}
  const deleted: string[] = [];
  const next: Record<string, number> = {};
  for (const f of votable(session)) {
    const v = votes[f] ?? votes[`notes/${f}`];
    const n = v === false ? (strikes[f] ?? 0) + 1 : v === true ? 0 : strikes[f] ?? 0;
    if (n >= threshold()) {
      rmSync(join(fragDir(session, "notes"), f), { force: true });
      deleted.push(f);
      log(`deleted notes fragment ${f} after ${n} irrelevant votes`);
    } else if (n > 0) next[f] = n;
  }
  if (deleted.length) {
    const orderPath = join(fragDir(session, "notes"), "order.txt");
    writeFileSync(orderPath, readOr(orderPath).split("\n").filter((l) => !deleted.includes(l.trim())).join("\n"));
  }
  writeFileSync(strikesPath(session), JSON.stringify(next, null, 2) + "\n");
  rmSync(votesPath(session), { force: true });
  return deleted;
}
