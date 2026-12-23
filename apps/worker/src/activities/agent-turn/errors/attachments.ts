import { RetainedAttachmentUnavailableError } from "../../run-input";
import { findInCauseChain } from "./causes";

export function findRetainedAttachmentUnavailableError(
  error: unknown,
): RetainedAttachmentUnavailableError | null {
  return findInCauseChain(error, RetainedAttachmentUnavailableError);
}
