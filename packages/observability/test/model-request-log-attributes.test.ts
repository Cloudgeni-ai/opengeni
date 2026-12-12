import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep closed model-request timeout fields and drop anything else", () => {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (line: string) => lines.push(line);
  console.warn = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker" },
    );
    observability.warn("model request did not complete", {
      timeoutClass: "progress_stream",
      transport: "websocket_incremental",
      lastStreamEventType: "response.reasoning_summary_part.added",
      streamEvents: 12,
      streamProgressEvents: 3,
      msSinceProgress: 600_001,
    });
    observability.warn("model request did not complete", {
      timeoutClass: "something else",
      transport: "carrier pigeon",
      lastStreamEventType: 'leak "quoted request text"',
    });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({
    timeoutClass: "progress_stream",
    transport: "websocket_incremental",
    lastStreamEventType: "response.reasoning_summary_part.added",
    streamEvents: 12,
    streamProgressEvents: 3,
    msSinceProgress: 600_001,
  });
  expect(rejected).not.toHaveProperty("timeoutClass");
  expect(rejected).not.toHaveProperty("transport");
  expect(rejected).not.toHaveProperty("lastStreamEventType");
});
