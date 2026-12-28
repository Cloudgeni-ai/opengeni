import {
  AGENT_TASK_TOOL_NAMES,
  type FirstPartyMcpToolName,
  type ToolRef,
} from "@opengeni/contracts";
import type { SessionPromptEpoch } from "@opengeni/db";
import { promptEpochPrefixFromStored } from "./prompt-epoch";

/**
 * The turn's MCP refs with the tools of tasks in the first request. A chat whose
 * prompt epoch began without them (its workspace turned tasks on meanwhile) finds
 * them through tool search until its next epoch, because a new tool changes the
 * request ahead of every message (docs/prompt-epochs.md).
 */
export function withFirstRequestTaskTools(
  refs: ToolRef[],
  input: {
    listed: readonly FirstPartyMcpToolName[];
    /** The epoch of the chat's live history on this model; none after a compaction. */
    epoch: SessionPromptEpoch | null | undefined;
  },
): ToolRef[] {
  const names = AGENT_TASK_TOOL_NAMES.filter((name) => input.listed.includes(name));
  const prefix = input.epoch ? promptEpochPrefixFromStored(input.epoch) : null;
  const sent = !prefix || prefix.tools.some((tool) => tool.name === `opengeni__${names[0]}`);
  if (names.length === 0 || !sent) return refs;
  return refs.map((ref) =>
    ref.id !== "opengeni" || ref.eager === true
      ? ref
      : { ...ref, eager: [...(Array.isArray(ref.eager) ? ref.eager : []), ...names] },
  );
}
