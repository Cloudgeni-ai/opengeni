import { beforeAll, describe, expect, test } from "bun:test";
import tailwindcss from "@tailwindcss/postcss";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import postcss, {
  parse,
  type AtRule,
  type Container,
  type Document,
  type Root,
  type Rule,
} from "postcss";
import selectorParser, { type Selector } from "postcss-selector-parser";
import { ogAnimations, ogFontSizes, ogFonts, ogRadii, ogShadows } from "../src/lib/cn";

/*
 * A Tailwind v4 host compiles Opengeni into its own build through the bridge
 * (`styles.css` + `responsive.css`), next to its own theme. Hosts commonly
 * define the same generic theme names a design system does (`--radius-md`,
 * `--color-border`, `--color-chart-1`, `--shadow-sm`, `--font-sans`, a `dark`
 * variant), and in one build the host's values would restyle the components.
 * So the components read only og-prefixed theme names, the bridge ships the
 * session app's own tokens and rules scoped to `.og-root`, and nothing in it
 * reaches the host's page.
 */

const packageRoot = join(import.meta.dir, "..");
const styles = join(packageRoot, "styles");

/** The bridge's own stylesheets, as a host's Tailwind build reads them. */
const bridgeFiles = [
  "index.css",
  "tokens.css",
  "effective-tokens.css",
  "session-capability.css",
  "session-app.css",
  "responsive.css",
];

const sources = `@source "../src";
@source not "../src/**/*.test.ts";
@source not "../src/**/*.test.tsx";
@source not "../src/components/artifacts/visualization-assets";
@source not "../src/components/artifacts/visualization-assets.gen.ts";
@source not "../src/components/artifacts/visualization-icons.gen.ts";
@source not "../src/decision-card-html.ts";
@source not "../src/testing/decision-cards-html-fixture.ts";`;

/**
 * Tailwind's measurement scale, shared with the host on purpose: a host that
 * changes its spacing, breakpoints or type ramp changes them everywhere. The
 * design tokens (colours, radii, shadows, fonts, motion) are never shared.
 */
const sharedScale = [
  /^--spacing$/u,
  /^--breakpoint-/u,
  /^--container-/u,
  /^--text-(xs|sm|base|lg|xl|[2-9]xl)(--line-height)?$/u,
  /^--font-weight-/u,
  /^--tracking-/u,
  /^--leading-/u,
  /^--blur(-|$)/u,
  /^--ease-/u,
  /^--default-transition-/u,
  /^--aspect-/u,
  /^--perspective-/u,
  /^--max-width-prose$/u,
  /^--color-(black|white)$/u,
  /^--color-[a-z]+-\d+$/u,
];

/**
 * Utilities Tailwind generates from words in the sources that are not class
 * names: the appearance theme's `accent-fg` token key, and prose such as
 * "rounded up" or "a shadow root". No component renders them as a class.
 */
const proseCandidates = new Set([".accent-fg", ".rounded", ".shadow"]);

function isOgName(name: string): boolean {
  return name.startsWith("og-") || name.includes("-og-");
}

/** Theme keys a host could define: Tailwind's own, plus common design-system names. */
async function hostThemeKeys(): Promise<string[]> {
  const keys = new Set<string>();
  const stock = parse(
    await readFile(join(packageRoot, "node_modules/tailwindcss/theme.css"), "utf8"),
  );
  stock.walkDecls(/^--/u, (declaration) => {
    if (!declaration.prop.includes("*")) keys.add(declaration.prop);
  });
  for (const name of [
    "background",
    "foreground",
    "card",
    "card-foreground",
    "popover",
    "popover-foreground",
    "primary",
    "primary-foreground",
    "secondary",
    "secondary-foreground",
    "muted",
    "muted-foreground",
    "accent",
    "accent-foreground",
    "destructive",
    "border",
    "input",
    "ring",
    "bg",
    "fg",
    "fg-muted",
    "fg-subtle",
    "surface",
    "surface-2",
    "brand",
    "danger",
    ...[1, 2, 3, 4, 5, 6].map((index) => `chart-${index}`),
  ]) {
    keys.add(`--color-${name}`);
  }
  for (const name of ["--radius", "--shadow", "--text-2xs", "--font-display"]) keys.add(name);
  return [...keys];
}

const sentinel = "og-host-theme-sentinel";

/**
 * A host build: Tailwind's theme and utilities, the bridge with the opt-in
 * `connect.css`, and a host theme redefining every key.
 */
