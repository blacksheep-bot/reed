// The document is in the system prompt (see systemPrompt.ts), so this hook only
// tracks the reset phase: a session that starts during a reset is the priming turn.
import { readState, readStdin, writeState } from "../state";

await readStdin();
if (readState().phase === "resetting") writeState({ phase: "priming" });
