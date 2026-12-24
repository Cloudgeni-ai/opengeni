import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep the database posture findings that explain an unready process", () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (line: string) => lines.push(line);
  const findings =
    "missing EXECUTE on opengeni_private.newer_v1(uuid, text[]); unknown routine opengeni_private.other_v1(jsonb) exposes SECURITY DEFINER execution";
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "api" },
    );
    observability.warn("Runtime database posture is degraded", {
      source: "api",
      findingCount: 2,
      databasePostureFindings: findings,
    });
    // Anything outside the grammar is dropped, never published.
    observability.warn("Runtime database posture is degraded", {
      findingCount: 1,
      databasePostureFindings: "postgres://user:secret@db/x",
    });
  } finally {
    console.warn = original;
  }
  const [named, refused] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(named).toMatchObject({ findingCount: 2, databasePostureFindings: findings });
  expect(refused).toMatchObject({ findingCount: 1 });
  expect(refused).not.toHaveProperty("databasePostureFindings");
});
