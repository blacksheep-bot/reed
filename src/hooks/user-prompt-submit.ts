import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRIME_PROMPT, SLUG, readState, readStdin, sessionsRoot, writeState } from "../state";
import { startReset } from "../reset";

const CMD = /^\/(reed-new|reed-switch)\s+(\S+)$/;
const block = (reason: string) => { console.log(JSON.stringify({ decision: "block", reason })); };

const input = await readStdin();
const prompt: string = (input.prompt ?? "").trim();
const root = await sessionsRoot();
const m = prompt.match(CMD);

if (m) {
  const [, cmd, name] = m;
  const dir = join(root, name);
  if (!SLUG.test(name)) block(`Invalid session name "${name}". Use lowercase letters, digits and hyphens.`);
  else if (cmd === "reed-new" && existsSync(dir)) block(`Session "${name}" already exists. Use /reed-switch ${name}.`);
  else if (cmd === "reed-switch" && !existsSync(dir)) block(`No session "${name}" at ${dir}.`);
  else {
    if (cmd === "reed-new") {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "reply.md"), "");
      writeFileSync(join(dir, "notes.md"), "");
    }
    writeState({ activeSession: name, phase: "resetting" });
    startReset();
    block(cmd === "reed-new" ? `Created and switched to ${name}.` : `Switched to ${name}.`);
  }
} else if (/^\/reed-(new|switch)\b/.test(prompt)) {
  block("Usage: /reed-new <name> or /reed-switch <name>");
} else if (prompt !== PRIME_PROMPT) {
  const { activeSession } = readState();
  if (!activeSession) block("No reed session. Run /reed-new <name>.");
  else if (!existsSync(join(root, activeSession))) block(`No reed session: ${join(root, activeSession)} is missing. Run /reed-new <name>.`);
}
