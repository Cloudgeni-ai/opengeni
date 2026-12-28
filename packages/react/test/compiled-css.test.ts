import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, type AtRule, type Declaration, type Node } from "postcss";
import selectorParser, { type Selector } from "postcss-selector-parser";

import {
  assertScoped,
  buildCompiledCss,
  buildEffectiveTokensCss,
  flattenLayers,
} from "../scripts/build-compiled-css";

const packageRoot = join(import.meta.dir, "..");
const compiledPath = join(packageRoot, "styles/compiled.css");
const compiled = await readFile(compiledPath, "utf8");
const effectiveTokens = await readFile(join(packageRoot, "styles/effective-tokens.css"), "utf8");
const tokens = await readFile(join(packageRoot, "styles/tokens.css"), "utf8");
const sourceBridge = await readFile(join(packageRoot, "styles/index.css"), "utf8");
const sessionApp = await readFile(join(packageRoot, "styles/session-app.css"), "utf8");
const parsed = parse(compiled);

function classesIn(node: { walkClasses(callback: (className: { value: string }) => void): void }) {
  const classes = new Set<string>();
  node.walkClasses((className) => classes.add(className.value));
  return classes;
}

function selectorHasDirectRootUtility(selector: Selector, utility: string): boolean {
  const firstCombinator = selector.nodes.findIndex((node) => node.type === "combinator");
  const firstCompound = selectorParser.selector({
    value: "",
    nodes: selector.nodes
      .slice(0, firstCombinator === -1 ? selector.nodes.length : firstCombinator)
      .map((node) => node.clone()),
  });
  const classes = classesIn(firstCompound);
  return classes.has("og-root") && classes.has(utility);
}

function selectorHasDescendantUtility(selector: Selector, utility: string): boolean {
  const firstCombinator = selector.nodes.findIndex((node) => node.type === "combinator");
  if (firstCombinator === -1) return false;
  const rootCompound = selectorParser.selector({
    value: "",
    nodes: selector.nodes.slice(0, firstCombinator).map((node) => node.clone()),
  });
  const descendant = selectorParser.selector({
    value: "",
    nodes: selector.nodes.slice(firstCombinator + 1).map((node) => node.clone()),
  });
  return classesIn(rootCompound).has("og-root") && classesIn(descendant).has(utility);
}

function selectorsForUtility(utility: string): Selector[] {
  const matches: Selector[] = [];
  parsed.walkRules((rule) => {
    const selectors = selectorParser().astSync(rule.selector).nodes;
    for (const selector of selectors) {
      if (classesIn(selector).has(utility)) matches.push(selector);
    }
  });
  return matches;
}

function hasForcedColorsOutlineFallback(utility: string): boolean {
  let found = false;
  parsed.walkRules((rule) => {
    if (!classesIn(selectorParser().astSync(rule.selector)).has(utility)) return;
    rule.walkAtRules("media", (atRule) => {
      if (atRule.params !== "(forced-colors: active)") return;
      const declarations = new Map<string, string>();
      atRule.walkDecls((declaration) => {
        declarations.set(declaration.prop, declaration.value);
      });
      if (
        declarations.get("outline") === "2px solid transparent" &&
        declarations.get("outline-offset") === "2px"
      ) {
        found = true;
      }
    });
  });
  return found;
}

function hasTokenRule(property: string, context?: { attribute: string; value: string }): boolean {
  let found = false;
  parsed.walkRules((rule) => {
    if (!rule.nodes.some((node) => node.type === "decl" && node.prop === property)) return;
    const selectors = selectorParser().astSync(rule.selector).nodes;
    for (const selector of selectors) {
      // A theme or density context sets its tokens on the context element.
      if (!context && !classesIn(selector).has("og-root")) continue;
      if (!context) {
        found = true;
        return;
      }
      selector.walkAttributes((attribute) => {
        if (attribute.attribute === context.attribute && attribute.value === context.value) {
          found = true;
        }
      });
    }
  });
  return found;
}

function tokenRegistration(property: string) {
  const registrations: AtRule[] = [];
  parsed.walkAtRules("property", (atRule) => {
    registrations.push(atRule);
  });
  const registration = registrations.find((atRule) => atRule.params === property);
  const declarations = registration?.nodes?.filter(
    (node): node is Declaration => node.type === "decl",
  );
  if (!declarations) return null;
  return {
    inherits: declarations.find((declaration) => declaration.prop === "inherits")?.value,
    initialValue: declarations.find((declaration) => declaration.prop === "initial-value")?.value,
  };
}

