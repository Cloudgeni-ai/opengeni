import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getSettings } from "@opengeni/config";
import {
  classifyObjectStorageFailure,
  createObjectStorage,
  ObjectBodyIncompleteError,
} from "../src/index";

// A store that is down for a while (a host reboot, a restart) must read as
// `unreachable`, so the caller can wait for it; a store that answers "no"
// must read as `refused`, so the caller fails at once. The S3 cases go
// through the real SDK against a local endpoint.

function s3(endpoint: string) {
  return createObjectStorage({
    ...getSettings(),
    objectStorageBackend: "s3-compatible",
    objectStorageBucket: "test-bucket",
    objectStorageEndpoint: endpoint,
    objectStorageInternalEndpoint: undefined,
    objectStorageAccessKeyId: "synthetic-test",
    objectStorageSecretAccessKey: "synthetic-test",
  })!;
}

function s3Error(code: string, status: number): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>synthetic</Message><RequestId>1</RequestId></Error>`,
    { status, headers: { "content-type": "application/xml" } },
  );
}

describe("classifyObjectStorageFailure through the S3 SDK", () => {
  let server: ReturnType<typeof Bun.serve>;
  let answer: () => Response = () => new Response("ok");
  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
  });
  afterAll(() => {
    void server.stop(true);
  });
  const failure = async () =>
    await s3(`http://127.0.0.1:${server.port}`)
      .getObjectBytes("workspaces/w/files/f/original")
      .then(
        () => {
          throw new Error("expected the read to fail");
        },
        (error: unknown) => error,
      );

  test("a store that refuses connections is unreachable", async () => {
    // Nothing listens on a port that was just closed.
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const endpoint = `http://127.0.0.1:${closed.port}`;
    await closed.stop(true);
    const error = await s3(endpoint)
      .getObjectBytes("workspaces/w/files/f/original")
      .catch((caught: unknown) => caught);
    expect(classifyObjectStorageFailure(error)).toBe("unreachable");
  });

  test("a name that does not resolve is unreachable", async () => {
    const error = await s3("http://storage.invalid:9000")
      .getObjectBytes("workspaces/w/files/f/original")
      .catch((caught: unknown) => caught);
    expect(classifyObjectStorageFailure(error)).toBe("unreachable");
  });

  test("a reverse proxy answering 502/503/504 and a failing store are unreachable", async () => {
    for (const status of [502, 503, 504]) {
      answer = () => new Response("Bad gateway", { status });
      expect(classifyObjectStorageFailure(await failure())).toBe("unreachable");
    }
    answer = () => s3Error("InternalError", 500);
    expect(classifyObjectStorageFailure(await failure())).toBe("unreachable");
    answer = () => s3Error("SlowDown", 503);
    expect(classifyObjectStorageFailure(await failure())).toBe("unreachable");
  });

  test("access denied and bad credentials are refused", async () => {
    answer = () => s3Error("AccessDenied", 403);
    expect(classifyObjectStorageFailure(await failure())).toBe("refused");
    answer = () => s3Error("InvalidAccessKeyId", 403);
    expect(classifyObjectStorageFailure(await failure())).toBe("refused");
    answer = () => s3Error("SignatureDoesNotMatch", 403);
    expect(classifyObjectStorageFailure(await failure())).toBe("refused");
    answer = () => s3Error("InvalidRequest", 400);
    expect(classifyObjectStorageFailure(await failure())).toBe("refused");
  });
});

describe("classifyObjectStorageFailure on provider error shapes", () => {
  test("Azure RestError: a request that could not be sent or a 5xx is unreachable", () => {
    expect(
      classifyObjectStorageFailure(
        Object.assign(new Error("connect ECONNREFUSED"), {
          name: "RestError",
          code: "REQUEST_SEND_ERROR",
        }),
      ),
    ).toBe("unreachable");
    expect(
      classifyObjectStorageFailure(
        Object.assign(new Error("busy"), {
          name: "RestError",
          code: "ServerBusy",
          statusCode: 503,
        }),
      ),
    ).toBe("unreachable");
  });

  test("Azure RestError: authentication and authorization failures are refused", () => {
    expect(
      classifyObjectStorageFailure(
        Object.assign(new Error("denied"), {
          name: "RestError",
          code: "AuthorizationPermissionMismatch",
          statusCode: 403,
        }),
      ),
    ).toBe("refused");
  });

  test("Google Cloud Storage ApiError keeps the status in code", () => {
    expect(classifyObjectStorageFailure(Object.assign(new Error("x"), { code: 503 }))).toBe(
      "unreachable",
    );
    expect(classifyObjectStorageFailure(Object.assign(new Error("x"), { code: 403 }))).toBe(
      "refused",
    );
  });

  test("transport errors wrapped by fetch or grouped by Node are unreachable", () => {
    expect(
      classifyObjectStorageFailure(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("Connect Timeout Error"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        }),
      ),
    ).toBe("unreachable");
    expect(
      classifyObjectStorageFailure(
        new AggregateError([
          Object.assign(new Error("connect ECONNREFUSED ::1:9000"), { code: "ECONNREFUSED" }),
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9000"), {
            code: "ECONNREFUSED",
          }),
        ]),
      ),
    ).toBe("unreachable");
  });

  test("a refusal anywhere in the chain wins over a transport sign", () => {
    expect(
      classifyObjectStorageFailure(
        Object.assign(new Error("denied"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        }),
      ),
    ).toBe("refused");
  });

  test("an incomplete body is unknown even when a reset caused it", () => {
    const reset = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
    expect(classifyObjectStorageFailure(new ObjectBodyIncompleteError("k", { cause: reset }))).toBe(
      "unknown",
    );
  });

  test("anything else is unknown", () => {
    expect(classifyObjectStorageFailure(new Error("something else"))).toBe("unknown");
    expect(classifyObjectStorageFailure(new TypeError("x is not a function"))).toBe("unknown");
    expect(classifyObjectStorageFailure("text")).toBe("unknown");
    expect(classifyObjectStorageFailure(null)).toBe("unknown");
  });
});
