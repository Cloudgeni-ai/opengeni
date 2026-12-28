#!/usr/bin/env bun
import tailwindcss from "@tailwindcss/postcss";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import postcss, {
  parse,
  type AcceptedPlugin,
  type AtRule,
  type ChildNode,
  type Declaration,
  type Rule,
} from "postcss";
import selectorParser, { type Selector } from "postcss-selector-parser";

const packageRoot = resolve(import.meta.dir, "..");
const stylesRoot = join(packageRoot, "styles");
const inputPath = join(stylesRoot, "compiled.input.css");
const outputPath = join(stylesRoot, "compiled.css");
const tokensPath = join(stylesRoot, "tokens.css");
const effectiveTokensPath = join(stylesRoot, "effective-tokens.css");
const appPath = join(stylesRoot, "app.css");
const sessionAppPath = join(stylesRoot, "session-app.css");
const checkOnly = process.argv.includes("--check");

// The visualization assets are raw CSS/HTML for a sandboxed iframe, not class
// names; tests and fixtures never ship; and the inline exclusions are prose
// words from comments and identifiers that Tailwind would otherwise compile
// into unused utilities. `src/app` (the session app `SessionApp` renders) is
// included, so its utilities ship scoped like every other component's, and so
// are the plain stylesheets its components import (connect and setup cards,
// This computer, capability cards): an embed needs only this one file.
// The layer order is Tailwind's own (`@import "tailwindcss"` declares it in a
// bridge host), so flattening keeps components before utilities there too.
// index.css brings the session app's rules (session-app.css), exactly as a
// bridge host gets them; app.css itself is the Opengeni app's page-wide theme.
const input = `@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "./index.css";
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@import "./responsive.css";
@import "./connect.css";
@import "./this-computer.css";
@import "../src/app/components/capabilities/session-capability-card.css";
@source "../src";
@source not "../src/**/*.test.ts";
@source not "../src/**/*.test.tsx";
@source not "../src/**/*.dom-fixture.tsx";
@source not "../src/components/artifacts/visualization-assets";
@source not "../src/components/artifacts/visualization-assets.gen.ts";
@source not "../src/components/artifacts/visualization-icons.gen.ts";
@source not "../src/decision-card-html.ts";
@source not "../src/testing/decision-cards-html-fixture.ts";
@source not inline("blur collapse filter lowercase ring");
`;

const scope = selectorParser().astSync(":where(.og-root)").nodes[0]!.nodes[0]!;
/** The root at one class of specificity, as the scoped base in index.css names it. */
const rootClass = selectorParser().astSync(".og-root").nodes[0]!.nodes[0]!;
const tokenContextAttributes = new Set(["data-og-density", "data-og-theme"]);
const tokenContextClasses = new Set(["og-density-compact", "og-light"]);

type ParentNode = {
  name?: string;
  parent?: ParentNode;
  selector?: string;
  type: string;
};

function parentsOf(rule: Rule): ParentNode[] {
  const parents: ParentNode[] = [];
  let parent = rule.parent as ParentNode | undefined;
  while (parent) {
    parents.push(parent);
    parent = parent.parent;
  }
  return parents;
}

function isInsideKeyframes(rule: Rule): boolean {
  return parentsOf(rule).some(
    (parent) => parent.type === "atrule" && parent.name?.endsWith("keyframes") === true,
  );
}

function parentRule(rule: Rule): Rule | null {
  return (parentsOf(rule).find((parent) => parent.type === "rule") as Rule | undefined) ?? null;
}

function hasScopedRuleAncestor(rule: Rule): boolean {
  for (const parent of parentsOf(rule)) {
    if (parent.type === "rule") {
      const selectors = selectorParser().astSync(parent.selector ?? "");
      if (selectors.nodes.every((selector) => containsRoot(selector))) return true;
    }
  }
  return false;
}

/**
 * Whether the selector only matches inside an `og-root` (or, for token
 * contexts, on an ancestor that `:has()` one). A root named inside `:not()`
 * does not scope it: `button:not(.og-root textarea)` still matches every
 * button on the host page.
 */
