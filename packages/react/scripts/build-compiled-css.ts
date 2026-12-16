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
const input = `@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "./index.css";
@import "tailwindcss/utilities.css" layer(utilities) source(none);
@import "./responsive.css";
@import "./app.css";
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
@source not inline("blur collapse filter lowercase ring");
`;

const scope = selectorParser().astSync(":where(.og-root)").nodes[0]!.nodes[0]!;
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

function rootAndDescendant(selector: Selector): Selector[] {
  const descendant = selectorParser.selector({ value: "" });
  descendant.append(scope.clone());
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
  if (insertionPoint) direct.insertBefore(insertionPoint, scope.clone());
  else direct.append(scope.clone());
  return [direct, descendant];
}

function hasRoot() {
  return selectorParser.pseudo({
    value: ":has",
    nodes: [selectorParser.selector({ value: "", nodes: [scope.clone()] })],
  });
}

function tokenContextTargets(selector: Selector): Selector[] {
  const condition = wrapWhere(selector);
  const direct = selectorParser.selector({
    value: "",
    nodes: [condition.clone(), scope.clone()],
  });
  const ancestor = selectorParser.selector({
    value: "",
    nodes: [condition.clone(), hasRoot()],
  });
  const nested = selectorParser.selector({
    value: "",
    nodes: [scope.clone(), selectorParser.combinator({ value: " " }), condition.clone()],
  });
  return [direct, ancestor, nested];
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
    rule.walkDecls("color-scheme", (declaration) => {
      if (documentDefault) {
        declaration.value = `var(--_og-color-scheme, ${declaration.value})`;
      }
      if (context) rule.append(declaration.clone({ prop: "--_og-color-scheme" }));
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
  let removed = true;
  while (removed) {
    removed = false;
    root.walkAtRules((atRule) => {
      if (atRule.nodes?.length !== 0) return;
      atRule.remove();
      removed = true;
    });
  }
}

export function scopeSelectors(css: string): string {
  const root = parse(css);
  const tokenDefaults = collectTokenDefaults(root);
  preserveInheritedDerivedOverrides(root, tokenDefaults);
  hydrateEffectiveTokenFallbacks(root, tokenDefaults);
  const tailwindInitializers = extractTailwindInitializers(root);
  rewriteDerivedTokenConsumers(root, tokenDefaults);
  preserveColorSchemeInheritance(root);
  root.walkAtRules("property", (atRule) => {
    if (atRule.params.startsWith("--tw-")) atRule.remove();
  });
  root.walkAtRules("keyframes", (atRule) => {
    if (atRule.params === "spin" || atRule.params === "pulse") atRule.remove();
  });
  root.walkRules((rule) => {
    if (isInsideKeyframes(rule) || parentRule(rule)) return;
    const parsed = selectorParser().astSync(rule.selector);
    const preservesTypographyGuard = parsed.nodes.some((selector) => rootClassCount(selector) > 1);
    const isScopedBase = parentsOf(rule).some(
      (parent) =>
        parent.type === "atrule" && parent.name === "layer" && (parent as AtRule).params === "base",
    );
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
      if (isTokenContext(selector)) return tokenContextTargets(selector);
      return rootAndDescendant(isScopedBase ? selector : lowerRootSpecificity(selector));
    });
    const unique = new Map(scoped.map((selector) => [selector.toString(), selector]));
    parsed.removeAll();
    for (const selector of unique.values()) parsed.append(selector);
    rule.selector = parsed.toString();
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
      if (!containsRoot(selector)) {
        throw new Error(`Compiled CSS selector escaped .og-root: ${selector.toString()}`);
      }
    }
  });
}

export async function buildCompiledCss(): Promise<string> {
  const effectiveTokens = await buildEffectiveTokensCss();
  if ((await readFile(effectiveTokensPath, "utf8").catch(() => null)) !== effectiveTokens) {
    throw new Error(
      "styles/effective-tokens.css is stale; run `bun run build:css` in packages/react",
    );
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
