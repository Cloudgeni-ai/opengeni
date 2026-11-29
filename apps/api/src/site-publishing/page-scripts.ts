import { Script } from "node:vm";

/**
 * Inline scripts of a published Site page that will throw before they run,
 * which usually leaves the page blank: a syntax error, a top-level
 * `const`/`let`/`class` named like a browser global the page can't redeclare
 * (`const top = …`), or a name a later script declares again. A warning for
 * the agent that published it, never a refusal.
 *
 * The scripts are only compiled (node:vm `Script`), never run.
 */

export type SitePageScriptWarning = {
  code: "script_error";
  message: string;
  suggestion: string;
};

/** Pages larger than this are not checked. */
export const SITE_PAGE_SCRIPT_CHECK_MAX_CHARS = 2 * 1024 * 1024;
/** Only the first this many inline scripts are checked. */
export const SITE_PAGE_SCRIPT_CHECK_MAX_SCRIPTS = 50;
/** The check stops starting new compiles after this long. */
export const SITE_PAGE_SCRIPT_CHECK_BUDGET_MS = 250;

/**
 * Globals a browser page can't redeclare with `const`, `let` or `class` at
 * the top level of a classic script: the script fails with "Identifier
 * 'top' has already been declared" and none of it runs.
 */
export const SITE_PAGE_RESERVED_GLOBALS = [
  "top",
  "window",
  "document",
  "location",
  "undefined",
  "NaN",
  "Infinity",
] as const;

type InlineScript = { index: number; code: string; module: boolean };

const TAG_END = /[\s/>]/;

/** True when `lower` has the tag `<name` at `at`, followed by a tag boundary. */
function tagAt(lower: string, at: number, name: string): boolean {
  return lower.startsWith(name, at + 1) && TAG_END.test(lower.charAt(at + 1 + name.length));
}

/**
 * The page's script elements, found with one linear scan: HTML comments and
 * `<template>` contents are skipped (their scripts never run), and a
 * script's text runs to its `</script`, as in the browser.
 */
function inlineScripts(html: string): InlineScript[] {
  // ASCII-only lowercasing keeps every offset the same as in `html`.
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const out: InlineScript[] = [];
  let index = 0;
  let at = lower.indexOf("<");
  while (at !== -1 && out.length < SITE_PAGE_SCRIPT_CHECK_MAX_SCRIPTS) {
    if (lower.startsWith("<!--", at)) {
      const end = lower.indexOf("-->", at + 4);
      if (end === -1) break;
      at = lower.indexOf("<", end + 3);
      continue;
    }
    if (tagAt(lower, at, "template")) {
      const end = lower.indexOf("</template", at + 9);
      if (end === -1) break;
      at = lower.indexOf("<", end + 10);
      continue;
    }
    if (!tagAt(lower, at, "script")) {
      at = lower.indexOf("<", at + 1);
      continue;
    }
    const open = lower.indexOf(">", at + 7);
    if (open === -1) break;
    const close = lower.indexOf("</script", open + 1);
    if (close === -1) break;
    const attrs = html.slice(at + 7, open);
    const code = html.slice(open + 1, close);
    index += 1;
    at = lower.indexOf("<", close + 8);
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    const module = type === "module";
    // Only JavaScript runs: skip JSON data blocks, templates and the like.
    if (type && !module && !/^(text|application)\/(java|ecma)script$/.test(type)) continue;
    if (code.trim()) out.push({ index, code, module });
  }
  return out;
}

function compileError(code: string): string | null {
  try {
    // Compiling is the check; the compiled script is dropped unrun.
    const compiled = new Script(code);
    void compiled;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const SUGGESTION =
  "Fix the script and publish again: rename a top-level const, let or class that clashes with a browser global (top, window, document, location) or with a name another script on the page already declares, or wrap the script in a block or function so its names stay local. Then open the app to check it draws.";

function warning(message: string): SitePageScriptWarning {
  return { code: "script_error", message, suggestion: SUGGESTION };
}

/** The warnings for a page's inline scripts (empty when they all compile). */
export function sitePageScriptWarnings(html: string): SitePageScriptWarning[] {
  if (html.length > SITE_PAGE_SCRIPT_CHECK_MAX_CHARS) return [];
  const scripts = inlineScripts(html);
  const deadline = performance.now() + SITE_PAGE_SCRIPT_CHECK_BUDGET_MS;
  const inBudget = () => performance.now() < deadline;
  const warnings: SitePageScriptWarning[] = [];
  const classic: InlineScript[] = [];
  for (const script of scripts) {
    if (!inBudget()) return warnings;
    const where = `Inline script ${script.index} on the page`;
    // A module is checked like a script for syntax only; its names are its own.
    const error = compileError(script.module ? `(async () => {\n${script.code}\n})` : script.code);
    if (error && !(script.module && /\b(import|export)\b/.test(error))) {
      warnings.push(warning(`${where} has a syntax error, so none of it runs: ${error}`));
      continue;
    }
    if (script.module) continue;
    if (!inBudget()) return warnings;
    // Appending `var <name>` turns a top-level lexical declaration of that
    // name into a compile error, without running anything. One compile finds
    // whether any clash; only then is each name checked.
    const allNames = SITE_PAGE_RESERVED_GLOBALS.map((name) => `var ${name};`).join("");
    const clashes = compileError(`${script.code}\n;${allNames}`)
      ? SITE_PAGE_RESERVED_GLOBALS.filter((name) => compileError(`${script.code}\n;var ${name};`))
      : [];
    if (clashes.length) {
      warnings.push(
        warning(
          `${where} declares ${clashes.map((n) => `\`${n}\``).join(", ")} at its top level, which the browser already defines, so it stops with "Identifier '${clashes[0]}' has already been declared" and none of it runs.`,
        ),
      );
      continue;
    }
    classic.push(script);
  }
  // Classic scripts share one global scope: a later script that declares a
  // name again fails as a whole. One compile of all of them finds whether one
  // does; a binary search over prefixes then finds the first such script.
  const joined = (count: number) =>
    classic
      .slice(0, count)
      .map((s) => s.code)
      .join("\n;\n");
  const redeclared = (error: string | null) => error !== null && /declare|already/i.test(error);
  if (classic.length < 2 || !inBudget()) return warnings;
  const allError = compileError(joined(classic.length));
  if (allError === null || !redeclared(allError)) return warnings;
  let ok = 1;
  let bad = classic.length;
  let error = allError;
  while (bad - ok > 1 && inBudget()) {
    const mid = (ok + bad) >> 1;
    const midError = compileError(joined(mid));
    if (midError !== null && redeclared(midError)) {
      bad = mid;
      error = midError;
    } else ok = mid;
  }
  const where = bad - ok > 1 ? "A later inline script" : `Inline script ${classic[bad - 1]!.index}`;
  warnings.push(
    warning(
      `${where} on the page declares a name an earlier script already declared, so none of it runs: ${error}`,
    ),
  );
  return warnings;
}

/**
 * A publish result with the page's script warnings added to any it already
 * has. `html` null (not readable) leaves the result as it is; so does a check
 * that fails, since a warning must never cost the publish.
 */
export function withSitePageScriptWarnings<T extends { warnings?: unknown[] }>(
  result: T,
  html: string | null,
): T {
  if (html === null) return result;
  let found: SitePageScriptWarning[];
  try {
    found = sitePageScriptWarnings(html);
  } catch {
    return result;
  }
  return found.length > 0
    ? ({ ...result, warnings: [...(result.warnings ?? []), ...found] } as T)
    : result;
}
