import { BoundedOutput, truncateBoundedOutput } from "../../output-truncation";
import type { OpStreamBoundedOutput } from "../op-stream/types";
import { SELFHOSTED_PLACEMENT_PRIVATE_PREFIX } from "./constants";
import type { SelfhostedExecResult } from "./types";

export function safeWireSize(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is outside the supported range`);
  }
  return parsed;
}

export function selfhostedPlacementPrivatePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < `${SELFHOSTED_PLACEMENT_PRIVATE_PREFIX}x`.length ||
    value.length > 4_096 ||
    !value.startsWith(SELFHOSTED_PLACEMENT_PRIVATE_PREFIX) ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError("selfhosted placement-private path is invalid");
  }
  return value;
}

export function joinExecCommandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter((value) => value.trim().length > 0).join("\n");
}

/** `joinExecCommandOutput` for an output held only in part. */
export function joinBoundedExecCommandOutput(output: OpStreamBoundedOutput): BoundedOutput {
  if (output.stderr.blank) return output.stdout.blank ? new BoundedOutput(0) : output.stdout;
  return output.stdout.blank ? output.stderr : output.stdout.joinedWith(output.stderr);
}

/** The whole output while it is held, otherwise shortened as it is shown. */
export function boundedOutputText(output: BoundedOutput, maxOutputTokens?: number): string {
  return output.omitted ? truncateBoundedOutput(output, maxOutputTokens).text : output.text;
}

/** A result that carries its output as text again, for a reader that takes
 *  only text. */
export function withBoundedOutputText(
  result: SelfhostedExecResult,
  maxOutputTokens?: number,
): SelfhostedExecResult {
  const { boundedOutput, ...rest } = result;
  if (!boundedOutput) return result;
  const stdout = boundedOutputText(boundedOutput.stdout, maxOutputTokens);
  const stderr = boundedOutputText(boundedOutput.stderr, maxOutputTokens);
  return { ...rest, output: stdout, stdout, stderr };
}

export function channelKey(workspaceId: string, agentId: string, port: number): string {
  return `${workspaceId}:${agentId}:${port}`;
}
