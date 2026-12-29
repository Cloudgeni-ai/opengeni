import { describe, expect, test } from "bun:test";
import {
  CALL_RECORDING_MAX_FRAME_BYTES,
  CALL_RECORDING_MAX_FRAME_DIMENSION,
  callRecordingFrameProblem,
} from "../src/recordings";

/** A header-only baseline JPEG: SOI, an APP0-sized filler, SOF0 and EOI. */
function jpeg(width: number, height: number, padding = 0): Uint8Array {
  const filler = [0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
  const sof = [
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x22,
    0x00,
    0x02,
    0x11,
    0x01,
    0x03,
    0x11,
    0x01,
  ];
  return new Uint8Array([0xff, 0xd8, ...filler, ...sof, ...new Array(padding).fill(0), 0xff, 0xd9]);
}

describe("call recording frame validation", () => {
  test("accepts a complete JPEG up to 720p's long side", () => {
    expect(callRecordingFrameProblem(jpeg(1280, 720))).toBeNull();
    expect(callRecordingFrameProblem(jpeg(720, CALL_RECORDING_MAX_FRAME_DIMENSION))).toBeNull();
    expect(callRecordingFrameProblem(jpeg(16, 9))).toBeNull();
  });

  test("refuses a frame larger than 720p", () => {
    expect(callRecordingFrameProblem(jpeg(1920, 1080))).toBe("too_big_dimensions");
    expect(callRecordingFrameProblem(jpeg(720, 1281))).toBe("too_big_dimensions");
  });

  test("refuses bytes that are not a whole JPEG", () => {
    expect(callRecordingFrameProblem(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("not_jpeg");
    expect(callRecordingFrameProblem(jpeg(1280, 720).subarray(0, 20))).toBe("not_jpeg");
    expect(callRecordingFrameProblem(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBe("not_jpeg");
    expect(callRecordingFrameProblem(jpeg(0, 720))).toBe("not_jpeg");
  });

  test("refuses a frame over the byte limit", () => {
    const big = jpeg(1280, 720, CALL_RECORDING_MAX_FRAME_BYTES);
    expect(callRecordingFrameProblem(big)).toBe("too_large");
  });
});
