import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// react-native-keyboard-controller before 1.22.8 could leave a focused
// UITextView with another input's delegate: it substitutes its own delegate a
// frame after focus, but on the next focus change restored whichever delegate
// it had stored last, even onto an input it never substituted. The composer
// then kept its keyboard and caret but dropped every keystroke until the chat
// screen was remounted (upstream issue #1588, fixed by #1684 in 1.22.8; #1808
// later also untracks a blurred input at once, so a field unmounted while
// focused gets its own delegate back before its native view is recycled).
const FIXED = [1, 22, 8];
const appRoot = join(import.meta.dir, "..");
const installed = join(
  appRoot,
  "node_modules/react-native-keyboard-controller/ios/observers/FocusedInputObserver.swift",
);

function lockedVersion(): string {
  const lock = readFileSync(join(appRoot, "bun.lock"), "utf8");
  const match =
    /"react-native-keyboard-controller": \["react-native-keyboard-controller@([\d.]+)"/.exec(lock);
  if (!match?.[1]) throw new Error("react-native-keyboard-controller is missing from bun.lock");
  return match[1];
}

function atLeast(version: string, minimum: number[]): boolean {
  const parts = version.split(".").map(Number);
  for (let index = 0; index < minimum.length; index += 1) {
    const part = parts[index] ?? 0;
    const floor = minimum[index] ?? 0;
    if (part !== floor) return part > floor;
  }
  return true;
}

test("the app ships a keyboard-controller that never hands the composer another input's delegate", () => {
  const manifest = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const version = lockedVersion();
  expect(manifest.dependencies["react-native-keyboard-controller"]).toBe(version);
  expect(atLeast(version, FIXED)).toBe(true);
});

test.skipIf(!existsSync(installed))(
  "the installed observer restores a delegate only onto the input it substituted",
  () => {
    const source = readFileSync(installed, "utf8");
    expect(source).toMatch(/textView\.delegate === delegate/);
    expect(source).toMatch(/textField\.delegate === delegate/);
    expect(source).toMatch(/func didReceiveBlur[\s\S]*?stopTrackingInput\(\)/);
  },
);
