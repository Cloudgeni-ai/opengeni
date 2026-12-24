import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createGitHubAppInstallationTokenWithSigningSettings } from "../src/index";

const originalFetch = globalThis.fetch;
let settings: { githubAppId: string; githubAppPrivateKey: string };

beforeAll(() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  settings = {
    githubAppId: "12345",
    githubAppPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Answers in order; the last answer repeats. */
function answer(...answers: Array<(init: RequestInit) => Response | Promise<Response>>) {
  const requests = { count: 0 };
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const next = answers[Math.min(requests.count, answers.length - 1)]!;
    requests.count += 1;
    return await next(init);
  }) as unknown as typeof fetch;
  return requests;
}

const minted = () => Response.json({ token: "ghs_test", expires_at: null }, { status: 201 });
const refused = (status: number) => () => Response.json({ message: "no" }, { status });
const disconnected = () => {
  throw new TypeError("fetch failed");
};
const mint = (extra: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  createGitHubAppInstallationTokenWithSigningSettings(settings as never, {
    installationId: 123,
    repositoryIds: [456],
    ...extra,
  });

describe("GitHub installation token retries", () => {
  test.each([
    ["a server error", refused(502)],
    ["a lost connection", disconnected],
  ])("%s is asked again", async (_label, first) => {
    const requests = answer(first, minted);
    expect((await mint()).token).toBe("ghs_test");
    expect(requests.count).toBe(2);
  });

  test("a lasting server error is reported after three requests", async () => {
    const requests = answer(refused(503));
    await expect(mint()).rejects.toMatchObject({ name: "GitHubAppApiError", status: 503 });
    expect(requests.count).toBe(3);
  });

  test.each([401, 403, 404, 422, 429])("a %d refusal is asked once", async (status) => {
    const requests = answer(refused(status), minted);
    await expect(mint()).rejects.toMatchObject({ name: "GitHubAppApiError", status });
    expect(requests.count).toBe(1);
  });

  test("the deadline covers every try and reports the last failure", async () => {
    const requests = answer(refused(502));
    await expect(mint({ timeoutMs: 50 })).rejects.toMatchObject({ status: 502 });
    expect(requests.count).toBe(1);
  });

  test("a request that times out is not repeated", async () => {
    const requests = answer(
      (init) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    await expect(mint({ timeoutMs: 50 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(requests.count).toBe(1);
  });

  test("a caller that gives up stops the wait at once", async () => {
    const caller = new AbortController();
    const reason = new Error("turn cancelled");
    const requests = answer(() => {
      setTimeout(() => caller.abort(reason), 10);
      return refused(502)();
    });
    await expect(mint({ signal: caller.signal })).rejects.toBe(reason);
    expect(requests.count).toBe(1);
  });
});
