import { readState, readStdin } from "./state";
await readStdin();
const { activeSession, phase } = readState();
console.log(phase !== "idle" ? "reed: resetting…" : `reed: ${activeSession ?? "no session"}`);
