import { describe, expect, test } from "bun:test";
import { OpenGeniApiError, OpenGeniClient, type FetchLike } from "../src";
import { OpenGeniRecordingsClient } from "../src/recordings";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const json = { "content-type": "application/json" };

/** The recordings client over the real transport, with every request answered by `answer`. */
function recordingsAnswering(answer: () => Response) {
  const fetch: FetchLike = async () => answer();
  return new OpenGeniRecordingsClient(
    new OpenGeniClient({
      baseUrl: "https://host.example.test/api/opengeni",
      fetch,
      readRetry: false,
    }),
  );
}

async function listed(answer: () => Response): Promise<unknown> {
  return await recordingsAnswering(answer)
    .listRecordings(WORKSPACE, { purpose: "dictation", limit: 10 })
    .then(
      (value) => value,
      (error: unknown) => error,
    );
}

describe("listRecordings answers", () => {
  test("a recordings list resolves as sent", async () => {
    const recording = { id: "dictation-1", state: "ready", purpose: "dictation" };
    const page = await listed(
      () =>
        new Response(JSON.stringify({ recordings: [recording], nextBefore: null }), {
          headers: json,
        }),
    );
    expect(page).toEqual({ recordings: [recording], nextBefore: null });
  });

  test("a missing or malformed cursor is the end of the list", async () => {
    const page = await listed(
      () =>
        new Response(JSON.stringify({ recordings: [], nextBefore: { id: 3 } }), { headers: json }),
    );
    expect(page).toEqual({ recordings: [], nextBefore: null });
  });

  // A host proxy or test double that answers the route with something else:
  // another route's body (here a session), a differently named list, nothing,
  // or entries without ids. Each is a typed error, never a value without
  // `recordings` for a caller to crash on.
  for (const [name, body] of [
    ["another route's body", { id: "session-1", status: "running", workspaceId: WORKSPACE }],
    ["a list under another name", { items: [] }],
    ["an empty object", {}],
    ["a bare array", []],
    ["null", null],
    ["entries without ids", { recordings: [{ state: "ready" }], nextBefore: null }],
  ] as const) {
    test(`${name} is an invalid_response error`, async () => {
      const error = await listed(() => new Response(JSON.stringify(body), { headers: json }));
      expect(error).toBeInstanceOf(OpenGeniApiError);
      expect((error as OpenGeniApiError).code).toBe("invalid_response");
      expect((error as OpenGeniApiError).retryable).toBe(false);
    });
  }

  test("an empty, HTML or error answer rejects too", async () => {
    const empty = await listed(() => new Response(null, { status: 204 }));
    const html = await listed(
      () =>
        new Response("<!doctype html><title>App</title>", {
          headers: { "content-type": "text/html" },
        }),
    );
    const refused = await listed(
      () =>
        new Response(JSON.stringify({ error: { code: "not_found", message: "Not found." } }), {
          status: 404,
          headers: json,
        }),
    );
    for (const error of [empty, html, refused]) expect(error).toBeInstanceOf(OpenGeniApiError);
    expect((refused as OpenGeniApiError).status).toBe(404);
  });
});

describe("createRecordingLiveSession", () => {
  test("names the live protocols the caller speaks in the query, and nothing without them", async () => {
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(String(url));
      return new Response("{}", { status: 201, headers: json });
    };
    const recordings = new OpenGeniRecordingsClient(
      new OpenGeniClient({ baseUrl: "https://host.example.test/api/opengeni", fetch }),
    );
    await recordings.createRecordingLiveSession(WORKSPACE, "r", { trackNumber: 0 });
    await recordings.createRecordingLiveSession(
      WORKSPACE,
      "r",
      { trackNumber: 0 },
      { protocols: ["openai.realtime", "aws.transcribe_streaming"] },
    );
    expect(new URL(urls[0]!).searchParams.has("protocols")).toBe(false);
    expect(new URL(urls[1]!).searchParams.get("protocols")).toBe(
      "openai.realtime,aws.transcribe_streaming",
    );
  });
});

describe("deleteRecordingAudio", () => {
  test("deletes the meeting's audio and returns the meeting the server answers", async () => {
    const requests: { method: string; url: string }[] = [];
    const meeting = { id: "r 1", audioDeletedAt: "2026-12-16T12:00:00.000Z" };
    const fetch: FetchLike = async (url, init) => {
      requests.push({ method: String(init?.method), url: String(url) });
      return new Response(JSON.stringify(meeting), { status: 200, headers: json });
    };
    const recordings = new OpenGeniRecordingsClient(
      new OpenGeniClient({ baseUrl: "https://host.example.test/api/opengeni", fetch }),
    );
    expect(await recordings.deleteRecordingAudio(WORKSPACE, "r 1")).toEqual(meeting as never);
    expect(requests).toEqual([
      {
        method: "DELETE",
        url: `https://host.example.test/api/opengeni/v1/workspaces/${WORKSPACE}/recordings/r%201/audio`,
      },
    ]);
  });
});
