import { RECORDING_EXCERPT_MAX_BYTES } from "@opengeni/contracts";
import { createHash } from "node:crypto";
import { ScreenshotValidationError, ascii, canonicalMediaType } from "./image-formats";

export type RetainableSessionAudioMediaType = "audio/mpeg" | "audio/wav";

export type ValidatedSessionAudio = {
  bytes: Uint8Array;
  mediaType: RetainableSessionAudioMediaType;
  extension: "mp3" | "wav";
  sizeBytes: number;
  sha256: string;
};

/**
 * Validate a recording audio excerpt from its bytes: an MP3 stream (an ID3
 * tag or an MPEG audio frame header first) or a RIFF WAVE file.
 */
export function validateRetainableSessionAudio(input: {
  bytes: Uint8Array;
  declaredMediaType?: string;
}): ValidatedSessionAudio {
  const bytes = input.bytes;
  if (bytes.byteLength === 0) {
    throw new ScreenshotValidationError("invalid_content", "session audio is empty");
  }
  if (bytes.byteLength > RECORDING_EXCERPT_MAX_BYTES) {
    throw new ScreenshotValidationError(
      "oversized",
      `session audio exceeds ${RECORDING_EXCERPT_MAX_BYTES} bytes`,
    );
  }
  let identity: Pick<ValidatedSessionAudio, "mediaType" | "extension">;
  if (isMp3(bytes)) identity = { mediaType: "audio/mpeg", extension: "mp3" };
  else if (isWav(bytes)) identity = { mediaType: "audio/wav", extension: "wav" };
  else throw new ScreenshotValidationError("unsupported", "session audio format is unsupported");
  if (
    input.declaredMediaType &&
    canonicalMediaType(input.declaredMediaType) !== identity.mediaType
  ) {
    throw new ScreenshotValidationError(
      "invalid_content",
      "session audio MIME does not match its bytes",
    );
  }
  return {
    bytes,
    ...identity,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function isMp3(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 3 && ascii(bytes, 0, 3) === "ID3") return true;
  return bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
}

function isWav(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE";
}
