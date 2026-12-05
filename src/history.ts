// Prompt history as git commits: each session folder is its own git repo and
// the Stop hook commits every turn with the user's prompt and the agent's reply.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { log } from "./state";

function git(session: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=reed", "-c", "user.email=reed@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: session, encoding: "utf8" });
  if (r.status !== 0) log(`git ${args[0]} failed: ${r.stderr}`);
  return r;
}

export function initHistory(session: string) {
  if (existsSync(join(session, ".git"))) return;
  git(session, "init", "-q", "-b", "main");
  git(session, "add", "-A");
  git(session, "commit", "-q", "--allow-empty", "-m", "Session created");
}

export function commitMessage(prompt: string, reply: string): string {
  const first = reply.trim().split("\n")[0]?.trim() || "(no reply)";
  const subject = first.length > 72 ? first.slice(0, 69) + "..." : first;
  return `${subject}\n\nPrompt:\n${prompt.trim()}\n\nReply:\n${reply.trim()}\n`;
}

/** Commit the turn. Empty commits are allowed so every prompt appears in the log. */
export function commitTurn(session: string, prompt: string, reply: string) {
  initHistory(session);
  git(session, "add", "-A");
  git(session, "commit", "-q", "--allow-empty", "-m", commitMessage(prompt, reply));
}