function containsRoot(selector: Selector): boolean {
  let found = false;
  selector.walkClasses((className) => {
    if (className.value !== "og-root") return;
    let parent = className.parent as { type: string; value?: string; parent?: unknown } | undefined;
    while (parent) {
      if (parent.type === "pseudo" && parent.value === ":not") return;
      parent = parent.parent as typeof parent;
    }
    found = true;
  });
  return found;
}

function rootClassCount(selector: Selector): number {
  let count = 0;
  selector.walkClasses((className) => {
    if (className.value === "og-root") count += 1;
  });
  return count;
}

function lowerRootSpecificity(selector: Selector): Selector {
  const lowered = selector.clone();
  lowered.walkClasses((className) => {
    if (className.value !== "og-root") return;
    if (className.parent?.type === "pseudo" && className.parent.value === ":where") return;
    className.replaceWith(scope.clone());
  });
  return lowered;
}

function isDocumentRoot(selector: Selector): boolean {
  const meaningful = selector.nodes.filter((node) => node.type !== "comment");
  return (
    meaningful.length === 1 &&
    meaningful[0]?.type === "pseudo" &&
    (meaningful[0].value === ":root" || meaningful[0].value === ":host")
  );
}

function isTokenContext(selector: Selector): boolean {
  let found = false;
  selector.walkAttributes((attribute) => {
    if (tokenContextAttributes.has(attribute.attribute)) found = true;
  });
  selector.walkClasses((className) => {
    if (tokenContextClasses.has(className.value)) found = true;
  });
  return found;
}

function wrapWhere(selector: Selector) {
  return selectorParser.pseudo({
    value: ":where",
    nodes: [
      selectorParser.selector({
        value: "",
        nodes: selector.nodes.map((node) => node.clone()),
      }),
    ],
  });
}

function rootAndDescendant(selector: Selector, root: typeof scope = scope): Selector[] {
  const descendant = selectorParser.selector({ value: "" });
  descendant.append(root.clone());
  descendant.append(selectorParser.combinator({ value: " " }));
  for (const node of selector.nodes) descendant.append(node.clone());

  const direct = selector.clone();
  const firstCombinator = direct.nodes.findIndex((node) => node.type === "combinator");
  const firstCompoundEnd = firstCombinator === -1 ? direct.nodes.length : firstCombinator;
  let insertionIndex = 0;
  while (
    insertionIndex < firstCompoundEnd &&
    (direct.nodes[insertionIndex]?.type === "tag" ||
      direct.nodes[insertionIndex]?.type === "universal")
  ) {
    insertionIndex += 1;
  }
  const insertionPoint = direct.nodes[insertionIndex];
  if (insertionPoint) direct.insertBefore(insertionPoint, root.clone());
  else direct.append(root.clone());
  return [direct, descendant];
}

function isOgToken(property: string): boolean {
  return /^--_?og-/u.test(property);
}

/** A rule that only sets inherited `--og-*` / `--_og-*` tokens (comments aside). */
function declaresOnlyTokens(rule: Rule): boolean {
  let declares = false;
  for (const node of rule.nodes) {
    if (node.type === "comment") continue;
    if (node.type !== "decl" || !isOgToken(node.prop)) return false;
    declares = true;
  }
  return declares;
}

/** A theme or density context on one element, such as `[data-og-theme="light"]`. */
function isElementTokenContext(selector: Selector): boolean {
  let combinator = false;
  selector.walkCombinators(() => {
    combinator = true;
  });
  return !combinator && isTokenContext(selector);
}

/**
 * Where a theme or density context applies. Its tokens go on the context
 * element itself, at zero specificity, whether or not a root sits inside it:
 * they are inherited `--og-*` custom properties a host page never reads (the
 * bridge's tokens.css sets them the same way), so a root below inherits them
 * and a host override on the context or a nearer ancestor still wins. Matching
 * the context only when it contains a root (`:has(.og-root)`) would restyle
 * the context's whole subtree, often the entire host page, every time the
 * first root mounts or the last one unmounts. Anything else the context sets
 * (`color-scheme`, a logo filter) applies on a root and inside it only; a root
 * takes its scheme from the inherited `--_og-color-scheme`.
 */
