/**
 * A tool invocation can return `{ [TOOL_CALL_AWAITS_APPROVAL]: request }` when
 * it stopped before finishing and needs a person to approve the same call (for
 * example an MCP server asking a question mid-call). The call then pauses like
 * an approval requested before execution, and the request is kept on the
 * approval item under the same symbol for the host that resumes it.
 */
export const TOOL_CALL_AWAITS_APPROVAL = Symbol.for("opengeni.toolCall.awaitsApproval");

/** On a `ToolCallError`: the results of the calls that had finished beside the failed one. */
export const TOOL_CALL_COMPLETED_PEERS = Symbol.for("opengeni.toolCall.completedPeers");
