import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reed-"));
  cpSync(join(import.meta.dir, "..", ".reed-rc.ts"), join(dir, ".reed-rc.ts"));
});

function run(script: string, input: object, env: Record<string, string> = {}) {
  const p = Bun.spawnSync(["bun", join(SRC, script)], {
    stdin: Buffer.from(JSON.stringify(input)),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, TMUX_PANE: "", ...env },
  });
  const out = p.stdout.toString().trim();
  return out ? JSON.parse(out) : null;
}
const state = () => JSON.parse(readFileSync(join(dir, ".reed/state.json"), "utf8"));
const ups = (prompt: string) => run("hooks/user-prompt-submit.ts", { prompt });

test("blocks prompts with no session", () => {
  expect(ups("hello").reason).toContain("No reed session");
});

test("reed-new creates session and blocks", () => {
  expect(ups("/reed-new car-comparison").reason).toBe("Created and switched to car-comparison.");
  expect(existsSync(join(dir, "project-md/sessions/car-comparison/reply.md"))).toBe(true);
  expect(state().activeSession).toBe("car-comparison");
  expect(ups("compare cars")).toBeNull();
});

test("validation errors", () => {
  expect(ups("/reed-new Bad_Name").reason).toContain("Invalid");
  expect(ups("/reed-switch nope").reason).toContain("No session");
  ups("/reed-new a");
  expect(ups("/reed-new a").reason).toContain("already exists");
  expect(ups("/reed-switch a").reason).toBe("Switched to a.");
});

test("session-start injects files and enters priming on clear", () => {
  ups("/reed-new s");
  const out = run("hooks/session-start.ts", { source: "clear" });
  expect(out.hookSpecificOutput.additionalContext).toContain('reed session "s"');
  expect(state().phase).toBe("priming");
});

test("stop: priming -> idle (loop guard); idle without pane stays idle", () => {
  ups("/reed-new s");
  run("hooks/session-start.ts", { source: "clear" });
  run("hooks/stop.ts", {});
  expect(state().phase).toBe("idle");
  run("hooks/stop.ts", {});
  expect(state().phase).toBe("idle"); // TMUX_PANE unset -> reset skipped
});
