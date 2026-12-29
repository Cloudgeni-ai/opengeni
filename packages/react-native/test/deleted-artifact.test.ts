import { expect, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import { isDeletedArtifactError } from "../src/timeline/deleted-artifact";

test("a chat image is called deleted only from the server's typed answer", () => {
  const gone = JSON.stringify({ available: false, reason: "deleted" });
  expect(isDeletedArtifactError(new OpenGeniApiError(404, gone))).toBe(true);
  // Everything else keeps the way to try again.
  expect(isDeletedArtifactError(new OpenGeniApiError(503, gone))).toBe(false);
  expect(isDeletedArtifactError(new OpenGeniApiError(404, "not found"))).toBe(false);
  expect(isDeletedArtifactError(new OpenGeniApiError(404, "null"))).toBe(false);
  expect(isDeletedArtifactError(new TypeError("Failed to fetch"))).toBe(false);
});
