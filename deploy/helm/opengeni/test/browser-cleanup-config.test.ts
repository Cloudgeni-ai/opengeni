import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const helm = Bun.which("helm");
const chart = resolve(import.meta.dir, "..");

async function browserCleanup(values: Record<string, unknown>) {
  if (!helm) throw Error("helm required for browser cleanup config tests");
  const child = Bun.spawn([helm, "template", "cleanup-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const data = parseAllDocuments(stdout)
    .map(
      (document) =>
        document.toJS() as {
          kind?: string;
          metadata?: { name?: string };
          data?: Record<string, string>;
        } | null,
    )
    .find((item) => item?.kind === "ConfigMap" && item.metadata?.name?.endsWith("-config"))!.data!;
  return [data["OPENGENI_BROWSER_CLEANUP_ENABLED"], data["OPENGENI_BROWSER_CLEANUP_IDLE_DAYS"]];
}

describe("unused browser cleanup configuration", () => {
  test("is off by default and follows its values", async () => {
    expect(await browserCleanup({})).toEqual(["false", "30"]);
    expect(await browserCleanup({ browserCleanup: { enabled: true, idleDays: 45 } })).toEqual([
      "true",
      "45",
    ]);
    expect(await browserCleanup({ config: { OPENGENI_BROWSER_CLEANUP_ENABLED: "true" } })).toEqual([
      "true",
      "30",
    ]);
  });
});