function tokenContextTargets(selector: Selector, rule: Rule): Selector[] {
  const condition = wrapWhere(selector);
  if (declaresOnlyTokens(rule) && isElementTokenContext(selector)) {
    return [selectorParser.selector({ value: "", nodes: [condition] })];
  }
  const direct = selectorParser.selector({
    value: "",
    nodes: [condition.clone(), scope.clone()],
  });
  const nested = selectorParser.selector({
    value: "",
    nodes: [scope.clone(), selectorParser.combinator({ value: " " }), condition.clone()],
  });
  return [direct, nested];
}

/**
 * Splits a context rule that sets tokens and other properties (the light
 * theme sets `color-scheme` beside its tokens) into a token-only rule, which
 * applies on the context element, and the rest, which stays inside roots.
 * The two halves set disjoint properties, so their order does not matter.
 */
function splitTokenContextRules(root: ReturnType<typeof parse>): void {
  const rules: Rule[] = [];
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule) || parentRule(rule)) return;
    const selectors = selectorParser().astSync(rule.selector);
    if (!selectors.nodes.some((selector) => isElementTokenContext(selector))) return;
    rules.push(rule);
  });
  for (const rule of rules) {
    const tokens = rule.nodes.filter(
      (node): node is Declaration => node.type === "decl" && isOgToken(node.prop),
    );
    if (tokens.length === 0 || declaresOnlyTokens(rule)) continue;
    const tokenRule = rule.clone({ nodes: [] });
    for (const declaration of tokens) tokenRule.append(declaration.clone());
    rule.before(tokenRule);
    for (const declaration of tokens) declaration.remove();
  }
}

function isTopLevelDocumentRoot(rule: Rule): boolean {
  if (rule.parent?.type !== "root") return false;
  const selectors = selectorParser().astSync(rule.selector);
  return (
    selectors.nodes.length > 0 && selectors.nodes.every((selector) => isDocumentRoot(selector))
  );
}

function collectTokenDefaults(root: ReturnType<typeof parse>): Map<string, string> {
  const defaults = new Map<string, string>();
  root.walkRules((rule) => {
    if (!isTopLevelDocumentRoot(rule)) return;
    rule.walkDecls(/^--og-/u, (declaration) => {
      defaults.set(declaration.prop, declaration.value);
      declaration.remove();
    });
  });
  if (defaults.size === 0) throw new Error("Compiled CSS did not expose top-level --og-* defaults");
  return defaults;
}

function isDerivedToken(value: string): boolean {
  return /var\(\s*--og-[\w-]+\s*\)/u.test(value);
}

function effectiveToken(token: string): string {
  return token.replace(/^--og-/u, "--_og-");
}

function effectiveDerivedDefault(value: string, defaults: ReadonlyMap<string, string>): string {
  return value.replace(/var\(\s*(--og-[\w-]+)\s*\)/gu, (_match, dependency: string) => {
    const dependencyDefault = defaults.get(dependency);
    return dependencyDefault && isDerivedToken(dependencyDefault)
      ? `var(${effectiveToken(dependency)})`
      : `var(${dependency})`;
  });
}

function tokenRegistrations(defaults: ReadonlyMap<string, string>): string {
  return [...defaults]
    .filter(([, value]) => !isDerivedToken(value))
    .map(
      ([token, value]) =>
        `@property ${token} {\n  syntax: "*";\n  inherits: true;\n  initial-value: ${value};\n}`,
    )
    .join("\n");
}

export async function buildEffectiveTokensCss(): Promise<string> {
  const tokens = parse(await readFile(tokensPath, "utf8"));
  const defaults = collectTokenDefaults(tokens);
  const declarations = [...defaults]
    .filter(([, value]) => isDerivedToken(value))
    .map(([token]) => `  ${effectiveToken(token)}: var(${token});`)
    .join("\n");
  return `/* Generated by scripts/build-compiled-css.ts; do not edit directly. */\n.og-root,\n[data-og-density="compact"],\n.og-density-compact,\n[data-og-theme="light"],\n.og-light {\n${declarations}\n}\n`;
}

