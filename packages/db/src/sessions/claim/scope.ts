import { evaluateSessionControl } from "../../session-control/effective-control";
import { lockWorkspaceInferenceControl } from "../../session-control/workspace-lock";
import type { SessionActivityDatabase } from "../../database";
import type { SequencedSessionRow } from "../../session-control/write-lock";
import type { ClaimSessionWorkForAttemptInput } from "./contract";

/**
 * What every step of one claim works on: the claiming transaction, the caller's
 * input, and the session and workspace control rows it holds locked.
 */
export type ClaimScope = {
  readonly tx: SessionActivityDatabase;
  readonly workspaceId: string;
  readonly input: ClaimSessionWorkForAttemptInput;
  readonly session: SequencedSessionRow;
  readonly workspaceControl: Awaited<ReturnType<typeof lockWorkspaceInferenceControl>>;
  readonly effectiveControl: Awaited<ReturnType<typeof evaluateSessionControl>>;
};