async function buildHostWithTheme(keys: readonly string[]): Promise<Root> {
  const hostTheme = keys.map((key) => `  ${key}: ${sentinel}(${key});`).join("\n");
  const entry = `@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@import "./index.css";
@import "./responsive.css";
@import "./connect.css";
@theme inline {
${hostTheme}
}
${sources}
`;
  const result = await postcss([tailwindcss({ optimize: false })]).process(entry, {
    from: join(styles, "bridge-host-theme.input.css"),
  });
  return parse(result.css);
}

function inLayer(node: Rule | AtRule, name: string): boolean {
  for (let parent: Container | Document | undefined = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule" && (parent as AtRule).name === "layer") {
      return (parent as AtRule).params === name;
    }
  }
  return false;
}

function namesRoot(selector: Selector): boolean {
  let found = false;
  selector.walkClasses((className) => {
    if (className.value !== "og-root") return;
    for (let parent = className.parent; parent; parent = parent.parent) {
      if (parent.type === "pseudo" && parent.value === ":not") return;
    }
    found = true;
  });
  return found;
}

/** Opengeni's own theme context on one element: `[data-og-theme]` or `.og-light`. */
function isThemeContext(selector: Selector): boolean {
  let combinator = false;
  let context = false;
  selector.walkCombinators(() => {
    combinator = true;
  });
  selector.walkAttributes((attribute) => {
    if (attribute.attribute === "data-og-theme") context = true;
  });
  selector.walkClasses((className) => {
    if (className.value === "og-light") context = true;
  });
  return context && !combinator;
}

/** An og-namespaced class or `data-og-*` attribute: markup only Opengeni renders. */
function namesOgMarkup(selector: Selector): boolean {
  let found = false;
  selector.walkClasses((className) => {
    if (className.value.startsWith("og-") || className.value.includes("-og-")) found = true;
  });
  selector.walkAttributes((attribute) => {
    if (attribute.attribute.startsWith("data-og-")) found = true;
  });
  return found;
}

function isDocumentRoot(selector: Selector): boolean {
  const nodes = selector.nodes.filter((node) => node.type !== "comment");
  return (
    nodes.length === 1 &&
    nodes[0]?.type === "pseudo" &&
    (nodes[0].value === ":root" || nodes[0].value === ":host")
  );
}

/** Rules the bridge adds that can match host markup, with what they set there. */
function pageWideRules(css: Root): string[] {
  const found: string[] = [];
  css.walkRules((rule) => {
    // Theme tokens, and utilities that apply only where markup names them (the host
    // generates the same utilities from its own sources).
    if (inLayer(rule, "theme") || inLayer(rule, "utilities")) return;
    // Tailwind's own `@property` fallbacks, which the host's build emits too.
    if (inLayer(rule, "properties")) return;
    for (
      let parent: Container | Document | undefined = rule.parent;
      parent;
      parent = parent.parent
    ) {
      if (parent.type === "atrule" && /keyframes$/u.test((parent as AtRule).name)) return;
    }
    if (rule.parent?.type === "rule") return;
    const properties = rule.nodes.flatMap((node) => (node.type === "decl" ? [node.prop] : []));
    const tokensOnly = properties.every((property) => /^--_?og-/u.test(property));
    for (const selector of selectorParser().astSync(rule.selector).nodes) {
      if (namesRoot(selector) || namesOgMarkup(selector)) continue;
      // Opengeni's own tokens on the document: the documented override surface.
      if (isDocumentRoot(selector) && tokensOnly) continue;
      // Radix's popper wrapper around the machine-state popover, hidden while it closes.
      if (selector.toString().includes("[data-machine-state-popover]")) continue;
      // xterm's measuring helpers, kept off-screen wherever xterm mounts.
      if (selector.toString().includes(".xterm")) continue;
      found.push(`${selector.toString().trim()} { ${properties.join(", ")} }`);
    }
  });
  return found;
}

let poisoned: Root;
let compiled: Root;
let bridge: Root;

// Full Tailwind compiles of the package sources take a few seconds each on a loaded runner.
beforeAll(async () => {
  poisoned = await buildHostWithTheme(await hostThemeKeys());
  compiled = parse(await readFile(join(styles, "compiled.css"), "utf8"));
  const entry = `@import "tailwindcss" source(none);
@import "./index.css";
@import "./responsive.css";
@source inline("dark:bg-black");
`;
  const result = await postcss([tailwindcss({ optimize: false })]).process(entry, {
    from: join(styles, "bridge-host-dark.input.css"),
  });
  bridge = parse(result.css);
}, 120_000);