function hydrateEffectiveTokenFallbacks(
  root: ReturnType<typeof parse>,
  defaults: ReadonlyMap<string, string>,
): void {
  root.walkDecls(/^--_og-/u, (declaration) => {
    const token = declaration.prop.replace(/^--_og-/u, "--og-");
    if (declaration.value.trim() !== `var(${token})`) return;
    const fallback = defaults.get(token);
    if (!fallback || !isDerivedToken(fallback)) {
      throw new Error(`Effective token alias has no derived fallback: ${token}`);
    }
    declaration.value = `var(${token}, ${effectiveDerivedDefault(fallback, defaults)})`;
  });
}

function rewriteDerivedTokenConsumers(
  root: ReturnType<typeof parse>,
  defaults: ReadonlyMap<string, string>,
): void {
  const derived = new Set(
    [...defaults].filter(([, value]) => isDerivedToken(value)).map(([token]) => token),
  );
  root.walkDecls((declaration) => {
    if (declaration.prop.startsWith("--_og-")) return;
    declaration.value = declaration.value.replace(
      /var\(\s*(--og-[\w-]+)\s*\)/gu,
      (match, token: string) => (derived.has(token) ? `var(${effectiveToken(token)})` : match),
    );
  });
}

function preserveInheritedDerivedOverrides(
  root: ReturnType<typeof parse>,
  defaults: ReadonlyMap<string, string>,
): void {
  const derived = new Set(
    [...defaults].filter(([, value]) => isDerivedToken(value)).map(([token]) => token),
  );
  root.walkRules((rule) => {
    if (!parentsOf(rule).some((parent) => parent.type === "atrule" && parent.name === "supports")) {
      return;
    }
    const selectors = selectorParser().astSync(rule.selector);
    if (
      selectors.nodes.length === 0 ||
      !selectors.nodes.every((selector) => isDocumentRoot(selector))
    ) {
      return;
    }
    rule.walkDecls(/^--og-/u, (declaration) => {
      const token = declaration.prop;
      if (!derived.has(token)) return;
      declaration.prop = effectiveToken(token);
      declaration.value = `var(${token}, ${effectiveDerivedDefault(declaration.value, defaults)})`;
    });
  });
}

function preserveColorSchemeInheritance(root: ReturnType<typeof parse>): void {
  root.walkRules((rule) => {
    const selectors = selectorParser().astSync(rule.selector);
    const documentDefault = isTopLevelDocumentRoot(rule);
    const context = selectors.nodes.some((selector) => isTokenContext(selector));
    if (!documentDefault && !context) return;
    let handsOver = false;
    rule.walkDecls("--_og-color-scheme", () => {
      handsOver = true;
    });
    rule.walkDecls("color-scheme", (declaration) => {
      if (documentDefault) {
        declaration.value = `var(--_og-color-scheme, ${declaration.value})`;
      }
      if (context && !handsOver) rule.append(declaration.clone({ prop: "--_og-color-scheme" }));
    });
  });
}

function extractTailwindInitializers(root: ReturnType<typeof parse>): Declaration[] {
  let initializers: Declaration[] | null = null;
  root.walkRules((rule) => {
    const declarations = rule.nodes.filter(
      (node): node is Declaration => node.type === "decl" && node.prop.startsWith("--tw-"),
    );
    if (
      declarations.length < 20 ||
      !declarations.some((node) => node.prop === "--tw-border-style")
    ) {
      return;
    }
    if (initializers) throw new Error("Compiled CSS exposed multiple Tailwind initializer rules");
    initializers = declarations.map((declaration) => declaration.clone());
    rule.remove();
  });
  if (!initializers) throw new Error("Compiled CSS did not expose Tailwind utility initializers");
  return initializers;
}