describe("compiled CSS contract", () => {
  test("browser and computer surfaces only use shipped color utilities", async () => {
    const shipped = new Set<string>();
    parsed.walkRules((rule) => {
      selectorParser((selectors) => {
        selectors.walkClasses((node) => {
          shipped.add(node.value);
        });
      }).processSync(rule.selector);
    });
    for (const name of ["browser-viewer", "computer-viewer"]) {
      const source = await readFile(join(packageRoot, "src/components", name + ".tsx"), "utf8");
      const colors =
        source.match(
          /(?:bg-og-(?:surface|bg)[\w-]*|text-og-(?:fg|muted|subtle|danger|status)[\w-]*)/g,
        ) ?? [];
      for (const utility of new Set(colors)) expect(shipped.has(utility), utility).toBe(true);
    }
  });
  test("keeps hidden SDK controls hidden despite display utilities", () => {
    let hidden = false;
    parsed.walkRules((rule) => {
      if (!rule.selector.includes('[hidden]:not([hidden="until-found"])')) return;
      rule.walkDecls("display", (decl) => {
        hidden = decl.value === "none" && decl.important === true;
      });
    });
    expect(hidden).toBe(true);
  });
  test("clips the shimmer sweep without moving its inline label's baseline", () => {
    // WebKit puts an inline-block's baseline at its bottom edge whenever its
    // overflow is not visible, `clip` included, lifting a running label off
    // its line. Both the compiled stylesheet and the Tailwind bridge source
    // clip the sweep with clip-path instead.
    for (const sheet of [parsed, parse(sourceBridge)]) {
      const shimmer: Declaration[] = [];
      sheet.walkRules((rule) => {
        const targets = selectorParser().astSync(rule.selector).nodes;
        if (!targets.some((selector) => classesIn(selector).has("og-shimmer"))) return;
        rule.walkDecls((decl) => {
          shimmer.push(decl);
        });
      });
      expect(shimmer.map((decl) => `${decl.prop}:${decl.value}`)).toContain("clip-path:inset(0)");
      expect(shimmer.filter((decl) => decl.prop.startsWith("overflow"))).toEqual([]);
    }
  });
  test("dictation never hides its own controls while it takes the footer row", () => {
    // Dictation sits with the trailing actions beside Send. While it records
    // it takes the whole row, and while it needs attention on a phone it takes
    // the actions group; every rule that clears room for it must spare the
    // dictation control itself (or the actions group that holds it).
    const hidingRules: string[] = [];
    parsed.walkRules((rule) => {
      if (!/data-footer-transcription-(capturing|attention)/.test(rule.selector)) return;
      if (!rule.selector.includes(".og-composer-actions")) return;
      rule.walkDecls("display", (decl) => {
        if (decl.value === "none") hidingRules.push(rule.selector);
      });
    });
    expect(hidingRules.length).toBeGreaterThan(0);
    for (const selector of hidingRules) {
      for (const part of selector.split(/,(?![^(]*\))/)) {
        const capturing = part.includes("capturing]");
        const sparesControl = part.includes(
          capturing ? ":not([data-transcription-capturing])" : "[data-transcription-attention]",
        );
        const sparesActionsGroup = capturing && part.includes("> :not(.og-composer-actions)");
        expect(sparesControl || sparesActionsGroup, part).toBe(true);
      }
    }
  });
  test("resets embedded controls before utilities without resetting host controls", () => {
    const reset = compiled.indexOf(".og-root :where(button, input, textarea, select)");
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(compiled.indexOf(".bg-transparent"));
    expect(reset).toBeLessThan(compiled.indexOf(".rounded-og-lg"));
    let declarations: Record<string, string> = {};
    parsed.walkRules((rule) => {
      if (rule.selector !== ".og-root :where(button, input, textarea, select)") return;
      rule.walkDecls((decl) => {
        declarations[decl.prop] = decl.value;
      });
    });
    expect(declarations).toMatchObject({
      padding: "0",
      border: "0 solid",
      "background-color": "transparent",
      font: "inherit",
    });
  });
  test("lets unlayered component rules beat the layered base reset, as in the browser", () => {
    const reset = compiled.indexOf(".og-root :where(li, p, blockquote");
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(compiled.indexOf(".og-session-capability-copy"));

    const root = parse(
      "@layer theme, base, utilities;\n.card p { padding: 1px }\n@layer utilities { .u { color: red } }\n@layer base { p { padding: 0 } }\n.after { color: blue }",
    );
    flattenLayers(root);
    expect(root.nodes.map((node) => (node as { selector?: string }).selector)).toEqual([
      "p",
      ".u",
      ".card p",
      ".after",
    ]);
  });

  test("ships effective derived tokens through the Tailwind source bridge", () => {
    expect(sourceBridge).toContain('@import "./tokens.css";\n@import "./effective-tokens.css";');
    expect(effectiveTokens).toContain("--_og-color-accent-soft: var(--og-color-accent-soft);");
    expect(effectiveTokens).not.toContain("color-mix(");
    expect(tokens.match(/@supports \(color: color-mix\(in lab, red, red\)\)/gu)).toHaveLength(2);
    expect(tokens).toContain("--og-color-accent-soft: var(--og-color-accent);");
    expect(tokens).toContain(
      "--og-color-accent-soft: color-mix(in oklch, var(--og-color-accent) 16%, transparent);",
    );
  });

  test("is deterministic, directive-free, scoped, and bounded", async () => {
    expect(await buildCompiledCss()).toBe(compiled);
    expect(await buildEffectiveTokensCss()).toBe(effectiveTokens);
    expect(() => assertScoped(compiled)).not.toThrow();

    const forbiddenDirectives = new Set([
      "config",
      "custom-variant",
      "import",
      "layer",
      "plugin",
      "source",
      "tailwind",
      "theme",
      "utility",
      "variant",
    ]);
    const foundDirectives = new Set<string>();
    parsed.walkAtRules((atRule) => {
      // The one allowed layer holds the Tailwind initializers (below).
      if (atRule.name === "layer" && atRule.params === "properties" && atRule.parent === parsed) {
        return;
      }
      if (forbiddenDirectives.has(atRule.name)) foundDirectives.add(atRule.name);
      if (atRule.name === "property" && atRule.params.startsWith("--tw-")) {
        foundDirectives.add(`property ${atRule.params}`);
      }
      if (atRule.name === "keyframes" && !atRule.params.startsWith("og-")) {
        foundDirectives.add(`keyframes ${atRule.params}`);
      }
    });
    expect([...foundDirectives]).toEqual([]);
    expect(Buffer.byteLength(compiled)).toBeGreaterThan(120_000);
    // A tripwire for accidental bloat (unscoped sources, whole palettes, prose
    // words turned into utilities), not a feature budget. The builder already
    // excludes non-class sources; real UI growth raises this deliberately (the
    // web app's UI primitives moved into src/ui: ~404 KB; the session app in
    // src/app with its token bridge: ~475 KB; the plain connect, This computer
    // and capability-card stylesheets its components import: ~573 KB; ordinary
    // feature growth since then, with main within a few hundred bytes of the
    // old limit so any styled fix tripped it: ~600 KB; the shared Inbox count
    // pill for app sidebar badges, with main ~100 bytes under 680 KB: ~680 KB;
    // calm management pages' list header, borderless lists and status lines,
    // with a batch 10 bytes over 690 KB: ~690 KB; the header's subscription
    // account pill moving inside a 44px touch box, its hover, open and focus
    // states as group variants, with main ~1.9 KB under 700 KB: ~700 KB; the
    // This computer panel's narrow layout, with main ~400 bytes under 710 KB:
    // ~710 KB).
    expect(Buffer.byteLength(compiled)).toBeLessThan(720_000);
  });

  test("never treats a root named inside :not() as scoping a host-page rule", () => {
    expect(() => assertScoped("button:not(.og-root textarea) { outline: 0 }")).toThrow();
    expect(() =>
      assertScoped(":where(.og-root) button:not(.og-root textarea) { outline: 0 }"),
    ).not.toThrow();
    // The shipped focus ring names a root only inside :not(), so it is scoped
    // like any host-page selector (root ancestor or root itself).
    expect(compiled).toContain(":where(.og-root) :where(");
    expect(() => assertScoped(compiled)).not.toThrow();
  });

  test("theme and density contexts never wait for a root inside them", () => {
    // `:where([data-og-theme="light"]):has(.og-root)` restyled the context's
    // whole subtree, often the entire host page, whenever the first root
    // mounted or the last one unmounted. A context sets its inherited tokens
    // on itself instead, and everything else stays inside roots.
    for (const css of [compiled, sessionApp]) {
      const rootConditions: string[] = [];
      const contextsOutsideRoots: string[] = [];
      parse(css).walkRules((rule) => {
        // Nested rules (`&`) inherit their parent's scope; keyframes have none.
        let nested = false;
        for (let node: Node | undefined = rule.parent; node; node = node.parent) {
          if (node.type === "rule") nested = true;
          if (node.type === "atrule" && (node as AtRule).name.endsWith("keyframes")) nested = true;
        }
        for (const selector of selectorParser().astSync(rule.selector).nodes) {
          selector.walkPseudos((pseudo) => {
            if (pseudo.value === ":has" && classesIn(pseudo).has("og-root")) {
              rootConditions.push(selector.toString().trim());
            }
          });
          if (nested || classesIn(selector).has("og-root")) continue;
          for (const node of rule.nodes) {
            if (node.type === "decl" && !/^--_?og-/u.test(node.prop)) {
              contextsOutsideRoots.push(`${selector.toString().trim()} { ${node.prop} }`);
            }
          }
        }
      });
      expect(rootConditions).toEqual([]);
      expect(contextsOutsideRoots).toEqual([]);
      expect(() => assertScoped(css)).not.toThrow();
    }
    expect(compiled).toContain(':where([data-og-theme="light"]),:where( .og-light) {');
    expect(sessionApp).toMatch(/:where\(\[data-og-theme="light"\]\),:where\(\s*\.og-light\) \{/u);

    expect(() =>
      assertScoped(
        ':where([data-og-theme="light"]) { --og-color-bg: #fff; --_og-color-scheme: light }',
      ),
    ).not.toThrow();
    // Only tokens may sit on a context outside a root, and only on the context itself.
    expect(() => assertScoped(':where([data-og-theme="light"]) { color-scheme: light }')).toThrow();
    expect(() => assertScoped(":where(.og-light) p { --og-color-bg: #fff }")).toThrow();
    expect(() => assertScoped(":where(.host-panel) { --og-color-bg: #fff }")).toThrow();
  });

  test("nests only leading-& selectors so host bundlers lower them without :is()", () => {
    // Every utility sits under the scoped list `:where(.og-root).x, :where(.og-root) .x`.
    // A nested selector that puts `&` after other parts (`tr:last-child>&`) can only
    // be flattened with `:is()`, which Vite/esbuild warn about for default targets.
    const trailing: string[] = [];
    parsed.walkRules((rule) => {
      if (rule.parent?.type !== "rule") return;
      for (const selector of rule.selectors) {
        // Tailwind's own `:where(& > …)` / `:is(& > …)` already carry the pseudo-class.
        const trimmed = selector.trim().replace(/^:(?:where|is)\(/u, "");
        if (trimmed.includes("&") && !trimmed.startsWith("&")) trailing.push(selector.trim());
      }
    });
    expect(trailing).toEqual([]);
  });

  test("contains representative utilities for roots and descendants", () => {
    for (const utility of ["fixed", "flex", "bg-og-surface-1", "rounded-og-lg", "py-8"]) {
      const selectors = selectorsForUtility(utility);
      expect(selectors.some((selector) => selectorHasDirectRootUtility(selector, utility))).toBe(
        true,
      );
      expect(selectors.some((selector) => selectorHasDescendantUtility(selector, utility))).toBe(
        true,
      );
    }
  });

  test("keeps outline-hidden focus utilities safe in forced-colors mode", () => {
    expect(selectorsForUtility("outline-none")).toEqual([]);
    expect(selectorsForUtility("focus-visible:outline-none")).toEqual([]);
    expect(hasForcedColorsOutlineFallback("outline-hidden")).toBe(true);
    expect(hasForcedColorsOutlineFallback("focus:outline-hidden")).toBe(true);
    expect(hasForcedColorsOutlineFallback("focus-visible:outline-hidden")).toBe(true);
  });

  test("registers independent defaults and keeps derived defaults live", () => {
    expect(tokenRegistration("--og-color-bg")).toEqual({
      inherits: "true",
      initialValue: "#141414",
    });
    expect(tokenRegistration("--og-color-accent-soft")).toBeNull();
    expect(effectiveTokens).toContain("--_og-color-accent-soft: var(--og-color-accent-soft);");
    expect(compiled).toContain(
      "--_og-color-accent-soft: var(--og-color-accent-soft, var(--og-color-accent));",
    );
    expect(compiled).toContain(
      "--_og-color-accent-soft: var(--og-color-accent-soft, color-mix(in oklch, var(--og-color-accent) 16%, transparent));",
    );
    expect(compiled.match(/--og-color-accent-soft: color-mix/gu)).toHaveLength(1);
    expect(compiled).toContain("background-color: var(--_og-color-accent-soft)");
    const effective = parse(effectiveTokens);
    const derivedTokens = new Set<string>();
    effective.walkDecls(/^--_og-/u, (declaration) => {
      derivedTokens.add(declaration.prop.replace(/^--_og-/u, "--og-"));
    });
    expect(derivedTokens.size).toBeGreaterThan(15);
    for (const token of derivedTokens) expect(tokenRegistration(token)).toBeNull();
    expect(hasTokenRule("--og-color-bg", { attribute: "data-og-theme", value: "light" })).toBe(
      true,
    );
    expect(
      hasTokenRule("--og-font-size-menu", {
        attribute: "data-og-density",
        value: "compact",
      }),
    ).toBe(true);
  });

  test("initializes Tailwind runtime variables only inside component roots, in the lowest layer", () => {
    const layers: AtRule[] = [];
    parsed.walkAtRules("layer", (atRule) => {
      layers.push(atRule);
    });
    expect(layers.map((layer) => layer.params)).toEqual(["properties"]);
    const [initializers] = layers;
    expect(initializers!.nodes?.length).toBe(1);
    for (const property of [
      "--tw-content",
      "--tw-translate-x",
      "--tw-border-style",
      "--tw-shadow",
      "--tw-ring-shadow",
      "--tw-blur",
    ]) {
      let found = false;
      parsed.walkRules((rule) => {
        if (!rule.selector.includes(":where(.og-root) *")) return;
        if (!rule.nodes.some((node) => node.type === "decl" && node.prop === property)) return;
        // Unlayered, it would beat a host's layered utilities on host content.
        expect(rule.parent === initializers).toBe(true);
        found = true;
      });
      expect(found).toBe(true);
    }
  });

  test("keeps portal surfaces independently rooted and token-propagated", async () => {
    for (const relativePath of [
      "src/components/file-browser.tsx",
      "src/components/model-policy-picker.tsx",
      "src/components/tooltip.tsx",
      "src/realtime/dropdown-menu.tsx",
      "src/timeline/screenshot-lightbox.tsx",
    ]) {
      const source = await readFile(join(packageRoot, relativePath), "utf8");
      expect(source).toContain("usePortalTokenStyle");
      expect(source).toContain('"og-root');
    }
    const fileBrowser = await readFile(
      join(packageRoot, "src/components/file-browser.tsx"),
      "utf8",
    );
    const lightbox = await readFile(
      join(packageRoot, "src/timeline/screenshot-lightbox.tsx"),
      "utf8",
    );
    const timelineShared = await readFile(join(packageRoot, "src/timeline/shared.tsx"), "utf8");
    expect(fileBrowser).toContain("overlay={AlertDialog.Overlay}");
    expect(fileBrowser).toContain('className="og-root fixed inset-0');
    expect(lightbox.match(/style=\{portalStyle\}/gu)?.length).toBe(2);
    expect(
      timelineShared.match(/lightbox\.open\(src, caption, event\.currentTarget/gu)?.length,
    ).toBe(2);
    expect(
      selectorsForUtility("fixed").some((selector) =>
        selectorHasDirectRootUtility(selector, "fixed"),
      ),
    ).toBe(true);
  });
});

test("every setup-card class the capability components render has a compiled rule", async () => {
  const directory = join(packageRoot, "src/app/components/capabilities");
  const used = new Set<string>();
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".tsx")) continue;
    const source = await readFile(join(directory, file), "utf8");
    for (const [name] of source.matchAll(/session-capability-card__[a-z-]+/g)) used.add(name);
  }
  expect(used.size).toBeGreaterThan(0);
  expect([...used].filter((name) => selectorsForUtility(name).length === 0)).toEqual([]);
});
