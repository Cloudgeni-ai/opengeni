import { describe, expect, test } from "bun:test";

import { environment, parseOrchestratorBackend } from "./run-test-shard";

describe("real-service shard environment", () => {
  const source = {
    PATH: "/usr/bin",
    OPENGENI_ORCHESTRATOR: "postgres",
    OPENGENI_TEMPORAL_HOST: "temporal:7233",
  };

  test("strips inherited Opengeni settings and keeps the default orchestrator", () => {
    const env = environment(undefined, source);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.OPENGENI_ORCHESTRATOR).toBeUndefined();
    expect(env.OPENGENI_TEMPORAL_HOST).toBeUndefined();
    expect(env.OPENGENI_REQUIRE_REAL_DB).toBe("1");
  });

  test("the Postgres-orchestrator variant sets only OPENGENI_ORCHESTRATOR", () => {
    const env = environment("postgres", source);
    const baseline = environment(undefined, source);
    expect(env).toEqual({ ...baseline, OPENGENI_ORCHESTRATOR: "postgres" });
  });

  test("rejects unknown orchestrators", () => {
    expect(parseOrchestratorBackend(undefined)).toBeUndefined();
    expect(parseOrchestratorBackend("postgres")).toBe("postgres");
    expect(parseOrchestratorBackend("temporal")).toBe("temporal");
    expect(() => parseOrchestratorBackend("postgress")).toThrow("--orchestrator must be");
  });
});