/**
 * The `--tw-*` initializers every element inside a root starts from. They sit
 * in Tailwind's own `properties` layer, the first layer a Tailwind v4 host
 * declares, so a host's layered utilities on host content rendered inside a
 * root (such as a `before:content-['·']` dot) keep their values, while the
 * package's unlayered utilities still beat them on its own elements. Whichever
 * stylesheet loads first, `properties` stays the lowest layer.
 */
function tailwindInitializerRule(declarations: readonly Declaration[]): string {
  const selectors = [
    ":where(.og-root)",
    ":where(.og-root) *",
    ":where(.og-root)::before",
    ":where(.og-root)::after",
    ":where(.og-root) *::before",
    ":where(.og-root) *::after",
    ":where(.og-root)::backdrop",
    ":where(.og-root) *::backdrop",
  ].join(",");
  const body = declarations.map((declaration) => `  ${declaration.toString()};`).join("\n");
  return `@layer properties {\n${selectors} {\n${body}\n}\n}`;
}

/**
 * Removes cascade layers without changing which rule wins. In the browser,
 * layers apply in their declared order and every unlayered rule beats every
 * layered one, so a plain flattening in source order would let a base reset
 * that comes later override an unlayered component rule of equal
 * specificity. Top-level layered rules therefore go first, in layer order,
 * and the unlayered rules keep their own order after them.
 */
export function flattenLayers(root: ReturnType<typeof parse>): void {
  const order: string[] = [];
  const add = (name: string) => {
    if (!order.includes(name)) order.push(name);
  };
  root.each((node) => {
    if (node.type !== "atrule" || node.name !== "layer") return;
    for (const name of node.params.split(",")) add(name.trim());
  });
  const layered = new Map<string, ChildNode[]>();
  root.each((node) => {
    if (node.type !== "atrule" || node.name !== "layer") return;
    const name = node.params.trim();
    if (node.nodes && !name.includes(",")) {
      const nodes = layered.get(name) ?? [];
      nodes.push(...node.nodes.map((child) => child.clone()));
      layered.set(name, nodes);
    }
    node.remove();
  });
  root.prepend(...order.flatMap((name) => layered.get(name) ?? []));
  // Layers nested in other at-rules (rare) stay in place.
  root.walkAtRules("layer", (atRule) => {
    if (atRule.nodes) atRule.replaceWith(...atRule.nodes);
    else atRule.remove();
  });
}

function removeEmptyContainers(root: ReturnType<typeof parse>): void {
  // A rule whose declarations all moved (the document-root token block hands
  // its tokens to the scoped defaults) has nothing left to ship.
  let removed = true;
  while (removed) {
    removed = false;
    root.walkRules((rule) => {
      if (!rule.nodes.every((node) => node.type === "comment")) return;
      rule.remove();
      removed = true;
    });
    root.walkAtRules((atRule) => {
      if (atRule.nodes?.length !== 0) return;
      atRule.remove();
      removed = true;
    });
  }
}

function isInLayer(rule: Rule, name: string): boolean {
  return parentsOf(rule).some(
    (parent) =>
      parent.type === "atrule" && parent.name === "layer" && (parent as AtRule).params === name,
  );
}

/**
 * The selector a top-level rule gets inside `.og-root`: rules that already
 * name a root keep it (at zero specificity outside the scoped base), the
 * document root becomes the root itself, a theme context applies as
 * `tokenContextTargets` describes, and anything else matches a root and its
 * descendants.
 * The scope adds no specificity, so the rule cascades as its source does.
 */
function scopeRuleSelector(rule: Rule): string {
  const parsed = selectorParser().astSync(rule.selector);
  const preservesTypographyGuard = parsed.nodes.some((selector) => rootClassCount(selector) > 1);
  const isScopedBase = isInLayer(rule, "base");
  const scoped = parsed.nodes.flatMap((selector) => {
    if (containsRoot(selector)) {
      return [
        preservesTypographyGuard || isScopedBase
          ? selector.clone()
          : lowerRootSpecificity(selector),
      ];
    }
    if (isDocumentRoot(selector)) {
      return [selectorParser.selector({ value: "", nodes: [scope.clone()] })];
    }
    if (isTokenContext(selector)) return tokenContextTargets(selector, rule);
    return rootAndDescendant(isScopedBase ? selector : lowerRootSpecificity(selector));
  });
  const unique = new Map(scoped.map((selector) => [selector.toString(), selector]));
  parsed.removeAll();
  for (const selector of unique.values()) parsed.append(selector);
  return parsed.toString();
}

