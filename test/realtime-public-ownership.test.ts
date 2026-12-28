import { describe, expect, test } from "bun:test";
import { moduleSource } from "../packages/testing/src/module-source";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";

const repositoryRoot = join(import.meta.dir, "..");
const webSourceRoot = join(repositoryRoot, "apps/web/src");
// The session app layer the web console and embeds share; it ships inside
// @opengeni/react and imports the public entry modules by relative path.
const appSourceRoot = join(repositoryRoot, "packages/react/src/app");
const reactDemoRoot = join(repositoryRoot, "packages/react/demo");

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return await sourceFiles(path);
      return [".ts", ".tsx"].includes(extname(entry.name)) ? [path] : [];
    }),
  );
  return nested.flat();
}

describe("public realtime ownership", () => {
  test("keeps realtime UI and controller orchestration out of the app layers", async () => {
    const violations: string[] = [];
    const files = [...(await sourceFiles(webSourceRoot)), ...(await sourceFiles(appSourceRoot))];
    for (const file of files) {
      const source = await readFile(file, "utf8");
      const path = relative(repositoryRoot, file);
      for (const [label, pattern] of [
        [
          "app-owned realtime control",
          /(?:function|const)\s+(?:RealtimeVoiceControl|SessionRealtimeControl|NewSessionRealtimeControl|RealtimeModelPickerMenu)\b/,
        ],
        [
          "app-owned realtime hook",
          /(?:function|const)\s+(?:useSessionRealtime|useRealtimeModelSelection)\b/,
        ],
        [
          "direct realtime controller import",
          /@opengeni\/sdk\/(?:realtime|codex-realtime-controller|gateway-realtime-transport|realtime-websocket-transport)/,
        ],
        [
          "direct realtime controller construction",
          /create(?:Codex|Session)RealtimeController\s*\(/,
        ],
        [
          "app-owned realtime transport selection",
          /(?:gateway|codex)-realtime-owner|create(?:Gateway|RealtimeWebsocket)(?:Realtime)?TransportStarter/,
        ],
      ] as const) {
        if (pattern.test(source)) violations.push(`${path}: ${label}`);
      }
    }

    expect(violations).toEqual([]);
  });

  test("dogfoods the public React realtime subpath in both composer routes", async () => {
    const sessionRoute = moduleSource("packages/react/src/app/routes/session");
    const newSessionRoute = moduleSource("packages/react/src/app/routes/sessions-index");
    // `../../../realtime` is the module behind the public `@opengeni/react/realtime` subpath.
    expect(sessionRoute).toContain('import("../../../realtime")');
    expect(newSessionRoute).toContain('from "../../../realtime"');
  });

  test("keeps the public React demo on published package imports", async () => {
    const violations: string[] = [];
    for (const file of await sourceFiles(reactDemoRoot)) {
      // `*-test.tsx` pages are browser-test fixtures, not public demos.
      if (file.endsWith("-test.tsx")) continue;
      const source = await readFile(file, "utf8");
      const path = relative(repositoryRoot, file);
      for (const [label, pattern] of [
        ["private package source import", /(?:from\s+|import\s*)["'][^"']*\.\.\/src(?:\/|["'])/],
        ["web application import", /(?:from\s+|import\s*)["'][^"']*apps\/web(?:\/|["'])/],
      ] as const) {
        if (pattern.test(source)) violations.push(`${path}: ${label}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
