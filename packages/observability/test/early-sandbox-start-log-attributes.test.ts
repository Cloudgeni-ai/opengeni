import { expect, spyOn, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep a closed sandbox start stage and drop any other text", () => {
  const lines: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line?: unknown) => {
    lines.push(String(line));
  });
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker" },
    );
    observability.warn("early sandbox start did not complete", { sandboxStartStage: "create" });
    observability.warn("early sandbox start did not complete", {
      sandboxStartStage: "create: provider said customer-file.txt",
    });
  } finally {
    warn.mockRestore();
  }
  const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({ sandboxStartStage: "create" });
  expect(rejected).not.toHaveProperty("sandboxStartStage");
  expect(lines[1]).not.toContain("customer-file");
});
