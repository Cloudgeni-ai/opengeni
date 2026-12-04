import { AppTemplate, parseAppPackage } from "@opengeni/contracts";

import workSummary from "./work-summary.app.json";

/**
 * Ready-made apps people preview and add on the Apps page. Each is a
 * content file: an app package (docs/app-packages.md)
 * with a name, a line about it and its team, and its own package id and
 * version: raising the version offers the update to every app installed
 * from it. Adding one installs the package as a new app (with any Skills
 * and automations it carries) and opens it. These use only Site Data, so
 * they work right away; tool-backed ones (a GitHub or Linear board) come
 * later. Only apps worth using over a team's own tools ship: generic issue,
 * incident, feedback or decision logs were removed, and copies already
 * added keep working as ordinary apps.
 */
const APP_TEMPLATE_FILES: readonly unknown[] = [workSummary];

let parsed: readonly AppTemplate[] | undefined;

/** Every ready-made app, in listing order. A malformed file is skipped. */
export function appTemplates(): readonly AppTemplate[] {
  parsed ??= APP_TEMPLATE_FILES.flatMap((file) => {
    const template = AppTemplate.safeParse(file);
    if (!template.success) {
      console.warn("app template skipped", { issues: template.error.issues.slice(0, 3) });
      return [];
    }
    let problems: unknown[];
    try {
      problems = parseAppPackage(template.data.package).problems;
    } catch (error) {
      problems = [error instanceof Error ? error.message : String(error)];
    }
    if (problems.length > 0) {
      console.warn("app template skipped", { key: template.data.key, problems });
      return [];
    }
    return [template.data];
  });
  return parsed;
}
