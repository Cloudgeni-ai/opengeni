import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SITE_UI_CSS } from "./site-ui";
import { lintSiteStyles } from "./site-ui-qa";

const galleryDir = join(import.meta.dir, "../test/site-ui-gallery");

describe("site style lint", () => {
  test("the Site UI kit uses only the type and spacing scale", () => {
    expect(lintSiteStyles(SITE_UI_CSS)).toEqual([]);
  });

  test("flags tiny, off-scale fonts and off-grid spacing", () => {
    const findings = lintSiteStyles(
      '<style>.a{font-size:10px;padding:6px 10px}.b{font-size:1.375rem;gap:3px}</style><p style="margin:0 14px">x</p>',
    );
    expect(findings.map((finding) => finding.rule).sort()).toEqual([
      "font-size-off-scale",
      "font-size-too-small",
      "spacing-off-scale",
      "spacing-off-scale",
      "spacing-off-scale",
    ]);
  });

  test("accepts scale tokens, rem steps, zero and functions", () => {
    expect(
      lintSiteStyles(
        ".a{font-size:var(--og-text-sm);padding:0 12px;margin:1rem auto;gap:calc(var(--x) * 2);padding:max(16px, 2vw) 5%}",
      ),
    ).toEqual([]);
  });

  test("checks the plain lengths beside auto and functions", () => {
    expect(
      lintSiteStyles(".a{margin:14px auto}.b{padding:var(--og-pad, 8px) 10px}").map(
        (finding) => finding.declaration,
      ),
    ).toEqual(["margin: 14px auto", "padding: var(--og-pad, 8px) 10px"]);
  });

  test("gallery fixtures never use text below 12px", () => {
    for (const file of readdirSync(galleryDir).filter((name) => name.endsWith(".html"))) {
      const findings = lintSiteStyles(readFileSync(join(galleryDir, file), "utf8"));
      expect({ file, findings: findings.filter((f) => f.rule === "font-size-too-small") }).toEqual({
        file,
        findings: [],
      });
    }
  });
});
