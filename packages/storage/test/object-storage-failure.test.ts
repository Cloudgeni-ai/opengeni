import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  test("a request timeout is unreachable although S3 answers it with 400", async () => {
    answer = () => s3Error("RequestTimeout", 400);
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

  test("an expired session token is unknown, not refused: a renewing credential source clears it", async () => {
    answer = () => s3Error("ExpiredToken", 400);
    expect(classifyObjectStorageFailure(await failure())).toBe("unknown");
    answer = () => s3Error("TokenRefreshRequired", 400);
    expect(classifyObjectStorageFailure(await failure())).toBe("unknown");
    // A token that is not a token at all stays refused.
    answer = () => s3Error("InvalidToken", 400);
    expect(classifyObjectStorageFailure(await failure())).toBe("refused");
  });
});

// aws-s3 on the AWS SDK default chain with a web identity (IRSA): the SDK
// renews the role through STS about once an hour. An STS answer that AWS
// documents as passing must not fail a chat as if storage had refused it.
describe("classifyObjectStorageFailure while the default chain renews a web identity", () => {
  // Every AWS_ setting is cleared, so nothing in the environment can send
  // the SDK to a real credential source or endpoint.
  const saved = new Map<string, string | undefined>();
  let sts: ReturnType<typeof Bun.serve>;
  let s3Server: ReturnType<typeof Bun.serve>;
  let stsAnswer = "IDPCommunicationError";
  let tokenDir = "";
  beforeAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AWS_")) saved.set(key, process.env[key]);
    }
    sts = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${stsAnswer}</Code><Message>synthetic</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
          { status: 400, headers: { "content-type": "text/xml" } },
        ),
    });
    s3Server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    tokenDir = await mkdtemp(join(tmpdir(), "opengeni-web-identity-"));
    await writeFile(join(tokenDir, "token"), "synthetic.web.identity");
    for (const key of saved.keys()) delete process.env[key];
    process.env.AWS_CONFIG_FILE = join(tokenDir, "absent-config");
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(tokenDir, "absent-credentials");
    process.env.AWS_EC2_METADATA_DISABLED = "true";
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE = join(tokenDir, "token");
    process.env.AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/opengeni-worker";
    process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${sts.port}`;
  });
  afterAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AWS_") && !saved.has(key)) delete process.env[key];
    }
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    void sts.stop(true);
    void s3Server.stop(true);
    await rm(tokenDir, { recursive: true, force: true });
  });

  const read = async () =>
    await createObjectStorage({
      ...getSettings(),
      objectStorageBackend: "aws-s3",
      objectStorageBucket: "test-bucket",
      objectStorageRegion: "us-east-1",
      objectStorageEndpoint: `http://127.0.0.1:${s3Server.port}`,
      objectStorageInternalEndpoint: undefined,
      objectStorageForcePathStyle: true,
      objectStorageAccessKeyId: undefined,
      objectStorageSecretAccessKey: undefined,
    })!
      .getObjectBytes("workspaces/w/files/f/original")
      .then(
        () => {
          throw new Error("expected the read to fail");
        },
        (error: unknown) => error,
      );

  test("STS answers that pass with the next renewal are unknown, not refused", async () => {
    for (const answer of ["IDPCommunicationError", "ExpiredTokenException"]) {
      stsAnswer = answer;
      const error = (await read()) as { name?: string; $metadata?: { httpStatusCode?: number } };
      // The real SDK error: an STS answer with HTTP 400, not storage's.
      expect(error.name).toBe(`${answer.replace(/Exception$/, "")}Exception`);
      expect(error.$metadata?.httpStatusCode).toBe(400);
      expect(classifyObjectStorageFailure(error)).toBe("unknown");
    }
  });

  test("STS throttling the renewal is unreachable, not refused", async () => {
    stsAnswer = "Throttling";
    const error = (await read()) as { name?: string; $metadata?: { httpStatusCode?: number } };
    expect(error.name).toBe("Throttling");
    expect(error.$metadata?.httpStatusCode).toBe(400);
    expect(classifyObjectStorageFailure(error)).toBe("unreachable");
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