/**
 * A base-layer rule for the bridge, scoped like index.css's scoped base: the
 * root at one class of specificity, so it beats the host's own base rules
 * (`* { border-color }`, `button { cursor }`) in the shared base layer, while
 * every utility still wins from the later utilities layer. compiled.css keeps
 * the selector (a scoped base names its root), where it is unlayered and
 * beats the host's layered base as before.
 */
function scopeBaseRuleSelector(rule: Rule): string {
  const parsed = selectorParser().astSync(rule.selector);
  const scoped = parsed.nodes.flatMap((selector) => {
    if (containsRoot(selector)) return [selector.clone()];
    if (isDocumentRoot(selector)) {
      return [selectorParser.selector({ value: "", nodes: [rootClass.clone()] })];
    }
    if (isTokenContext(selector)) return tokenContextTargets(selector, rule);
    return rootAndDescendant(selector, rootClass);
  });
  const unique = new Map(scoped.map((selector) => [selector.toString(), selector]));
  parsed.removeAll();
  for (const selector of unique.values()) parsed.append(selector);
  return parsed.toString();
}

export function scopeSelectors(css: string): string {
  const root = parse(css);
  const tokenDefaults = collectTokenDefaults(root);
  preserveInheritedDerivedOverrides(root, tokenDefaults);
  hydrateEffectiveTokenFallbacks(root, tokenDefaults);
  const tailwindInitializers = extractTailwindInitializers(root);
  rewriteDerivedTokenConsumers(root, tokenDefaults);
  preserveColorSchemeInheritance(root);
  splitTokenContextRules(root);
  root.walkAtRules("property", (atRule) => {
    if (atRule.params.startsWith("--tw-")) atRule.remove();
  });
  root.walkAtRules("keyframes", (atRule) => {
    if (atRule.params === "spin" || atRule.params === "pulse") atRule.remove();
  });
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule) || parentRule(rule)) return;
    rule.selector = scopeRuleSelector(rule);
  });
  flattenLayers(root);
  removeEmptyContainers(root);
  root.prepend(
    ...parse(
      `${tokenRegistrations(tokenDefaults)}\n${tailwindInitializerRule(tailwindInitializers)}`,
    ).nodes,
  );
  return root.toString();
}

export function assertScoped(css: string): void {
  const root = parse(css);
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule)) return;
    if (parentRule(rule)) {
      if (hasScopedRuleAncestor(rule)) return;
      throw new Error(`Nested compiled CSS rule has an unscoped ancestor: ${rule.selector}`);
    }
    const parsed = selectorParser().astSync(rule.selector);
    for (const selector of parsed.nodes) {
      if (
        !containsRoot(selector) &&
        !(declaresOnlyTokens(rule) && isElementTokenContext(selector))
      ) {
        throw new Error(`Compiled CSS selector escaped .og-root: ${selector.toString()}`);
      }
    }
  });
}

const sessionAppHeader = `/* Generated by scripts/build-compiled-css.ts from app.css; do not edit
   directly (run \`bun run build:css\` in packages/react).

   The session app's rules, scoped to \`.og-root\` the way compiled.css scopes
   them, for Tailwind hosts that compile Opengeni through the bridge
   (styles.css imports this file). app.css's page-wide theme, \`dark\` variant
   and utilities are left out: the components use og-prefixed names. */
`;

/**
 * Builds session-app.css from app.css: every rule scoped to `.og-root`, its
 * cascade layers kept for the host's Tailwind build, and nothing that would
 * reach the host's page or its theme (no `@theme`, `@custom-variant` or
 * `@utility`, no generic custom properties written or read).
 */
