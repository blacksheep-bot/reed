// Shared helpers for the reed experiment harness.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "..");
export const RESULTS = join(REPO, "experiment", "results");
export const SCRATCH = process.env.REED_EXP_SCRATCH ?? "/tmp/claude-0/s/794509531196/scratchpad/exp";

export const PROMPTS = [
  "Design a Postgres schema for a bookings app: businesses, staff, services, customers, appointments. Give me tables with columns and types, plus a short rationale section.",
  "Add payments. We take deposits and can refund.",
  "Add a tagging system so customers can be tagged.",
  "Make it multi-tenant. Every table needs to be scoped to a business.",
  "Rename staff to practitioners everywhere.",
  "Add soft deletes to everything, and an audit log.",
  "Actually drop the tagging system, we're not doing that.",
  "Add recurring appointments.",
  "Add an indexes section covering the main query patterns.",
  "What did I ask for in my third request, and is it still in the design? Add a short changelog section to the doc.",
];

/** "baseline" | "label=ref" | "origin/concept/fragments" -> {label, ref} */
export function parseArm(spec: string): { label: string; ref: string | null } {
  if (spec === "baseline") return { label: "baseline", ref: null };
  const eq = spec.indexOf("=");
  if (eq > 0) return { label: spec.slice(0, eq), ref: spec.slice(eq + 1) };
  return { label: spec.replace(/^origin\//, "").replace(/[^A-Za-z0-9._-]+/g, "-"), ref: spec };
}

/** Minimal, clean environment for child `claude` processes: no parent-session CLAUDE_* vars, no TMUX_PANE. */
export function childEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const key = process.env.AAK;
  if (!key) throw new Error("env var AAK (API key) is not set");
  const keep = ["PATH", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "LANG", "TERM"];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  return { ...env, HOME: home, ANTHROPIC_API_KEY: key, DISABLE_AUTOUPDATER: "1", ...extra };
}

export const readJSON = (p: string, d: any = null) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
export const ls = (p: string) => (existsSync(p) ? readdirSync(p) : []);
