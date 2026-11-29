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

/** Pages with more inline script than this are not checked. */
export const SITE_PAGE_SCRIPT_CHECK_MAX_CHARS = 2 * 1024 * 1024;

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

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const COMMENT = /<!--[\s\S]*?-->/g;

type InlineScript = { index: number; code: string; module: boolean };

function inlineScripts(html: string): InlineScript[] {
  const out: InlineScript[] = [];
  let index = 0;
  for (const match of html.replace(COMMENT, "").matchAll(SCRIPT)) {
    const attrs = match[1] ?? "";
    const code = match[2] ?? "";
    index += 1;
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
  const scripts = inlineScripts(html);
  if (scripts.reduce((sum, s) => sum + s.code.length, 0) > SITE_PAGE_SCRIPT_CHECK_MAX_CHARS)
    return [];
  const warnings: SitePageScriptWarning[] = [];
  const classic: InlineScript[] = [];
  for (const script of scripts) {
    const where = `Inline script ${script.index} on the page`;
    // A module is checked like a script for syntax only; its names are its own.
    const error = compileError(script.module ? `(async () => {\n${script.code}\n})` : script.code);
    if (error && !(script.module && /\b(import|export)\b/.test(error))) {
      warnings.push(warning(`${where} has a syntax error, so none of it runs: ${error}`));
      continue;
    }
    if (script.module) continue;
    // Appending `var <name>` turns a top-level lexical declaration of that
    // name into a compile error, without running anything.
    const clashes = SITE_PAGE_RESERVED_GLOBALS.filter((name) =>
      compileError(`${script.code}\n;var ${name};`),
    );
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
  // name again fails as a whole.
  for (let i = 1; i < classic.length; i++) {
    const error = compileError(
      classic
        .slice(0, i + 1)
        .map((s) => s.code)
        .join("\n;\n"),
    );
    if (error && /declare|already/i.test(error)) {
      warnings.push(
        warning(
          `Inline script ${classic[i]!.index} on the page declares a name an earlier script already declared, so none of it runs: ${error}`,
        ),
      );
      break;
    }
  }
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
