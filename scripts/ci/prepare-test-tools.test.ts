import { describe, expect, test } from "bun:test";
import { prepareTestTools } from "./prepare-test-tools";

describe("prepareTestTools", () => {
  test("installs each tool and names it for the tests", async () => {
    const installed: string[] = [];
    const lines = await prepareTestTools(
      ["promtool-3.5.0", "promtool-2.55.1"],
      "/cache",
      async (id, root) => {
        installed.push(`${root}:${id}`);
        return `${root}/${id}/promtool`;
      },
    );
    expect(installed).toEqual(["/cache:promtool-3.5.0", "/cache:promtool-2.55.1"]);
    expect(lines).toEqual([
      "OPENGENI_PROMTOOL_3_5_0=/cache/promtool-3.5.0/promtool",
      "OPENGENI_PROMTOOL=/cache/promtool-3.5.0/promtool",
      "OPENGENI_PROMTOOL_2_55_1=/cache/promtool-2.55.1/promtool",
    ]);
  });

  test("refuses a tool test-tools.json does not pin, before installing anything", async () => {
    let installs = 0;
    const install = async () => {
      installs++;
      return "/x";
    };
    await expect(prepareTestTools(["promtool-3.5.0", "promtool-9"], "/c", install)).rejects.toThrow(
      "unknown test tool promtool-9; test-tools.json pins helm-3.19.0, promtool-3.5.0, promtool-2.55.1",
    );
    await expect(prepareTestTools([], "/c", install)).rejects.toThrow("name at least one");
    expect(installs).toBe(0);
  });
});
