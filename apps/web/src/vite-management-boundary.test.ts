import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseSync } from "oxc-parser";

describe("web management chunk boundary", () => {
  test("splits mixed-consumer form primitives without merging management helpers into sessions", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "workspace-form-primitives",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    expect(group?.[0]).toContain("entriesAware: true");
    expect(group?.[0]).toContain("entriesAwareMergeThreshold: 4 * 1024");
    const formTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) => `/repo/${relative}`.replaceAll("/", separator);
      for (const module of [
        "packages/react/src/ui/dialog.tsx",
        "packages/react/src/ui/textarea.tsx",
        "apps/web/src/components/settings/organization-workspace-administration.tsx",
      ]) {
        expect(formTest.test(moduleId(module))).toBe(true);
      }
      for (const module of [
        "packages/react/src/app/routes/session.tsx",
        "apps/web/src/routes/workspace-settings.tsx",
        "apps/web/src/components/organization-api-keys-section.tsx",
      ]) {
        expect(formTest.test(moduleId(module))).toBe(false);
      }
    }
    const members = config.match(/name: "workspace-members",[\s\S]*?priority: (\d+),/u);
    expect(members?.[0]).toContain("entriesAware: true");
    expect(members?.[0]).toContain("entriesAwareMergeThreshold: 24 * 1024");
    expect(Number(group?.[1])).toBeGreaterThan(Number(members?.[1]));
  });

  test("keeps organization API-key setup behind the existing lazy settings group", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "settings-pages",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const settingsTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) =>
        path.posix.join("/repo/apps/web/src", relative).replaceAll("/", separator);
      for (const module of [
        "components/organization-api-keys-section.tsx",
        "routes/workspace-api-keys.tsx",
        "lib/api-key-presets.ts",
      ]) {
        expect(settingsTest.test(moduleId(module))).toBe(true);
      }
      for (const module of [
        "../../../packages/react/src/app/routes/session.tsx",
        "context.tsx",
        "../../../packages/react/src/app/lib/permissions.tsx",
      ]) {
        expect(settingsTest.test(moduleId(module))).toBe(false);
      }
    }
    const sessionPriority = config.match(/name: "session",[\s\S]*?priority: (\d+),/u)?.[1];
    expect(Number(group?.[1])).toBeGreaterThan(Number(sessionPriority));
    // The status label the Console's API keys page reads has its own small
    // group, so that page does not download the settings pages.
    const status = config.match(/name: "api-key-status",[\s\S]*?priority: (\d+),/u);
    const statusTest = new RegExp(status?.[0].match(/test: \/(.+)\/,/u)?.[1] ?? "$^");
    expect(statusTest.test("/repo/apps/web/src/lib/api-key-status.ts")).toBe(true);
    expect(Number(status?.[1])).toBeGreaterThan(Number(sessionPriority));

    const source = await readFile(new URL("./routes/org-settings.tsx", import.meta.url), "utf8");
    const { program, errors } = parseSync("org-settings.tsx", source);
    expect(errors).toEqual([]);
    const imports = program.body
      .filter((node) => node.type === "ImportDeclaration")
      .map((node) => node.source.value);
    expect(imports).not.toContain("@/components/organization-api-keys-section");
    expect(source).toContain('import("@/components/organization-api-keys-section")');
  });

  test("keeps lazy payment and identity glyphs separate from settings and shared session chunks", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "payment-identity-glyphs",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    expect(group?.[0]).not.toContain("entriesAware");
    const glyphTest = new RegExp(pattern!);
    const settingsGroup = config.match(/name: "settings-pages",[\s\S]*?priority: (\d+),/u);
    const settingsPattern = settingsGroup?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(settingsPattern).toBeDefined();
    const settingsTest = new RegExp(settingsPattern!);
    const sharedGroup = config.match(/name: "barrel-shared-helpers",[\s\S]*?priority: (\d+),/u);
    const sharedPattern = sharedGroup?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(sharedPattern).toBeDefined();
    const sharedTest = new RegExp(sharedPattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) => `/repo/${relative}`.replaceAll("/", separator);
      const iconId = (icon: string) =>
        moduleId(`node_modules/lucide-react/dist/esm/icons/${icon}.mjs`);
      for (const icon of ["credit-card", "fingerprint-pattern"]) {
        expect(glyphTest.test(iconId(icon))).toBe(true);
        expect(settingsTest.test(iconId(icon))).toBe(false);
        expect(sharedTest.test(iconId(icon))).toBe(false);
      }
      for (const icon of ["plus", "code-xml", "menu", "gauge"]) {
        expect(glyphTest.test(iconId(icon))).toBe(false);
      }
      expect(sharedTest.test(iconId("plus"))).toBe(true);
      for (const module of [
        "packages/react/src/app/routes/session.tsx",
        "packages/react/src/app/routes/sessions-index.tsx",
        "packages/react/src/app/components/credit-required-prompt.tsx",
        "apps/web/src/components/settings/settings-frame.tsx",
        "apps/web/src/components/organization-api-keys-section.tsx",
        "node_modules/lucide-react/dist/esm/createLucideIcon.mjs",
      ]) {
        expect(glyphTest.test(moduleId(module))).toBe(false);
      }
    }
    for (const routeGroup of ["session", "workspace-members", "workspace-settings"]) {
      const priority = config.match(
        new RegExp(`name: "${routeGroup}",[\\s\\S]*?priority: (\\d+),`, "u"),
      )?.[1];
      expect(Number(group?.[1])).toBeGreaterThan(Number(priority));
    }
  });

  test("keeps revision and diff UI behind the existing lazy management group", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "management-ui-primitives",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const managementTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) =>
        path.posix.join("/repo/apps/web/src", relative).replaceAll("/", separator);
      for (const module of ["diff-view", "error-message"]) {
        expect(managementTest.test(moduleId(`components/ui/${module}.tsx`))).toBe(true);
      }
      for (const module of [
        "../../../packages/react/src/app/routes/session.tsx",
        "../../../packages/react/src/app/components/rail/session-header.tsx",
        "../../../packages/react/src/app/components/common.tsx",
      ]) {
        expect(managementTest.test(moduleId(module))).toBe(false);
      }
    }
    for (const routeGroup of ["session", "workspace-members", "workspace-settings"]) {
      const priority = config.match(
        new RegExp(`name: "${routeGroup}",[\\s\\S]*?priority: (\\d+),`, "u"),
      )?.[1];
      expect(Number(group?.[1])).toBeGreaterThan(Number(priority));
    }
  });

  test("keeps management-only UI out of the form controls a chat loads", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const chunk = (name: string) => {
      const group = config.match(new RegExp(`name: "${name}",[\\s\\S]*?priority: (\\d+),`, "u"));
      const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
      expect(pattern).toBeDefined();
      return { priority: Number(group?.[1]), test: new RegExp(pattern!) };
    };
    const lazy = {
      "management-access-ui": ["access-list", "revision-history", "role-select"],
      "management-page-ui": [
        "content-layout",
        "destructive-confirm",
        "disclosure",
        "flush-form-page",
        "secret-field",
        "settings-nav",
      ],
    };
    const primitives = chunk("management-ui-primitives");
    for (const [name, modules] of Object.entries(lazy)) {
      const group = chunk(name);
      for (const separator of ["/", "\\"]) {
        for (const module of modules) {
          const id = `/repo/packages/react/src/ui/${module}.tsx`.replaceAll("/", separator);
          expect(group.test.test(id)).toBe(true);
          expect(primitives.test.test(id)).toBe(false);
        }
      }
      for (const routeGroup of ["session", "workspace-members", "workspace-settings"]) {
        expect(group.priority).toBeGreaterThan(chunk(routeGroup).priority);
      }
    }
  });

  test("keeps shared scheduling and usage glyphs out of management entry-aware chunks", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "barrel-shared-helpers",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const primitiveTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) => `/repo/${relative}`.replaceAll("/", separator);
      for (const icon of ["calendar-clock", "gauge", "zap"]) {
        expect(
          primitiveTest.test(moduleId(`node_modules/lucide-react/dist/esm/icons/${icon}.mjs`)),
        ).toBe(true);
      }
      for (const module of [
        "apps/web/src/components/ui/diff-view.tsx",
        "apps/web/src/components/ui/revision-history.tsx",
        "apps/web/src/components/ui/error-message.tsx",
        // The Console draws these glyphs too and must not load the chat's model code for them.
        "packages/react/src/model-policy.ts",
        "packages/react/src/app/components/rail/rail-context.tsx",
        "packages/react/src/hooks/use-machines.ts",
      ]) {
        expect(primitiveTest.test(moduleId(module))).toBe(false);
      }
    }
    const sessionPriority = config.match(/name: "session",[\s\S]*?priority: (\d+),/u)?.[1];
    expect(Number(group?.[1])).toBeGreaterThan(Number(sessionPriority));
  });

  test("keeps agent defaults and usage pages as separate lazy settings entries", async () => {
    const source = await readFile(
      new URL("./routes/workspace-settings.tsx", import.meta.url),
      "utf8",
    );
    const { program, errors } = parseSync("workspace-settings.tsx", source);
    expect(errors).toEqual([]);
    const imports = program.body
      .filter((node) => node.type === "ImportDeclaration")
      .map((node) => node.source.value);
    const declarations = program.body.flatMap((node) =>
      node.type === "VariableDeclaration" ? node.declarations : [],
    );
    for (const [name, module] of [
      ["LazySessionDefaultsPage", "@/components/settings/session-defaults-page"],
      ["LazyWorkspaceUsagePage", "@/components/usage/workspace-usage-page"],
    ]) {
      expect(imports).not.toContain(module);
      const declaration = declarations.find(
        (node) => node.id.type === "Identifier" && node.id.name === name,
      );
      expect(declaration?.init).toMatchObject({
        type: "CallExpression",
        callee: { type: "Identifier", name: "lazy" },
      });
      expect(source.slice(declaration?.start ?? 0, declaration?.end ?? 0)).toContain(
        `import("${module}")`,
      );
    }
  });

  test("keeps the shared subscription account display out of the lazy settings pages", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = (name: string) => {
      const match = config.match(new RegExp(`name: "${name}",[\\s\\S]*?priority: (\\d+),`, "u"));
      const pattern = match?.[0].match(/test: \/(.+)\/,/u)?.[1];
      expect(pattern).toBeDefined();
      expect(match?.[0]).toContain("includeDependenciesRecursively: false");
      return { test: new RegExp(pattern!), priority: Number(match?.[1]) };
    };
    const display = group("subscription-account-display");
    const settings = group("settings-pages");
    // The chat header's account menu draws these; the settings group would
    // otherwise claim them and load the management surface with every chat.
    expect(display.priority).toBeGreaterThan(settings.priority);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) => `/repo/${relative}`.replaceAll("/", separator);
      for (const module of [
        "packages/react/src/app/components/models/subscription-usage.tsx",
        "packages/react/src/app/lib/subscription-accounts.tsx",
      ]) {
        expect(display.test.test(moduleId(module))).toBe(true);
      }
      // It lives beside the settings-only models pages, so both groups match it.
      expect(
        settings.test.test(
          moduleId("packages/react/src/app/components/models/subscription-usage.tsx"),
        ),
      ).toBe(true);
      for (const module of [
        "packages/react/src/app/components/models/models-ui.tsx",
        "packages/react/src/app/components/session/subscription-account-menu.tsx",
      ]) {
        expect(display.test.test(moduleId(module))).toBe(false);
      }
    }
  });
});
