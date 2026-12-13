// Run in a separate process: the next worker must have only the durable epoch,
// never this renderer's in-memory knowledge of its system prompt.
import type { SessionPromptEpoch } from "@opengeni/db";
import { INITIAL_STATE, WIRES, prefixChat } from "./prefix-session";

const wire = WIRES.find((candidate) => candidate.name === "anthropic")!;
const epochs = new Map<string, SessionPromptEpoch>();
const chat = prefixChat({
  ...wire,
  settings: () => ({ ...wire.settings(), deploymentAgentInstructions: "Earlier release 🧭" }),
}, { epochs });
await chat.turn(INITIAL_STATE, { kind: "message", text: "What is the status?" });
process.stdout.write(JSON.stringify({ epochs: [...epochs], system: chat.requests[0]!.body.system }));
