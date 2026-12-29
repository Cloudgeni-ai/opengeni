import sharp from "sharp";
import {
  type ComputerControlFrame,
  type ExpectedComputerFrameEvidence,
  validateComputerControlFrameEvidence,
} from "@opengeni/runtime/sandbox";
import { createHash } from "node:crypto";
import { ApiHttpError } from "../../http/api-error";
import { USER_CONTENT_SECURITY_HEADERS } from "../../http/user-content";
import { MODEL_COMPUTER_FRAME_MAX_BYTES } from "./requests";

const MODEL_COMPUTER_FRAME_ATTEMPTS = [
  { format: "jpeg", quality: 55, maxWidth: 1_024, maxHeight: 768 },
  { format: "jpeg", quality: 30, maxWidth: 640, maxHeight: 480 },
] as const;

type ComputerFrameCaptureClient = {
  capture(
    targetId: string,
    options: {
      format?: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
    },
  ): Promise<ComputerControlFrame>;
};

export function validateComputerFrameForApi(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  return validateComputerControlFrameEvidence(frame, expected);
}

export async function captureModelComputerFrame(
  sessionClient: ComputerFrameCaptureClient,
  expected: ExpectedComputerFrameEvidence,
): Promise<ComputerControlFrame> {
  for (const options of MODEL_COMPUTER_FRAME_ATTEMPTS) {
    const captured = validateComputerFrameForApi(
      await sessionClient.capture(expected.targetId, options),
      expected,
    );
    const fitted = await fitModelComputerFrame(captured, expected, options.quality);
    if (fitted) return fitted;
  }
  throw new ApiHttpError(422, {
    code: "limit_exceeded",
    message:
      "This screen image stays too large for the model even after compression. Observe a smaller window instead.",
    retryable: false,
    outcomeUnknown: false,
  });
}

/** Some adapters (for example CUA) only produce PNG, which ignores the JPEG
 * request and can exceed the model bound on photographic content. Re-encode
 * the exact same pixels as JPEG: frame identity and dimensions are unchanged,
 * so pointer coordinates bound to this frame stay valid. */
async function fitModelComputerFrame(
  frame: ComputerControlFrame,
  expected: ExpectedComputerFrameEvidence,
  quality: number,
): Promise<ComputerControlFrame | null> {
  if (frame.data.byteLength <= MODEL_COMPUTER_FRAME_MAX_BYTES) return frame;
  if (frame.mediaType !== "image/png") return null;
  const jpeg = await sharp(frame.data, { limitInputPixels: 4_096 * 4_096, failOn: "error" })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality })
    .toBuffer({ resolveWithObject: true });
  if (
    jpeg.info.width !== frame.metadata.width ||
    jpeg.info.height !== frame.metadata.height ||
    jpeg.data.byteLength > MODEL_COMPUTER_FRAME_MAX_BYTES
  ) {
    return null;
  }
  const data = new Uint8Array(jpeg.data);
  const metadataHeader = Buffer.from(
    JSON.stringify({
      ...frame.metadata,
      mediaType: "image/jpeg",
      sha256: createHash("sha256").update(data).digest("hex"),
    }),
  ).toString("base64url");
  return validateComputerFrameForApi({ data, mediaType: "image/jpeg", metadataHeader }, expected);
}

/** One validated screen frame, served as sandboxed, non-embeddable user content. */
export function computerScreenshotResponse(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
): Response {
  // Copy exactly the image bytes: a Node Buffer view may share a larger
  // backing allocation, which `.slice().buffer` would expose whole.
  return new Response(new Uint8Array(frame.data).buffer, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-type": frame.mediaType,
      "x-opengeni-computer-frame": frame.metadataHeader,
      ...USER_CONTENT_SECURITY_HEADERS,
    },
  });
}