export async function buildSessionAppCss(): Promise<string> {
  const root = parse(await readFile(appPath, "utf8"));
  root.walkComments((comment) => {
    comment.remove();
  });
  root.walkAtRules((atRule) => {
    if (["theme", "custom-variant", "utility"].includes(atRule.name)) atRule.remove();
  });
  // Generic theme names the app's own pages read (`[data-canvas]` re-points
  // `--color-bg`) stay in app.css; a host's theme owns those names.
  root.walkDecls(/^--/u, (declaration) => {
    if (!/^--_?og-/u.test(declaration.prop)) declaration.remove();
  });
  root.walkDecls((declaration) => {
    for (const match of declaration.value.matchAll(/var\(\s*(--[\w-]+)/gu)) {
      if (!/^--_?og-/u.test(match[1]!)) {
        throw new Error(
          `app.css reads ${match[1]} in \`${declaration.parent && (declaration.parent as Rule).selector}\`; read the --og-* token instead`,
        );
      }
    }
  });
  root.walkRules((rule) => {
    if (rule.nodes.length === 0) rule.remove();
  });
  splitTokenContextRules(root);
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule) || parentRule(rule)) return;
    rule.selector = isInLayer(rule, "base") ? scopeBaseRuleSelector(rule) : scopeRuleSelector(rule);
  });
  removeEmptyContainers(root);
  const css = `${sessionAppHeader}${root.toString().trim()}\n`;
  assertScoped(css);
  return css;
}

export async function buildCompiledCss(): Promise<string> {
  const effectiveTokens = await buildEffectiveTokensCss();
  if ((await readFile(effectiveTokensPath, "utf8").catch(() => null)) !== effectiveTokens) {
    throw new Error(
      "styles/effective-tokens.css is stale; run `bun run build:css` in packages/react",
    );
  }
  if ((await readFile(sessionAppPath, "utf8").catch(() => null)) !== (await buildSessionAppCss())) {
    throw new Error("styles/session-app.css is stale; run `bun run build:css` in packages/react");
  }
  const plugin: AcceptedPlugin = tailwindcss({ optimize: false });
  const result = await postcss([plugin]).process(input, {
    from: inputPath,
    to: outputPath,
  });
  const compiled = scopeSelectors(result.css);
  assertScoped(compiled);
  return `${compiled.trim()}\n`;
}

if (import.meta.main) {
  const effectiveTokens = await buildEffectiveTokensCss();
  const currentEffectiveTokens = await readFile(effectiveTokensPath, "utf8").catch(() => null);
  if (checkOnly && currentEffectiveTokens !== effectiveTokens) {
    throw new Error(
      "styles/effective-tokens.css is stale; run `bun run build:css` in packages/react",
    );
  }
  if (!checkOnly && currentEffectiveTokens !== effectiveTokens) {
    await writeFile(effectiveTokensPath, effectiveTokens, "utf8");
  }
  const sessionApp = await buildSessionAppCss();
  const currentSessionApp = await readFile(sessionAppPath, "utf8").catch(() => null);
  if (checkOnly && currentSessionApp !== sessionApp) {
    throw new Error("styles/session-app.css is stale; run `bun run build:css` in packages/react");
  }
  if (!checkOnly && currentSessionApp !== sessionApp) {
    await writeFile(sessionAppPath, sessionApp, "utf8");
  }
  const compiled = await buildCompiledCss();
  const current = await readFile(outputPath, "utf8").catch(() => null);
  if (checkOnly) {
    if (current !== compiled) {
      throw new Error("styles/compiled.css is stale; run `bun run build:css` in packages/react");
    }
    process.stdout.write("Compiled CSS is current and fully scoped.\n");
  } else if (current !== compiled) {
    await writeFile(outputPath, compiled, "utf8");
    process.stdout.write(`Wrote ${outputPath}.\n`);
  } else {
    process.stdout.write("Compiled CSS is already current.\n");
  }
}
