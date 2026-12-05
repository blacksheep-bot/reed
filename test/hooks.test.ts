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

test("stop records the agent reply in <session>/replies/", () => {
  const { writeFileSync, readdirSync } = require("node:fs");
  ups("/reed-new s");
  run("hooks/session-start.ts", { source: "clear" });
  run("hooks/stop.ts", {}); // priming -> idle
  const t = join(dir, "t.jsonl");
  writeFileSync(t, [
    { type: "user", message: { content: "compare cars" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Updated reply.md with a table." }] } },
  ].map((e) => JSON.stringify(e)).join("\n"));
  run("hooks/stop.ts", { transcript_path: t });
  const rdir = join(dir, "project-md/sessions/s/replies");
  const files = readdirSync(rdir).sort();
  expect(files.length).toBe(2);
  expect(files[0]).toContain("priming");
  const body = readFileSync(join(rdir, files[1]), "utf8");
  expect(body).toContain("compare cars");
  expect(body).toContain("Updated reply.md with a table.");
});

test("reed-fork hands the agent instructions and switches to the new session", () => {
  expect(ups("/reed-fork x do it").reason).toContain("No reed session to fork");
  expect(ups("/reed-fork x").reason).toContain("Usage");
  ups("/reed-new a");
  run("hooks/session-start.ts", { source: "clear" });
  run("hooks/stop.ts", {}); // priming -> idle
  const out = ups("/reed-fork b just the costs table");
  const ctx = out.hookSpecificOutput.additionalContext;
  expect(ctx).toContain("brand new reply.md");
  expect(ctx).toContain("just the costs table");
  expect(ctx).toContain("project-md/sessions/a/notes.md");
  expect(existsSync(join(dir, "project-md/sessions/b"))).toBe(true);
  expect(state()).toEqual({ activeSession: "b", phase: "idle" });
  expect(ups("/reed-fork a again").reason).toContain("already exists");
});

test("history: each turn is committed with prompt and reply", () => {
  const { writeFileSync } = require("node:fs");
  ups("/reed-new s");
  const sdir = join(dir, "project-md/sessions/s");
  const t = join(dir, "t.jsonl");
  writeFileSync(t, JSON.stringify({ type: "user", message: { content: "add tags" } }));
  writeFileSync(join(sdir, "reply.md"), "# Doc");
  run("hooks/stop.ts", { transcript_path: t, last_assistant_message: "Added tags table.\n\nChanged: schema" });
  const out = Bun.spawnSync(["git", "-C", sdir, "log", "--format=%B"]).stdout.toString();
  expect(out).toContain("Added tags table.");
  expect(out).toContain("Prompt:\nadd tags");
  expect(out).toContain("Session created");
});
