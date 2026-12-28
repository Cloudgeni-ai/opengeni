import { EarlyRead } from "../../src/activities/agent-turn/early-reads";
import type { StoredWorkReads, TurnStartReads } from "../../src/activities/agent-turn/turn-start-reads";

/** An answer a turn's start already has. Every step that takes it gets this one. */
export function answered<T>(value: T): EarlyRead<T> {
  return new EarlyRead(async () => value);
}

/** What agent construction takes, for a chat without stored prompt epochs or an external link. */
export function plainAgentBuildReads(): Pick<TurnStartReads, "externalLink" | "promptEpochs"> {
  return {
    externalLink: answered(null),
    promptEpochs: answered({ current: null, latest: null }),
  };
}

/** A turn no earlier attempt left anything behind for. */
export function noStoredWork(): StoredWorkReads {
  return {
    codemodeApprovals: answered([]),
    gatewayApprovals: answered([]),
    finalReplyNudged: answered(false),
  };
}
