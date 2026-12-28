import { RetainedAttachmentUnavailableError } from "../../run-input";
import { findInCauseChain } from "./causes";

/**
 * The chat can no longer read a file attached to this message. Everyone in the
 * chat sees the text: never name a file or say why it is missing.
 */
export class MessageFileUnavailableError extends Error {
  constructor() {
    super(
      'A file in this message is no longer available to this chat. If it is set to "Only me", share it with the workspace and send the message again.',
    );
    this.name = "MessageFileUnavailableError";
  }
}

export function findRetainedAttachmentUnavailableError(
  error: unknown,
): RetainedAttachmentUnavailableError | null {
  return findInCauseChain(error, RetainedAttachmentUnavailableError);
}
