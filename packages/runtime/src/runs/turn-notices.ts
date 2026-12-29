import type { Agent, AgentInputItem } from "@openai/agents";
import {
  dropSandboxSetupNotices,
  queueSandboxSetupNotice,
  takeSandboxSetupNotices,
} from "../sandbox-setup-notices";
import { SOFT_SETUP_FAILURE_NOTICE_PREFIX } from "../sandbox-setup-soft-failure";
import {
  type SandboxFileDownloadFailure,
  sandboxFileDownloadFailureNote,
} from "../sandbox-setup/file-downloads";
import type { PreparedAgentInput } from "./run-input";

export function appendSandboxFileDownloadFailureNote(
  input: PreparedAgentInput,
  failures: SandboxFileDownloadFailure[],
): void {
  appendPreparedInputNote(input, sandboxFileDownloadFailureNote(failures));
}

/**
 * Append a platform note to this turn's model input, after the person's
 * message. False when that input cannot take one.
 */
export function appendPreparedInputNote(input: PreparedAgentInput, note: string): boolean {
  if (!note) {
    return true;
  }
  if (typeof input.input === "string") {
    input.input = [input.input, "", note].join("\n");
    return true;
  }
  if (Array.isArray(input.input)) {
    input.input = [
      ...input.input,
      { type: "message", role: "user", content: note } as AgentInputItem,
    ];
    return true;
  }
  return false;
}

/**
 * Route a setup notice: into the turn's input while the model has not started,
 * otherwise held for the next tool result.
 */
export function sandboxSetupNoticeSink(
  agent: Agent<any, any>,
  preparedInput: PreparedAgentInput | undefined,
): (notice: string) => void {
  return (notice) => {
    if (preparedInput && appendPreparedInputNote(preparedInput, notice)) return;
    queueSandboxSetupNotice(agent, notice);
  };
}

/** Notices held by setup that finished before this run starts join its input. */
export function deliverHeldSandboxSetupNotices(
  agent: Agent<any, any>,
  prepared: PreparedAgentInput,
) {
  const held = takeSandboxSetupNotices(agent);
  if (held && !appendPreparedInputNote(prepared, held)) {
    queueSandboxSetupNotice(agent, held);
  }
}

/**
 * Drop held soft setup failure notices that describe a box this turn no
 * longer uses; that box's setup reports its own. Other held notices, such as a
 * repository folder moved aside, describe files that may still exist and stay.
 */
export function discardHeldSoftSetupFailureNotices(agent: object): void {
  dropSandboxSetupNotices(agent, (notice) => notice.startsWith(SOFT_SETUP_FAILURE_NOTICE_PREFIX));
}
