import { timingSafeEqual } from "node:crypto";
import {
  secretRedactionKeyConfigured,
  secretRedactionKeyForWorkspace,
  type SecretRedactionKey,
} from "@opengeni/vaults";
import type { SessionCommandOutputInput } from "./session-command-output";

/** Called in input order on the parts already fetched for this batch. A
 * filtered frame is atomic: every part, including unchanged and empty parts,
 * must carry a proof. Missing or legacy parts cannot complete such a frame.
 * False leaves the original untagged insert/retry rules in charge. */
export function createFrameRetryVerifier(scope: SessionCommandOutputInput) {
  let key: SecretRedactionKey | undefined;
  let tagged = false;
  return (
    part: Pick<SessionCommandOutputInput, "stream" | "streamFidelity"> & {
      clientEventId: string;
      previousClientEventId: string | null;
      raw: string;
      frameLength: number;
    },
    payload: Record<string, unknown> | undefined,
  ): boolean => {
    const hasProof = payload !== undefined && Object.hasOwn(payload, "frameProof");
    if (part.previousClientEventId === null) tagged = hasProof;
    if (!tagged && !hasProof) return false;
    if (
      !tagged ||
      !hasProof ||
      typeof payload.frameProof !== "string" ||
      !/^v1:[0-9a-f]{32}$/u.test(payload.frameProof) ||
      typeof payload.chunk !== "string" ||
      payload.commandId !== scope.commandId ||
      payload.stream !== part.stream ||
      payload.streamFidelity !== part.streamFidelity ||
      !secretRedactionKeyConfigured()
    )
      throw new Error("Command output retry changed the captured chunk");

    // Domain separate from saved-value fingerprints. JSON preserves lone
    // surrogates. Binding the whole frame length on every part also catches
    // truncation or extension at an otherwise identical part boundary.
    key ??= secretRedactionKeyForWorkspace(scope.workspaceId).scoped("command-frame-v1");
    const mac = key.mac(
      JSON.stringify([
        scope.accountId,
        scope.workspaceId,
        scope.sessionId,
        scope.commandId,
        part.clientEventId,
        part.stream,
        part.streamFidelity,
        part.frameLength,
        part.raw,
        payload.chunk,
      ]),
    );
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(payload.frameProof.slice(3)))) {
      throw new Error("Command output retry changed the captured chunk");
    }
    return true;
  };
}
