import { describe, expect, test } from "bun:test";
import { environment, orchestratorOption } from "./run-test-shard";

describe("run-test-shard orchestrator option", () => {
  test("omitted flag keeps the default engine and strips inherited settings", () => {
    expect(orchestratorOption(["--tier", "integration"])).toBeUndefined();
    const env = environment({ OPENGENI_ORCHESTRATOR: "postgres", PATH: "/bin" });
    expect(env.OPENGENI_ORCHESTRATOR).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.OPENGENI_REQUIRE_REAL_DB).toBe("1");
  });

  test("--orchestrator postgres selects the Postgres session engine", () => {
    const orchestrator = orchestratorOption(["--orchestrator", "postgres"]);
    expect(orchestrator).toBe("postgres");
    expect(environment({}, { orchestrator }).OPENGENI_ORCHESTRATOR).toBe("postgres");
  });

  test("rejects unknown engines", () => {
    expect(() => orchestratorOption(["--orchestrator", "pgboss"])).toThrow();
    expect(() => orchestratorOption(["--orchestrator"])).toThrow();
  });
});
