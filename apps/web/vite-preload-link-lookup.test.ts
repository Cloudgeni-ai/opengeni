import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { build, type Plugin } from "vite";

import { preloadLinkLookupPlugin, withPreloadLinkLookup } from "./vite-preload-link-lookup";

const ORIGIN = "https://app.example.test";

/** Builds one lazy import with the installed Vite, returning its own helper and the output. */
async function buildLazyImport(): Promise<{ helper: string; output: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opengeni-preload-"));
  let helper = "";
  const capture: Plugin = {
    name: "capture-preload-helper",
    transform(code, id) {
      if (id === "\0vite/preload-helper.js") helper = code;
      return null;
    },
  };
  try {
    await writeFile(path.join(root, "entry.js"), `import("./lazy.js").then(console.log);`);
    await writeFile(path.join(root, "lazy.js"), `import "./lazy.css"; export const lazy = 1;`);
    await writeFile(path.join(root, "lazy.css"), `.lazy { color: red }`);
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [capture, preloadLinkLookupPlugin()],
      build: {
        write: false,
        minify: false,
        rollupOptions: { input: path.join(root, "entry.js") },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) =>
      "output" in item ? item.output : [],
    );
    return {
      helper,
      output: outputs.map((item) => (item.type === "chunk" ? item.code : "")).join("\n"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const built = buildLazyImport();

type FakeLink = { rel: string; href: string; as?: string; crossOrigin?: string };

/** Runs a preload helper against a page that already holds `present`. */
function page(helper: string, present: readonly FakeLink[]) {
  let hrefReads = 0;
  const links: FakeLink[] = present.map(({ rel, href }) => ({
    rel,
    get href() {
      hrefReads++;
      return href;
    },
  }));
  const added: FakeLink[] = [];
  const document = {
    getElementsByTagName: () => links,
    querySelector: () => null,
    createElement: () => ({
      rel: "",
      href: "",
      relList: { supports: () => true },
      setAttribute() {},
      addEventListener(type: string, done: () => void) {
        if (type === "load") done();
      },
    }),
    head: {
      appendChild(link: FakeLink) {
        added.push(link);
        links.push(link);
      },
    },
  };
  const source = helper
    .replaceAll("__VITE_IS_MODERN__", "true")
    .replaceAll("import.meta.resolve", "undefined")
    .replaceAll("import.meta.url", JSON.stringify(`${ORIGIN}/assets/index.js`))
    .replace(/export const (\w+) =/, "return");
  const preload = new Function("document", "window", source)(document, {
    dispatchEvent: () => true,
  }) as (load: () => Promise<unknown>, deps: string[]) => Promise<unknown>;
  return {
    load: (deps: string[]) => preload(async () => "loaded", deps),
    added: () => added.map(({ rel, href }) => ({ rel, href })),
    hrefReads: () => hrefReads,
  };
}

describe("the page's links in Vite's preload helper", () => {
  test("the installed Vite's helper is rewritten in a real build", async () => {
    const { helper, output } = await built;
    expect(helper).toContain("links.length - 1");
    expect(output).toContain("links()");
    expect(output).not.toContain("links.length - 1");
  });

  test("adds and skips the same links as Vite's own helper", async () => {
    const { helper } = await built;
    const present = [
      { rel: "modulepreload", href: `${ORIGIN}/assets/shell.js` },
      { rel: "stylesheet", href: `${ORIGIN}/assets/shell.css` },
      // A stylesheet that is only preloaded is not applied yet.
      { rel: "preload", href: `${ORIGIN}/assets/later.css` },
    ];
    const deps = ["shell.js", "shell.css", "later.css", "chat.js", "chat.js", "chat.css"].map(
      (name) => `assets/${name}`,
    );
    const original = page(helper, present);
    const changed = page(withPreloadLinkLookup(helper), present);
    for (const target of [original, changed]) {
      expect(await target.load(deps)).toBe("loaded");
      expect(await target.load([...deps, "assets/usage.js"])).toBe("loaded");
    }
    expect(changed.added()).toEqual(original.added());
    expect(changed.added().map(({ href }) => href.replace(`${ORIGIN}/assets/`, ""))).toEqual([
      "later.css",
      "chat.js",
      "chat.css",
      "usage.js",
    ]);
  });

  test("reads the page's links once per lazy import, however many files it needs", async () => {
    const { helper } = await built;
    const present = Array.from({ length: 100 }, (_, index) => ({
      rel: "modulepreload",
      href: `${ORIGIN}/assets/present-${index}.js`,
    }));
    const deps = Array.from({ length: 50 }, (_, index) => `assets/new-${index}.js`);
    const original = page(helper, present);
    await original.load(deps);
    expect(original.hrefReads()).toBe(100 * 50);

    const changed = page(withPreloadLinkLookup(helper), present);
    await changed.load(deps);
    expect(changed.hrefReads()).toBe(100);
    // Everything is already loaded: the page isn't read at all.
    await changed.load(deps);
    expect(changed.hrefReads()).toBe(100);
  });

  test("refuses a helper it does not know", () => {
    expect(() => withPreloadLinkLookup("export const __vitePreload = () => {};")).toThrow(
      "Vite's preload helper changed",
    );
  });
});
