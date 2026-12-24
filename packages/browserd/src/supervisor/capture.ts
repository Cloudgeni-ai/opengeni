import { createHash } from "node:crypto";
import { type BrowserStateUploadAuthority, validateUploadAuthority } from "../state-upload";
import { MAX_STATE_AAD_BYTES } from "./limits";
import type { BrowserSessionReference, BrowserStateCaptureInput } from "./types";
import { isUuid } from "@opengeni/contracts/values";

export type ValidatedBrowserStateCaptureInput = BrowserSessionReference & {
  operationId: string;
  objectKey: string;
  afterCapture: "restart" | "stop";
  dataKey: Buffer;
  aad: Buffer;
  upload: BrowserStateUploadAuthority;
};

export function validateCaptureInput(
  input: BrowserStateCaptureInput,
): ValidatedBrowserStateCaptureInput {
  if (!isUuid(input.browserSessionId)) throw new Error("browserSessionId must be a UUID");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(input.controllerGeneration)) {
    throw new Error("controllerGeneration is invalid");
  }
  if (!isUuid(input.operationId)) throw new Error("browser state operation id must be a UUID");
  if (input.afterCapture !== "restart" && input.afterCapture !== "stop") {
    throw new Error("browser state post-capture behavior is invalid");
  }
  if (
    typeof input.objectKey !== "string" ||
    Buffer.byteLength(input.objectKey) > 2_048 ||
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      input.objectKey,
    )
  ) {
    throw new Error("browser state object key is invalid");
  }
  if (!(input.dataKey instanceof Uint8Array) || input.dataKey.byteLength !== 32) {
    throw new Error("browser state data key must be exactly 32 bytes");
  }
  if (
    !(input.aad instanceof Uint8Array) ||
    input.aad.byteLength < 1 ||
    input.aad.byteLength > MAX_STATE_AAD_BYTES
  ) {
    throw new Error("browser state associated data is invalid");
  }
  const upload = validateUploadAuthority(input.upload);
  const dataKey = Buffer.from(input.dataKey);
  const aad = Buffer.from(input.aad);
  return {
    browserSessionId: input.browserSessionId,
    controllerGeneration: input.controllerGeneration,
    operationId: input.operationId,
    objectKey: input.objectKey,
    afterCapture: input.afterCapture,
    dataKey,
    aad,
    upload,
  };
}

export function captureRequestDigest(input: ValidatedBrowserStateCaptureInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 2,
        operationId: input.operationId,
        browserSessionId: input.browserSessionId,
        controllerGeneration: input.controllerGeneration,
        objectKey: input.objectKey,
        afterCapture: input.afterCapture,
        dataKeyDigest: createHash("sha256").update(input.dataKey).digest("hex"),
        associatedDataDigest: createHash("sha256").update(input.aad).digest("hex"),
      }),
      "utf8",
    )
    .digest("hex");
}
