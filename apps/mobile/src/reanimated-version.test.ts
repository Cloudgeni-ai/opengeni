import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Reanimated before 4.5.3 can put back an old animated value. It copies a value
// that has been still for a second into React and drops its own after two,
// whether or not React got it. If JavaScript didn't run in between (the app was
// paused, or busy), React keeps the value from before the last animation and
// shows it again on the next redraw. Home then stood lifted, without its bottom
// bar, above a keyboard that was gone. Expo SDK 57 suggests 4.5.1, so the app is
// ahead of it on purpose.
const FIXED = ">=4.5.3";
const appRoot = join(import.meta.dir, "..");

test("the app ships a Reanimated that never puts back an old animated value", () => {
  const manifest = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const lock = readFileSync(join(appRoot, "bun.lock"), "utf8");
  const locked = /"react-native-reanimated": \["react-native-reanimated@([^"]+)"/.exec(lock)?.[1];
  expect(locked).toBe(manifest.dependencies["react-native-reanimated"]!);
  expect(Bun.semver.satisfies(locked!, FIXED)).toBe(true);
});
