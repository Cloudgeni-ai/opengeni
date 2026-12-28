import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Reanimated before 4.7.2 can put back an old animated value. It copies a value
// that has been still for a second into React and drops its own after two,
// whether or not React got it. If JavaScript didn't run in between (the app was
// paused, or busy), React keeps the value from before the last animation and
// shows it again on the next redraw. Home then stood lifted, without its bottom
// bar, above a keyboard that was gone. With the flag off Reanimated keeps the
// value itself for as long as the view exists. Upstream #10874, in 4.7.2.
const FLAG = "FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS";
const appRoot = join(import.meta.dir, "..");
const installedFlags = join(
  appRoot,
  "node_modules/react-native-reanimated/src/featureFlags/staticFlags.json",
);

function lockedVersion(): string {
  const lock = readFileSync(join(appRoot, "bun.lock"), "utf8");
  const match = /"react-native-reanimated": \["react-native-reanimated@([^"]+)"/.exec(lock);
  if (!match?.[1]) throw new Error("react-native-reanimated is missing from bun.lock");
  return match[1];
}

test("a finished animation can't be undone by a later redraw", () => {
  const manifest = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as {
    reanimated?: { staticFeatureFlags?: Record<string, boolean> };
  };
  const fixedUpstream = Bun.semver.satisfies(lockedVersion(), ">=4.7.2");
  expect(fixedUpstream || manifest.reanimated?.staticFeatureFlags?.[FLAG] === false).toBe(true);
});

test.skipIf(!existsSync(installedFlags))("the installed Reanimated still knows the flag", () => {
  expect(JSON.parse(readFileSync(installedFlags, "utf8"))).toHaveProperty(FLAG);
});
