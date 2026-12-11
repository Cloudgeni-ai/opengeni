import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("a live speaker scan's log line keeps how far it reached and how long it took", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker-control" },
    );
    const scanned = {
      trackNumber: 0,
      audioMilliseconds: 4_470_000,
      previouslyScannedMilliseconds: 4_170_000,
      scannedMilliseconds: 4_465_000,
      elapsedMilliseconds: 21_400,
    };
    observability.info("scanned a meeting's speakers while it records", scanned);
    observability.info("scanned a meeting's speakers while it records", {
      audioMilliseconds: "4470000",
      previouslyScannedMilliseconds: -1,
      scannedMilliseconds: Number.NaN,
      elapsedMilliseconds: "slow",
    });
    const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(kept).toMatchObject(scanned);
    for (const key of Object.keys(scanned).filter((key) => key !== "trackNumber")) {
      expect(rejected).not.toHaveProperty(key);
    }
  } finally {
    console.log = original;
  }
});
