import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, cpSync, writeFileSync } from "node:fs";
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
/** Simulate the restart: a session that starts while a reset is in flight is the priming turn. */
const prime = () => {
  const p = join(dir, ".reed/state.json");
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), phase: "resetting" }));
  run("hooks/session-start.ts", { source: "startup" });
};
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

test("session-start enters priming only during a reset", () => {
  ups("/reed-new s");
  expect(run("hooks/session-start.ts", { source: "startup" })).toBeNull();
  expect(state().phase).toBe("idle");
  prime();
  expect(state().phase).toBe("priming");
});

test("stop: priming -> idle (loop guard); idle without pane stays idle", () => {
  ups("/reed-new s");
  prime();
  run("hooks/stop.ts", {});
  expect(state().phase).toBe("idle");
  run("hooks/stop.ts", {});
  expect(state().phase).toBe("idle"); // TMUX_PANE unset -> reset skipped
});

test("fragments: rebuilt in document order; system prompt keeps unchanged fragments above the boundary", () => {
  ups("/reed-new s");
  const f = join(dir, "project-md/sessions/s/fragments/reply");
  writeFileSync(join(f, "a.md"), "## A\none");
  writeFileSync(join(f, "b.md"), "## B\ntwo");
  writeFileSync(join(f, "order.txt"), "b.md\na.md\n");
  run("hooks/stop.ts", {});
  expect(readFileSync(join(dir, "project-md/sessions/s/reply.md"), "utf8")).toBe("## B\ntwo\n\n## A\none\n");
  writeFileSync(join(f, "b.md"), "## B\nchanged");
  run("hooks/stop.ts", {});
  // Once a.md has sat unchanged for three turns it goes above the cache boundary; b.md stays below.
  run("hooks/stop.ts", {});
  writeFileSync(join(f, "b.md"), "## B\nchanged twice");
  run("hooks/stop.ts", {});
  const sp = readFileSync(join(dir, ".reed/system-prompt.md"), "utf8");
  const at = (t: string) => sp.indexOf(t);
  expect(at("fragments/reply/a.md")).toBeGreaterThan(0);
  expect(at("fragments/reply/a.md")).toBeLessThan(at("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__"));
  expect(at("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__")).toBeLessThan(at("fragments/reply/b.md"));
  // Editing the hot fragment leaves everything above the boundary byte-identical.
  const head = sp.slice(0, at("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__"));
  writeFileSync(join(f, "b.md"), "## B\nchanged again");
  run("hooks/stop.ts", {});
  expect(readFileSync(join(dir, ".reed/system-prompt.md"), "utf8").startsWith(head + "__SYSTEM")).toBe(true);
});

test("stop records the agent reply in <session>/replies/", () => {
  const { writeFileSync, readdirSync } = require("node:fs");
  ups("/reed-new s");
  prime();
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
  prime();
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
