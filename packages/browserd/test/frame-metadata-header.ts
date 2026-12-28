import { type BrowserFrameMetadata, parseBrowserFrameMetadata } from "../src";

/** Reads the frame metadata header the way a client of the controller does. */
export function decodeBrowserFrameMetadataHeader(value: string): BrowserFrameMetadata {
  return parseBrowserFrameMetadata(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
}
