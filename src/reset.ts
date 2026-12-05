import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, projectDir } from "./state";

/**
 * Restart Claude Code: flag the restart for bin/loop.sh, then have bin/reset.sh
 * (detached, so the calling hook returns at once) make Claude exit.
 */
export function startReset(): boolean {
  const pane = process.env.TMUX_PANE;
  if (!pane || !process.env.REED_LOOP) { log("not running under bin/loop.sh in tmux; skipping reset"); return false; }
  mkdirSync(join(projectDir(), ".reed"), { recursive: true });
  writeFileSync(join(projectDir(), ".reed", "restart"), "");
  const script = join(import.meta.dir, "..", "bin", "reset.sh");
  spawn("bash", [script, pane], { detached: true, stdio: "ignore" }).unref();
  return true;
}
