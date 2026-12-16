import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

/**
 * Generates the chat renderer's visualization constants and the visualize
 * Skill's preview/export copies from the canonical CSS and helpers under
 * packages/react. The helpers' third-party libraries are inlined from the
 * exact npm packages pinned in packages/react's devDependencies (and the
 * lockfile), so a visualization never loads a script from a public CDN.
 */
const repository = resolve(import.meta.dir, "..");
const reactPackage = resolve(repository, "packages/react/package.json");
const directory = resolve(repository, "packages/react/src/components/artifacts");
const css = await Bun.file(resolve(directory, "visualization-assets/base.css")).text();
const helpersSource = await Bun.file(
  resolve(directory, "visualization-assets/helpers.html"),
).text();

const FRAGMENT_MARKER = "<!--__INLINE_VISUALIZATION_FRAGMENT__-->";
const FLOATING_UI_MARKER = "<!--__VISUALIZATION_FLOATING_UI__-->";

type Vendored = { name: string; version: string; file: string; license: string };
const FLOATING_UI_CORE: Vendored = {
  name: "@floating-ui/core",
  version: "1.7.3",
  file: "dist/floating-ui.core.umd.min.js",
  license: "MIT License, Copyright (c) 2021-present Floating UI contributors",
};
const FLOATING_UI_DOM: Vendored = {
  name: "@floating-ui/dom",
  version: "1.7.4",
  file: "dist/floating-ui.dom.umd.min.js",
  license: "MIT License, Copyright (c) 2021-present Floating UI contributors",
};
const LUCIDE: Vendored = {
  name: "lucide",
  version: "1.17.0",
  file: "dist/umd/lucide.min.js",
  license: "ISC License, Copyright (c) 2026 Lucide Icons and Contributors",
};

const requireFromReact = createRequire(reactPackage);
const declared = JSON.parse(readFileSync(reactPackage, "utf8")).devDependencies ?? {};

/** The installed package's directory, checked against the pinned version. */
function packageDirectory(entry: Vendored): string {
  if (declared[entry.name] !== entry.version) {
    throw new Error(
      `packages/react must pin ${entry.name} to exactly ${entry.version} in devDependencies`,
    );
  }
  const manifestPath = requireFromReact.resolve(`${entry.name}/package.json`);
  const installed = JSON.parse(readFileSync(manifestPath, "utf8")).version;
  if (installed !== entry.version) {
    throw new Error(`${entry.name} ${installed} is installed; run bun install (${entry.version})`);
  }
  return dirname(manifestPath);
}

/**
 * The packages' own LICENSE files, unmodified, as an HTML comment placed right
 * before their inlined code, so a standalone export that ships a library also
 * ships its notice (for Lucide that includes the Feather-derived MIT notice).
 * Packages with the same license text share one notice.
 */
function licenseNotice(entries: readonly Vendored[]): string {
  const texts = entries.map((entry) =>
    readFileSync(resolve(packageDirectory(entry), "LICENSE"), "utf8").trim(),
  );
  if (texts.some((text) => text !== texts[0])) {
    throw new Error("Packages sharing a license notice must have identical LICENSE files");
  }
  const text = texts[0]!;
  // These would end the comment early or open another one.
  if (/-->|--!>|<!--|<!-$/u.test(text) || text.startsWith(">") || text.startsWith("->")) {
    throw new Error(`${entries[0]!.name}'s LICENSE cannot be placed in an HTML comment`);
  }
  const names = entries.map((entry) => `${entry.name} ${entry.version}`).join(", ");
  return `<!--\nLicense notice for the inlined ${names} below.\n\n${text}\n-->\n`;
}

/** The package's exact bytes, checked against the pinned version and safe inside `<script>`. */
function vendored(entry: Vendored): string {
  const source = readFileSync(resolve(packageDirectory(entry), entry.file), "utf8")
    // The source map is not shipped; drop the comment that points at it.
    .replace(/\n?\/\/# sourceMappingURL=\S+\s*$/u, "\n")
    .trimEnd();
  // Inside a <script> element these would end the script or change how it is parsed.
  if (/<\/script|<script|<!--/iu.test(source)) {
    throw new Error(`${entry.name} cannot be inlined into a <script> element`);
  }
  return `/*! ${entry.name} ${entry.version} | ${entry.license} */\n${source}\n`;
}

function inlineScript(entry: Vendored): string {
  return `<script>${vendored(entry)}</script>`;
}

function replaceOnce(source: string, marker: string, value: string): string {
  const parts = source.split(marker);
  if (parts.length !== 2) throw new Error(`helpers.html must contain ${marker} exactly once`);
  return parts.join(value);
}

if (!helpersSource.startsWith(FRAGMENT_MARKER)) {
  throw new Error(`helpers.html must start with ${FRAGMENT_MARKER}`);
}
const helpers = replaceOnce(
  helpersSource,
  FLOATING_UI_MARKER,
  licenseNotice([FLOATING_UI_CORE, FLOATING_UI_DOM]) +
    `${inlineScript(FLOATING_UI_CORE)}\n${inlineScript(FLOATING_UI_DOM)}`,
);
if (/\bsrc\s*=|https?:\/\//iu.test(helpers.replace(/\/\*![^\n]*\*\/\n/gu, ""))) {
  throw new Error("Visualization helpers must not reference external resources");
}
const lucide = `${licenseNotice([LUCIDE])}${inlineScript(LUCIDE)}`;

const header = "// Generated by scripts/generate-visualization-assets.ts.\n";
const check = process.argv.includes("--check");
// Lucide has its own module, which changes only with its pinned version.
const outputs: readonly (readonly [string, string])[] = [
  [
    resolve(directory, "visualization-assets.gen.ts"),
    header +
      "export const VISUALIZATION_CSS = " +
      JSON.stringify(css) +
      ";\nexport const VISUALIZATION_HELPERS = " +
      JSON.stringify(helpers.replace(FRAGMENT_MARKER, "")) +
      ";\n",
  ],
  [
    resolve(directory, "visualization-icons.gen.ts"),
    header +
      "/** Lucide, inlined before the helpers only into documents that use its icons. */\n" +
      "export const VISUALIZATION_ICONS_SCRIPT = " +
      JSON.stringify(lucide) +
      ";\n",
  ],
];
for (const [path, source] of outputs) {
  const output = Bun.file(path);
  if (check) {
    if (!(await output.exists()) || (await output.text()) !== source) {
      throw new Error("Regenerate visualization assets");
    }
  } else if (!(await output.exists()) || (await output.text()) !== source) {
    await Bun.write(output, source);
  }
}
// Preview/export copies are generated from the same source as the chat renderer.
const skillAssets = resolve(
  repository,
  "packages/runtime/src/bundled_default_skills/visualize/assets",
);
for (const [name, content] of [
  ["base.css", css],
  ["helpers.html", helpers],
  ["lucide.html", lucide],
] as const) {
  const file = Bun.file(resolve(skillAssets, name));
  if (check) {
    if (!(await file.exists()) || (await file.text()) !== content) {
      throw new Error("Regenerate visualization skill assets");
    }
  } else if (!(await file.exists()) || (await file.text()) !== content) {
    await Bun.write(file, content);
  }
}
