import type { Plugin } from "vite";

import { nativeMessages } from "../../packages/react/src/messages/en/native";

const CATALOG = /[\\/]packages[\\/]react[\\/]src[\\/]messages[\\/]/;
const NATIVE_TEXT = /[\\/]packages[\\/]react[\\/]src[\\/]messages[\\/]en[\\/]native\.ts$/;

const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/;
const nativeKeys = Object.keys(nativeMessages);
const requestedKeys = new Set(nativeKeys.flatMap((key) => [key, key.replace(PLURAL_SUFFIX, "")]));

/**
 * The React Native-only keys this source names, whole or as the start of a
 * template. It reads text, not types: a key joined with `+` or kept in parts is
 * missed, and a key in a comment or a type counts as named.
 */
export function reactNativeTextIn(code: string): string[] {
  const found = new Set<string>();
  for (const [, key] of code.matchAll(/["'`](native\.[\w.]+)["'`]/g)) {
    if (requestedKeys.has(key!)) found.add(key!);
  }
  for (const [, start] of code.matchAll(/`(native\.[\w.]*)\$\{/g)) {
    if (nativeKeys.some((key) => key.startsWith(start!))) found.add(`${start}…`);
  }
  return [...found];
}

/**
 * Leaves the React Native components' text out of the web app, which loads the
 * message catalog on every page and never shows it. The published packages keep
 * the complete catalog. The build fails when a module of the web app names a key
 * that is left out, because people would see the key instead of its text.
 */
export function reactNativeTextPlugin(): Plugin {
  let leftOut = false;
  return {
    name: "opengeni-react-native-text",
    apply: "build",
    enforce: "pre",
    buildStart() {
      leftOut = false;
    },
    transform: {
      filter: { id: { exclude: /[\\/]node_modules[\\/]/ }, code: /native/ },
      handler(code, id) {
        const file = id.split("?")[0]!;
        if (NATIVE_TEXT.test(file)) {
          leftOut = true;
          return { code: "export const nativeMessages = {};", map: null };
        }
        // The rest of the catalog only maps these keys to other words; the test
        // checks that it never maps a web key to one that is left out.
        if (CATALOG.test(file)) return null;
        const used = reactNativeTextIn(code);
        if (used.length > 0) {
          this.error(
            `${file} names text the web app leaves out: ${used.join(", ")}. If the web app shows it, move it from packages/react/src/messages/en/native.ts to the file of its area. If it is only in a comment, a type or React Native code, reword it or move it to a module the web app does not load.`,
          );
        }
        return null;
      },
    },
    generateBundle() {
      if (!leftOut) {
        this.error(
          "packages/react/src/messages/en/native.ts was not part of the build; update vite-react-native-text.ts.",
        );
      }
    },
  };
}
