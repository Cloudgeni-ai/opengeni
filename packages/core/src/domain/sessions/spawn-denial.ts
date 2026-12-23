import type { SessionSpawnDenial } from "@opengeni/contracts";

/** Transport-neutral typed denial raised only after its audit row committed. */
export class SessionSpawnDeniedError extends Error {
  readonly denial: SessionSpawnDenial;

  constructor(denial: SessionSpawnDenial) {
    super(sessionSpawnDeniedMessage(denial));
    this.name = "SessionSpawnDeniedError";
    this.denial = denial;
  }
}

function sessionSpawnDeniedMessage(denial: SessionSpawnDenial): string {
  if (denial.code === "nested_agent_depth_override_forbidden") {
    return `requested nested-agent depth limit ${denial.requestedMaxNestedAgentDepthOverride ?? "unknown"} exceeds inherited limit ${denial.effectiveMaxNestedAgentDepth}; only a workspace admin can raise it`;
  }
  return `nested-agent depth ${denial.attemptedDepth} exceeds effective limit ${denial.effectiveMaxNestedAgentDepth} (current parent depth ${denial.currentDepth})`;
}

export function sessionSpawnDenialEnvelope(error: SessionSpawnDeniedError) {
  return {
    error: {
      code: error.denial.code,
      message: error.message,
      details: { denial: error.denial },
    },
  } as const;
}
