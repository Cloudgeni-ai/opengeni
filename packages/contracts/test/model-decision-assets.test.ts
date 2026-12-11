import { describe, expect, test } from "bun:test";
import {
  DECISION_ASSETS_MAX_TOTAL_BYTES,
  DECISION_ASSET_MAX_BYTES,
  decodedBase64Bytes,
  ModelDecisionRequest,
} from "../src";

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const file = (head: number[], bytes: number) => {
  const data = Buffer.alloc(bytes);
  Buffer.from(head).copy(data);
  return data.toString("base64");
};
const jpeg = (bytes = 64) => ({
  type: "image" as const,
  format: "jpeg" as const,
  dataBase64: file(JPEG_HEAD, bytes),
});
const questions = {
  ladder: {
    type: "predicate",
    instructions: "Is a ladder visible in the picture?",
    criteria: { true: "A ladder is visible", false: "No ladder is visible" },
  },
};
const request = (assets: unknown, input: unknown = "A site photo: image:frame") => ({
  input,
  questions,
  assets,
});
const issue = (value: unknown) => {
  const parsed = ModelDecisionRequest.safeParse(value);
  return parsed.success ? undefined : parsed.error.issues[0];
};

describe("decision image assets", () => {
  test("named JPEG and PNG assets referenced from input or a question are accepted", () => {
    expect(issue(request({ frame: jpeg() }))).toBeUndefined();
    expect(
      issue({
        input: "Compare the photo with the plan",
        questions: { same: { type: "predicate", instructions: "Does frame match site-plan.v2?" } },
        assets: {
          frame: jpeg(),
          "site-plan.v2": { type: "image", format: "png", dataBase64: file(PNG_HEAD, 40) },
        },
      }),
    ).toBeUndefined();
    // Requests without assets are unchanged.
    expect(issue({ input: "x", questions })).toBeUndefined();
  });

  test("an asset nothing refers to is refused at its name", () => {
    expect(issue(request({ frame: jpeg(), other: jpeg() }))).toMatchObject({
      path: ["assets", "other"],
    });
  });

  test("malformed assets are refused with the offending field", () => {
    const data = jpeg().dataBase64;
    for (const [assets, path] of [
      [{ frame: { ...jpeg(), format: "gif" } }, ["assets", "frame", "format"]],
      [{ frame: { format: "jpeg", dataBase64: data } }, ["assets", "frame", "type"]],
      [{ frame: { ...jpeg(), url: "https://x" } }, ["assets", "frame"]],
      [{ frame: { ...jpeg(), dataBase64: `data:image/jpeg;base64,${data}` } }, null],
      [{ frame: { ...jpeg(), dataBase64: data.slice(1) } }, null],
      [{ frame: { ...jpeg(), dataBase64: "" } }, null],
      [{ frame: { ...jpeg(), format: "png" } }, ["assets", "frame", "dataBase64"]],
      [{ "bad name": jpeg() }, ["assets", "bad name"]],
      [{ "": jpeg() }, ["assets", ""]],
    ] as const) {
      const found = issue(request(assets, "frame bad name"));
      expect(found).toBeDefined();
      if (path) expect(found!.path).toEqual([...path]);
      else expect(found!.path.slice(0, 3)).toEqual(["assets", "frame", "dataBase64"]);
    }
  });

  test("each image and the request's images together are size-capped on decoded bytes", () => {
    expect(decodedBase64Bytes(file(JPEG_HEAD, 10))).toBe(10);
    expect(decodedBase64Bytes(file(JPEG_HEAD, 11))).toBe(11);
    expect(decodedBase64Bytes(file(JPEG_HEAD, 12))).toBe(12);
    expect(issue(request({ frame: jpeg(DECISION_ASSET_MAX_BYTES) }))).toBeUndefined();
    expect(issue(request({ frame: jpeg(DECISION_ASSET_MAX_BYTES + 1) }))).toMatchObject({
      path: ["assets", "frame", "dataBase64"],
    });
    const count = Math.floor(DECISION_ASSETS_MAX_TOTAL_BYTES / DECISION_ASSET_MAX_BYTES);
    const full = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`a${i}`, jpeg(DECISION_ASSET_MAX_BYTES)]),
    );
    const input = Object.keys(full).join(" ");
    expect(issue(request(full, input))).toBeUndefined();
    expect(issue(request({ ...full, extra: jpeg(1024) }, `${input} extra`))).toMatchObject({
      path: ["assets"],
    });
  });
});