describe("Tailwind v4 bridge in a host with its own theme", () => {
  test("the bridge's stylesheets define only og-prefixed theme names", async () => {
    const generic: string[] = [];
    for (const file of bridgeFiles) {
      const css = parse(await readFile(join(styles, file), "utf8"));
      css.walkAtRules("theme", (theme) => {
        theme.walkDecls(/^--/u, (declaration) => {
          if (!/^--[a-z0-9]+(-[a-z0-9]+)*?-og-/u.test(declaration.prop)) {
            generic.push(`${file}: ${declaration.prop}`);
          }
        });
      });
      css.walkAtRules("custom-variant", (variant) => {
        if (!isOgName(variant.params)) generic.push(`${file}: @custom-variant ${variant.params}`);
      });
      css.walkAtRules("utility", (utility) => {
        if (!isOgName(utility.params)) generic.push(`${file}: @utility ${utility.params}`);
      });
    }
    expect(generic).toEqual([]);
  });

  test("no component reads a theme name the host can redefine", () => {
    const readers = new Map<string, Set<string>>();
    poisoned.walkDecls((declaration) => {
      if (inLayer(declaration.parent as Rule, "theme")) return;
      for (const match of declaration.value.matchAll(
        new RegExp(`${sentinel}\\((--[\\w-]+)\\)`, "gu"),
      )) {
        const key = match[1]!;
        if (sharedScale.some((pattern) => pattern.test(key))) continue;
        const rule = declaration.parent as Rule;
        const selector = rule.selector ?? `@${(rule as unknown as AtRule).name}`;
        if (proseCandidates.has(selector)) continue;
        readers.set(key, (readers.get(key) ?? new Set()).add(selector.split(",")[0]!.trim()));
      }
    });
    expect(
      [...readers].map(([key, selectors]) => `${key}: ${[...selectors].slice(0, 3).join(" | ")}`),
    ).toEqual([]);
  });

  test("the bridge declares every --og-* token compiled.css declares", () => {
    const declared = (css: Root) => {
      const names = new Set<string>();
      css.walkDecls(/^--og-/u, (declaration) => {
        names.add(declaration.prop);
      });
      return names;
    };
    const inBridge = declared(poisoned);
    expect([...declared(compiled)].filter((name) => !inBridge.has(name))).toEqual([]);
  });

  test("the session app's speaker palette is scoped to Opengeni's roots and theme contexts", () => {
    const scopes: string[] = [];
    poisoned.walkDecls(/^--og-chart-\d$/u, (declaration) => {
      const rule = declaration.parent as Rule;
      for (const selector of selectorParser().astSync(rule.selector).nodes) {
        if (!namesRoot(selector) && !isThemeContext(selector)) {
          scopes.push(selector.toString().trim());
        }
      }
    });
    expect(scopes).toEqual([]);
    for (const index of [1, 2, 3, 4, 5, 6]) {
      expect(poisoned.toString()).toContain(`--og-chart-${index}:`);
    }
  });

  test("adds no page-wide rules: base, focus ring, cursor, scrollbars, selection, motion", () => {
    expect(pageWideRules(poisoned)).toEqual([]);
  });

  test("leaves the host's own dark variant alone", () => {
    // Tailwind's default `dark` follows the operating system's colour scheme.
    let media = "";
    bridge.walkRules((rule) => {
      if (!rule.selector.includes("dark\\:bg-black")) return;
      for (
        let parent: Container | Document | undefined = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule") media += (parent as AtRule).params;
      }
      rule.walkAtRules((atRule) => {
        media += atRule.params;
      });
    });
    expect(media).toContain("prefers-color-scheme: dark");
  });

  test("cn knows every og theme scale styles.css defines", async () => {
    const index = parse(await readFile(join(styles, "index.css"), "utf8"));
    const keys = { radius: [] as string[], shadow: [] as string[], animate: [] as string[] };
    const fonts: string[] = [];
    const sizes: string[] = [];
    index.walkAtRules("theme", (theme) => {
      theme.walkDecls(/^--/u, (declaration) => {
        const match = /^--(radius|shadow|animate|font|text)-(og-[\w-]+)$/u.exec(declaration.prop);
        if (!match || match[2]!.endsWith("--line-height")) return;
        if (match[1] === "font") fonts.push(match[2]!);
        else if (match[1] === "text") sizes.push(match[2]!);
        else keys[match[1] as keyof typeof keys].push(match[2]!);
      });
    });
    expect([...ogRadii].sort()).toEqual([...keys.radius].sort());
    expect([...ogShadows].sort()).toEqual([...keys.shadow].sort());
    expect([...ogAnimations].sort()).toEqual([...keys.animate].sort());
    expect([...ogFonts].sort()).toEqual([...fonts].sort());
    expect([...ogFontSizes].sort()).toEqual([...sizes].sort());
  });
});
