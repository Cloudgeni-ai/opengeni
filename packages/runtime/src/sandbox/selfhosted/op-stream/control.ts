import { ErrorCode, OpLostReason, OpState, type OpStatus } from "@opengeni/agent-proto";
import type { ConnectionCurrent } from "../control-replay";
import {
  type ControlRpc,
  agentErrorToControlError,
  isAgentNotAnswered,
  withoutWaking,
} from "../control-rpc";
import { protocolError } from "./errors";

export type ExactSelfhostedOpControlInput = {
  controlRpc: ControlRpc;
  rpcSubject: string;
  opId: string;
  controlTimeoutMs: number;
  /** Stops waiting once the subject's connection was replaced; see ControlRpc. */
  connectionCurrent?: ConnectionCurrent;
};

async function exactSelfhostedOpControl(
  input: ExactSelfhostedOpControlInput,
  operation: "query" | "cancel" | { release: string },
): Promise<OpStatus> {
  const name = typeof operation === "string" ? operation : "release";
  const requestId = crypto.randomUUID();
  const response = await input.controlRpc.request(
    input.rpcSubject,
    {
      requestId,
      // Exact lifecycle control is pinned by subject + op id. It deliberately
      // bypasses the mutable session-route epoch so a later machine swap cannot
      // fence observation/cancellation of an already-adopted command.
      epoch: 0,
      resourcePolicy: undefined,
      op:
        operation === "query"
          ? { $case: "opQuery", opQuery: { opId: input.opId } }
          : operation === "cancel"
            ? { $case: "opCancel", opCancel: { opId: input.opId } }
            : { $case: "opRelease", opRelease: { opId: input.opId, exitSeq: operation.release } },
    },
    {
      timeoutMs: input.controlTimeoutMs,
      ...(input.connectionCurrent ? { connectionCurrent: input.connectionCurrent } : {}),
    },
  );
  if (response.error || !response.result) {
    throw agentErrorToControlError(
      response.error ?? {
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        message: `op-stream ${name} returned an empty result`,
        retryable: false,
        detail: {},
      },
      requestId,
    );
  }
  if (response.result.$case !== "opStatus") {
    throw protocolError(`op-stream ${name}: unexpected result ${response.result.$case}`);
  }
  if (response.result.opStatus.opId !== input.opId) {
    throw protocolError(`op-stream ${name}: status identity mismatch for ${input.opId}`);
  }
  return response.result.opStatus;
}

/** Query one durably adopted operation at its immutable physical locator. */
export async function querySelfhostedOp(input: ExactSelfhostedOpControlInput): Promise<OpStatus> {
  return await exactSelfhostedOpControl(input, "query");
}

/** Cancel one durably adopted operation at its immutable physical locator. */
export async function cancelSelfhostedOp(input: ExactSelfhostedOpControlInput): Promise<OpStatus> {
  return await exactSelfhostedOpControl(input, "cancel");
}

/** Release one adopted operation's retained output in one answered exchange
 * (`OpRelease`, for runners advertising `capabilities.op_release`), once the
 * caller has durably stored all of it through the terminal frame `exitSeq`.
 * The runner drops the op at once and confirms it in its answer: "released"
 * when it dropped the op (now, or on an earlier duplicate release), and
 * "not_retained" when it no longer kept the op for another reason. Either way
 * nothing is left on the runner for a later pass to observe. Any other answer
 * (still running, or a different terminal frame) released nothing and throws.
 * It is housekeeping, sent without waking (`requestWithoutWaking`):
 * "not_answered" when the agent did not answer, which records nothing; the
 * agent's own operation inventory releases it later, while it is talking.
 * Never starts, cancels or replays anything. */
export async function releaseSelfhostedOpOutput(
  input: ExactSelfhostedOpControlInput & { exitSeq: string },
): Promise<"released" | "not_retained" | "not_answered"> {
  if (!/^[1-9][0-9]{0,19}$/.test(input.exitSeq) || BigInt(input.exitSeq) > 18446744073709551615n)
    throw protocolError("op-stream release: invalid retained frontier");
  let status: OpStatus;
  try {
    status = await exactSelfhostedOpControl(
      { ...input, controlRpc: withoutWaking(input.controlRpc) },
      { release: input.exitSeq },
    );
  } catch (error) {
    if (isAgentNotAnswered(error)) return "not_answered";
    throw error;
  }
  if (status.state !== OpState.OP_STATE_LOST)
    throw protocolError("op-stream release: durable exit frontier disagrees with runner");
  return status.lostReason === OpLostReason.OP_LOST_REASON_RELEASED ? "released" : "not_retained";
}
