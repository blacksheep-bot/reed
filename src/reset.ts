import { spawn } from "node:child_process";
import { join } from "node:path";
import { log } from "./state";

/** Launch bin/reset.sh detached so the calling hook returns at once. */
export function startReset(): boolean {
  const pane = process.env.TMUX_PANE;
  if (!pane) { log("TMUX_PANE unset; skipping reset"); return false; }
  const script = join(import.meta.dir, "..", "bin", "reset.sh");
  spawn("bash", [script, pane], { detached: true, stdio: "ignore" }).unref();
  return true;
}
