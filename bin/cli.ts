#!/usr/bin/env bun
// reed CLI. `reed init [dir]` installs reed into a project; `reed [dir]` starts the tmux session.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

const pkg = resolve(import.meta.dir, "..");
const [cmd, arg] = process.argv.slice(2);

function init(target: string) {
  const claude = join(target, ".claude");
  const lib = join(claude, "reed");
  mkdirSync(lib, { recursive: true });
  cpSync(join(pkg, "src"), join(lib, "src"), { recursive: true });
  cpSync(join(pkg, "bin", "reset.sh"), join(lib, "bin", "reset.sh"));
  cpSync(join(pkg, "bin", "loop.sh"), join(lib, "bin", "loop.sh"));

  const cmds = join(claude, "commands");
  mkdirSync(cmds, { recursive: true });
  for (const f of readdirSync(join(pkg, ".claude", "commands"))) {
    if (!existsSync(join(cmds, f))) cpSync(join(pkg, ".claude", "commands", f), join(cmds, f));
  }

  const run = (p: string) => `bun "$CLAUDE_PROJECT_DIR/.claude/reed/src/${p}"`;
  const ours: Record<string, string> = {
    UserPromptSubmit: run("hooks/user-prompt-submit.ts"),
    Stop: run("hooks/stop.ts"),
    SessionStart: run("hooks/session-start.ts"),
  };
  const settingsPath = join(claude, "settings.json");
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  settings.hooks ??= {};
  for (const [event, command] of Object.entries(ours)) {
    const list = (settings.hooks[event] ??= []);
    const present = JSON.stringify(list).includes(command.replace(/"/g, '\\"'));
    if (!present) list.push({ hooks: [{ type: "command", command }] });
  }
  if (!settings.statusLine) settings.statusLine = { type: "command", command: run("statusline.ts") };
  else if (!JSON.stringify(settings.statusLine).includes(".claude/reed/")) console.warn("reed: existing statusLine kept; reed's status line not installed");
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");

  const rc = join(target, ".reed-rc.ts");
  if (!existsSync(rc)) cpSync(join(pkg, ".reed-rc.ts"), rc);

  const gi = join(target, ".gitignore");
  if (!readFileSync(gi, { flag: "a+", encoding: "utf8" }).split("\n").includes(".reed/")) appendFileSync(gi, ".reed/\n");

  console.log(`reed installed in ${target}\nStart it with: bunx github:blacksheep-bot/reed  (or: tmux new-session -A -s reed .claude/reed/bin/loop.sh)`);
}

if (cmd === "init") init(resolve(arg ?? process.cwd()));
else if (cmd === "-h" || cmd === "--help") console.log("usage: reed init [dir] | reed [dir]");
else {
  const p = Bun.spawn(["tmux", "new-session", "-A", "-s", "reed", "-c", resolve(cmd ?? process.cwd()), join(pkg, "bin", "loop.sh")], { stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await p.exited);
}
