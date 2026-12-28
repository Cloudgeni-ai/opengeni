import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicRequestError, CompactionProviderResponseError } from "@opengeni/runtime";
import { APIConnectionError, APIError } from "openai";
import { PROVIDER_UNREACHABLE_RECOVERY_CODE } from "../src/activities/agent-turn/errors";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import {
  isProviderUnreachableFailure,
  isTransientProviderError,
  providerRecoveryCode,
} from "../src/activities/agent-turn/errors/provider-errors";
import { providerRecoveryResult } from "../src/activities/agent-turn/errors/provider-recovery";
import { shouldRecoverCompactionProviderFailure } from "../src/activities/agent-turn/errors/compaction-recovery";
import {
  configureWorkerConnectivityProbe,
  probeWorkerConnectivity,
  workerConnectivity,
  WORKER_CONNECTIVITY_CACHE_MS,
} from "../src/activities/agent-turn/worker-connectivity";
import { compactionProviderFailureDiagnostics } from "@opengeni/runtime";

afterEach(() => configureWorkerConnectivityProbe(null));

describe("a request the provider timed out before answering", () => {
  const timeouts = [
    new AnthropicRequestError(
      "Claude request failed (HTTP 408)",
      408,
      "anthropic_http_error",
      { type: "timeout_error", message: "Request timed out" },
      new Headers({ "request-id": "req_fixture" }),
    ),
    APIError.generate(
      408,
      { error: { type: "timeout_error", message: "Request timed out" } },
      undefined,
      new Headers(),
    ),
  ];

  test("retries the same turn within the provider recovery budget", () => {
    for (const error of timeouts) {
      expect(isTransientProviderError(error)).toBe(true);
      const failure = agentRunFailurePayload(error);
      expect(failure).toMatchObject({
        code: "provider_unavailable",
        retryable: true,
        timeoutClass: "provider_request",
        responseObserved: false,
        providerCondition: "unresponsive",
      });
      const code = providerRecoveryCode(error, failure, { workerOffline: true });
      expect(code).toBe("provider_unavailable");
      expect(providerRecoveryResult({ failureCode: code, attemptNumber: 1 }).status).toBe(
        "recovering",
      );
    }
  });

  test("keeps the provider's request id and drops nothing it already recorded", () => {
    expect(agentRunFailurePayload(timeouts[0]!)).toMatchObject({
      error: "Claude request failed (HTTP 408)",
      requestId: "req_fixture",
      detail: "timeout_error: Request timed out",
    });
  });
});

describe("an unreachable model endpoint", () => {
  const failureOf = (error: unknown) => agentRunFailurePayload(error);

  test("waits for the connection only when the worker itself is offline", () => {
    const error = new APIConnectionError({});
    const failure = failureOf(error);
    expect(isProviderUnreachableFailure(error, failure)).toBe(true);
    expect(providerRecoveryCode(error, failure, { workerOffline: true })).toBe(
      PROVIDER_UNREACHABLE_RECOVERY_CODE,
    );
    // Online: a refused or misconfigured endpoint fails after the short budget.
    expect(providerRecoveryCode(error, failure, { workerOffline: false })).toBe(
      "provider_unavailable",
    );
  });

  test("an unreachable checkpoint request is recognized through its wrapper", () => {
    const cause = new APIConnectionError({ message: "Connection error." });
    const wrapped = new CompactionProviderResponseError(
      compactionProviderFailureDiagnostics(cause),
      cause,
    );
    const failure = failureOf(wrapped);
    expect(failure).toMatchObject({
      error: "The context checkpoint request did not finish. The same turn will retry it.",
      code: "provider_unavailable",
      retryable: true,
    });
    expect(isProviderUnreachableFailure(wrapped, failure)).toBe(true);
  });

  test("an answered failure never asks for the worker's connectivity", () => {
    const answered = Object.assign(new Error("Connection error."), { status: 502 });
    expect(isProviderUnreachableFailure(answered, failureOf(answered))).toBe(false);
    const dropped = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(isProviderUnreachableFailure(dropped, failureOf(dropped))).toBe(false);
  });
});

describe("a call whose HTTP/2 stream or connection the provider ended", () => {
  for (const code of ["HTTP2StreamReset", "HTTP2RefusedStream", "HTTP2GoAway"]) {
    const lost = Object.assign(new Error(`${code} fetching "https://provider.example.test/"`), {
      code,
    });

    test(`${code} retries the same turn like a reset socket`, () => {
      const failure = agentRunFailurePayload(lost);
      expect(failure).toMatchObject({ code: "provider_unavailable", retryable: true });
      expect(isProviderUnreachableFailure(lost, failure)).toBe(false);
    });

    test(`${code} on a checkpoint request retries the same turn too`, () => {
      const wrapped = new CompactionProviderResponseError(
        compactionProviderFailureDiagnostics(lost),
        lost,
      );
      expect(shouldRecoverCompactionProviderFailure(wrapped)).toBe(true);
      expect(agentRunFailurePayload(wrapped)).toMatchObject({
        code: "provider_unavailable",
        retryable: true,
      });
    });
  }
});

describe("the worker connectivity signal", () => {
  test("is online as soon as one probe target connects", async () => {
    const attempts: string[] = [];
    const result = await probeWorkerConnectivity({
      targets: [
        { host: "192.0.2.1", port: 443 },
        { host: "192.0.2.2", port: 443 },
      ],
      connect: async (target) => {
        attempts.push(target.host);
        if (target.host === "192.0.2.1") throw new Error("ENETUNREACH");
      },
    });
    expect(result).toBe("online");
    expect(attempts.sort()).toEqual(["192.0.2.1", "192.0.2.2"]);
  });

  test("is offline when no probe target connects", async () => {
    const result = await probeWorkerConnectivity({
      targets: [{ host: "192.0.2.1", port: 443 }],
      connect: async () => {
        throw new Error("ENETUNREACH");
      },
    });
    expect(result).toBe("offline");
  });

  test("probes once per cache window", async () => {
    let probes = 0;
    configureWorkerConnectivityProbe(async () => {
      probes += 1;
      return "offline";
    });
    expect(await workerConnectivity(1_000)).toBe("offline");
    expect(await workerConnectivity(1_000 + WORKER_CONNECTIVITY_CACHE_MS - 1)).toBe("offline");
    expect(probes).toBe(1);
    expect(await workerConnectivity(1_000 + WORKER_CONNECTIVITY_CACHE_MS)).toBe("offline");
    expect(probes).toBe(2);
  });
});
