import { type ControlRequest, ErrorCode } from "@opengeni/agent-proto";
import { SelfhostedControlError } from "../control-rpc";

/** The user a request-reply op asks to act as ("" when none). */
export function requestedRunAs(op: NonNullable<ControlRequest["op"]>): string {
  switch (op.$case) {
    case "fsRead":
      return op.fsRead.runAs;
    case "fsWrite":
      return op.fsWrite.runAs;
    case "fsList":
      return op.fsList.runAs;
    case "fsMkdir":
      return op.fsMkdir.runAs;
    case "fsMove":
      return op.fsMove.runAs;
    case "fsStat":
      return op.fsStat.runAs;
    case "fsRemove":
      return op.fsRemove.runAs;
    case "ptyOpen":
      return op.ptyOpen.runAs;
    case "opStart":
      switch (op.opStart.op?.$case) {
        case "exec":
          return op.opStart.op.exec.runAs;
        case "fsRead":
          return op.opStart.op.fsRead.runAs;
        case "fsWrite":
          return op.opStart.op.fsWrite.runAs;
        case "fileFetch":
          return op.opStart.op.fileFetch.runAs;
        case "fileSend":
          return op.opStart.op.fileSend.runAs;
        default:
          return "";
      }
    default:
      return "";
  }
}

/** Whether an op writes files: a direct write, a transactional upload or a
 * download from storage. */
export function writesFiles(op: NonNullable<ControlRequest["op"]>): boolean {
  if (op.$case === "fsWrite") return true;
  if (op.$case !== "opStart") return false;
  return op.opStart.op?.$case === "fsWrite" || op.opStart.op?.$case === "fileFetch";
}

export function runAsUnsupportedError(write: boolean): SelfhostedControlError {
  return new SelfhostedControlError({
    code: ErrorCode.ERROR_CODE_UNSUPPORTED,
    message: write
      ? "Native file writes do not support runAs impersonation; no file was written."
      : "This machine's agent does not support runAs impersonation; the operation was not sent.",
    reason: null,
    retryable: false,
  });
}

/** A request-reply op exactly as the runner of its dispatch admission may
 * receive it. A runner that does not advertise run-as never receives a user (it
 * would ignore the field and act as its own account). Where acting as the
 * runner's own account would be wrong (a write, or a session whose sandbox
 * requires run-as), the op is refused instead. The decision always uses the
 * admission the op is dispatched with, so a reconnect to a runner without
 * run-as between a capability check and dispatch can never drop the user. */
export function runAsForRunner(
  op: NonNullable<ControlRequest["op"]>,
  runAsSupported: boolean,
  runAsRequired: boolean,
): NonNullable<ControlRequest["op"]> {
  if (runAsSupported || !requestedRunAs(op)) return op;
  if (runAsRequired || writesFiles(op)) {
    throw runAsUnsupportedError(writesFiles(op));
  }
  switch (op.$case) {
    case "fsRead":
      return { ...op, fsRead: { ...op.fsRead, runAs: "" } };
    case "fsList":
      return { ...op, fsList: { ...op.fsList, runAs: "" } };
    case "fsMkdir":
      return { ...op, fsMkdir: { ...op.fsMkdir, runAs: "" } };
    case "fsMove":
      return { ...op, fsMove: { ...op.fsMove, runAs: "" } };
    case "fsStat":
      return { ...op, fsStat: { ...op.fsStat, runAs: "" } };
    case "fsRemove":
      return { ...op, fsRemove: { ...op.fsRemove, runAs: "" } };
    case "ptyOpen":
      return { ...op, ptyOpen: { ...op.ptyOpen, runAs: "" } };
    case "opStart": {
      const inner = op.opStart.op;
      if (inner?.$case === "exec") {
        return {
          ...op,
          opStart: { ...op.opStart, op: { ...inner, exec: { ...inner.exec, runAs: "" } } },
        };
      }
      if (inner?.$case === "fsRead") {
        return {
          ...op,
          opStart: { ...op.opStart, op: { ...inner, fsRead: { ...inner.fsRead, runAs: "" } } },
        };
      }
      return op;
    }
    default:
      return op;
  }
}
