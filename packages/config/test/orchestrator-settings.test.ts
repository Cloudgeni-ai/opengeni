import { describe, expect, test } from "bun:test";
import { getSettings, resolveOrchestratorEngines } from "../src/index";

describe("orchestrator settings", () => {
  test("Temporal stays the default and runs nothing new", () => {
    const settings = getSettings({});
    expect(settings.orchestrator).toBe("temporal");
    expect(settings.orchestratorDrain).toBe("auto");
    expect(settings.temporalHostConfigured).toBe(false);
    expect(resolveOrchestratorEngines(settings)).toEqual({
      primary: "temporal",
      temporal: true,
      postgres: false,
      postgresDrainNeedsMarker: true,
    });
  });

  test("postgres drains Temporal only when a Temporal host is configured", () => {
    expect(resolveOrchestratorEngines(getSettings({ OPENGENI_ORCHESTRATOR: "postgres" }))).toEqual({
      primary: "postgres",
      temporal: false,
      postgres: true,
      postgresDrainNeedsMarker: false,
    });
    expect(
      resolveOrchestratorEngines(
        getSettings({
          OPENGENI_ORCHESTRATOR: "postgres",
          OPENGENI_TEMPORAL_HOST: "temporal-frontend:7233",
        }),
      ),
    ).toEqual({
      primary: "postgres",
      temporal: true,
      postgres: true,
      postgresDrainNeedsMarker: false,
    });
    expect(
      resolveOrchestratorEngines(
        getSettings({
          OPENGENI_ORCHESTRATOR: "postgres",
          OPENGENI_TEMPORAL_HOST: "temporal-frontend:7233",
          OPENGENI_ORCHESTRATOR_DRAIN: "false",
        }),
      ).temporal,
    ).toBe(false);
  });

  test("explicit drain keeps the Postgres engine running under Temporal", () => {
    expect(
      resolveOrchestratorEngines(getSettings({ OPENGENI_ORCHESTRATOR_DRAIN: "true" })),
    ).toEqual({
      primary: "temporal",
      temporal: true,
      postgres: true,
      postgresDrainNeedsMarker: false,
    });
    expect(
      resolveOrchestratorEngines(getSettings({ OPENGENI_ORCHESTRATOR_DRAIN: "false" })),
    ).toEqual({
      primary: "temporal",
      temporal: true,
      postgres: false,
      postgresDrainNeedsMarker: false,
    });
  });

  test("unknown values are rejected", () => {
    expect(() => getSettings({ OPENGENI_ORCHESTRATOR: "dbos" })).toThrow();
  });
});
