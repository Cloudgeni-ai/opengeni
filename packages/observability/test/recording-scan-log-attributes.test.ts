import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("a meeting track's speaker scan and transcript log lines keep where their time went", () => {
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
      decodeMilliseconds: 6_400,
      prepareMilliseconds: 6_500,
      soundMilliseconds: 600,
      transcribeMilliseconds: 14_500,
      diarizeMilliseconds: 15_200,
      speakerReusedMilliseconds: 4_170_000,
      speakerModelChunks: 16,
      speakerWaitedMilliseconds: 0,
      speakerRanMilliseconds: 15_100,
    };
    observability.info("scanned a meeting's speakers while it records", scanned);
    observability.info("scanned a meeting's speakers while it records", {
      audioMilliseconds: "4470000",
      previouslyScannedMilliseconds: -1,
      scannedMilliseconds: Number.NaN,
      elapsedMilliseconds: "slow",
      speakerReusedMilliseconds: "all",
      speakerModelChunks: -3,
    });
    const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(kept).toMatchObject(scanned);
    for (const field of Object.keys(scanned).filter((name) => name !== "trackNumber")) {
      expect(rejected).not.toHaveProperty(field);
    }
  } finally {
    console.log = original;
  }
});
