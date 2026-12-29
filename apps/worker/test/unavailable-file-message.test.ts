import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { FileAsset } from "@opengeni/contracts";
import * as opengeniDb from "@opengeni/db";
import type { Database } from "@opengeni/db";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { assertFileResourcesRemainAuthorized } from "../src/activities/agent-turn/file-resources";

const READABLE = "00000000-0000-4000-8000-000000000001";
const UNAVAILABLE = "00000000-0000-4000-8000-000000000002";

let restore = () => {};
afterEach(() => restore());

async function check(fileIds: string[]): Promise<unknown> {
  const spy = spyOn(opengeniDb, "getFilesForSubject").mockImplementation(async (_db, input) =>
    [...new Set(input.fileIds)]
      .filter((id) => id === READABLE)
      .map((id) => ({ id, filename: "readable.txt" }) as FileAsset),
  );
  restore = () => spy.mockRestore();
  try {
    await assertFileResourcesRemainAuthorized(
      {} as Database,
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      null,
      fileIds.map((fileId) => ({ kind: "file" as const, fileId })),
    );
    return null;
  } catch (error) {
    return error;
  }
}

describe("a message whose file the chat can no longer read", () => {
  test("the failed turn says what to do, without identifying the file", async () => {
    const error = await check([READABLE, UNAVAILABLE]);
    const failure = agentRunFailurePayload(error);

    // The code lets the web chat lead with this text instead of "stopped
    // unexpectedly"; the exact shape also proves nothing names the file.
    expect(failure).toEqual({
      error:
        'A file in this message is no longer available to this chat. If it is set to "Only me", share it with the workspace and send the message again.',
      code: "file_unavailable",
      retryable: false,
    });
  });

  test("files the chat can read pass", async () => {
    expect(await check([READABLE, READABLE])).toBeNull();
  });
});
