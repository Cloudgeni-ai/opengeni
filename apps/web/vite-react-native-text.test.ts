import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createOpenGeniText, englishMessages } from "@opengeni/react/messages";
import { build } from "vite";

import { nativeMessages } from "../../packages/react/src/messages/en/native";
import { SINGLE_SEND_WORDING } from "../../packages/react/src/messages/single-send";
import { reactNativeTextIn, reactNativeTextPlugin } from "./vite-react-native-text";

const CATALOG = "packages/react/src/messages/en";

/** Builds a page that shows `entry` beside a catalog of one web and one React Native text. */
async function buildPage(entry: string, nativeFile = "native.ts"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opengeni-native-text-"));
  try {
    await mkdir(path.join(root, CATALOG), { recursive: true });
    await writeFile(
      path.join(root, CATALOG, nativeFile),
      `export const nativeMessages = { "native.presentation.activity": "Native activity" };`,
    );
    await writeFile(
      path.join(root, "packages/react/src/messages/en.ts"),
      `import { nativeMessages } from "./en/${nativeFile}";
       export const englishMessages = { "composer.send": "Send it", ...nativeMessages };`,
    );
    await writeFile(
      path.join(root, "entry.ts"),
      `import { englishMessages } from "./packages/react/src/messages/en"; ${entry}`,
    );
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [reactNativeTextPlugin()],
      build: { write: false, rolldownOptions: { input: path.join(root, "entry.ts") } },
    });
    if (Array.isArray(result) || !("output" in result)) throw new Error("expected one output");
    return result.output.map((item) => (item.type === "chunk" ? item.code : "")).join("\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("React Native text in the web build", () => {
  test("is left out, and the web's own text stays", async () => {
    const output = await buildPage("console.log(englishMessages);");
    expect(output).toContain("Send it");
    expect(output).not.toContain("Native activity");
  });

  test("fails the build when a web module names a key that is left out", async () => {
    await expect(
      buildPage(`console.log(englishMessages["native.presentation.activity"]);`),
    ).rejects.toThrow("native.presentation.activity");
  });

  test("fails the build when the file it leaves out has moved", async () => {
    await expect(buildPage("console.log(englishMessages);", "mobile.ts")).rejects.toThrow(
      "was not part of the build",
    );
  });

  test("finds whole, counted and composed keys, and ignores other text", () => {
    const counted = Object.keys(nativeMessages).find((key) => key.endsWith("_other"))!;
    const base = counted.replace(/_other$/, "");
    expect(reactNativeTextIn(`t("native.presentation.activity")`)).toEqual([
      "native.presentation.activity",
    ]);
    expect(reactNativeTextIn(`t("${base}", { count })`)).toEqual([base]);
    expect(reactNativeTextIn("t(`native.presentation.${name}`)")).toEqual([
      "native.presentation.…",
    ]);
    expect(
      reactNativeTextIn(`t("native.timeline.inChatConnect.askedAgain"); open("native.txt");`),
    ).toEqual([]);
  });

  test("keeps the published catalog complete", () => {
    expect(englishMessages).toMatchObject(nativeMessages);
    const text = createOpenGeniText();
    expect(text("native.presentation.activity")).toBe("Activity");
    expect(text("native.timeline.inChatConnect.askedAgain", { name: "Slack" })).toBe(
      "The agent asked to connect Slack. It asked again below.",
    );
  });

  test("no web text is reworded to one that is left out", () => {
    const isLeftOut = (key: string) => reactNativeTextIn(`"${key}"`).length > 0;
    const leftOut = Object.entries(SINGLE_SEND_WORDING).filter(
      ([from, to]) => isLeftOut(to) && !isLeftOut(from),
    );
    expect(leftOut).toEqual([]);
  });
});
