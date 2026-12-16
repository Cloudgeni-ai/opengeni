import { expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { SERVICE_MARKS } from "../src/service-marks";

const assets = new URL("../src/assets/", import.meta.url);

test("each bundled service mark is exactly its committed, reviewed file", async () => {
  const files = (await readdir(assets)).filter(
    // Chrome's mark belongs to the computer card, not to a connection.
    (file) => /\.(svg|png)$/u.test(file) && file !== "google-chrome.svg",
  );
  expect(files.map((file) => file.replace(/\.\w+$/u, "")).sort()).toEqual(
    Object.keys(SERVICE_MARKS).sort(),
  );
  for (const file of files) {
    const key = file.replace(/\.\w+$/u, "") as keyof typeof SERVICE_MARKS;
    const bytes = await readFile(new URL(file, assets));
    if (file.endsWith(".svg")) {
      const svg = bytes.toString("utf8");
      expect(svg).not.toMatch(/<script|<image|<foreignObject|\bon[a-z]+=/iu);
      expect(SERVICE_MARKS[key]).toBe(`data:image/svg+xml,${encodeURIComponent(svg)}`);
    } else {
      expect(SERVICE_MARKS[key]).toBe(`data:image/png;base64,${bytes.toString("base64")}`);
    }
  }
});
