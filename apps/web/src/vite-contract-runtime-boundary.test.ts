import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseSync } from "oxc-parser";

describe("web contract runtime chunk boundary", () => {
  test("initializes permission groups before shared organization access fields", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "settings-pages",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const settingsTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) =>
        path.posix.join("/repo/apps/web/src", relative).replaceAll("/", separator);
      for (const relative of [
        "lib/api-key-presets.ts",
        "lib/organization-access.ts",
        "components/organization-access/organization-access-fields.tsx",
        "components/organization-api-keys-section.tsx",
      ]) {
        expect(settingsTest.test(moduleId(relative))).toBe(true);
      }
      for (const relative of [
        "context.tsx",
        "../../../packages/react/src/app/lib/permissions.tsx",
        "routes/connect-agent.tsx",
        "components/organization-access/mcp-consent-page.tsx",
        "components/organization-access/connected-agents.tsx",
      ]) {
        expect(settingsTest.test(moduleId(relative))).toBe(false);
      }
    }
    const membersPriority = config.match(
      /name: "workspace-members",[\s\S]*?priority: (\d+),/u,
    )?.[1];
    expect(Number(group?.[1])).toBeGreaterThan(Number(membersPriority));

    // The Console's API keys page reads only the status label, so it has its
    // own group. It stays a dependency-free leaf, so it cannot join a cycle.
    const statusGroup = config.match(/name: "api-key-status",[\s\S]*?priority: (\d+),/u);
    const statusPattern = statusGroup?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(statusPattern).toBeDefined();
    expect(statusGroup?.[0]).toContain("includeDependenciesRecursively: false");
    expect(Number(statusGroup?.[1])).toBeGreaterThan(Number(membersPriority));
    const statusTest = new RegExp(statusPattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) =>
        path.posix.join("/repo/apps/web/src", relative).replaceAll("/", separator);
      expect(statusTest.test(moduleId("lib/api-key-status.ts"))).toBe(true);
      expect(settingsTest.test(moduleId("lib/api-key-status.ts"))).toBe(false);
    }
    const status = parseSync(
      "api-key-status.ts",
      await readFile(new URL("./lib/api-key-status.ts", import.meta.url), "utf8"),
    );
    expect(
      status.program.body.some(
        (node) => node.type === "ImportDeclaration" && node.importKind !== "type",
      ),
    ).toBe(false);
  });

  test("initializes Permission before eager organization-access consumers", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "zod-runtime",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const runtimeTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) => `/repo/${relative}`.replaceAll("/", separator);
      for (const relative of [
        "node_modules/zod/v4/core/index.js",
        "node_modules/.bun/zod@4.4.3/node_modules/zod/v4/core/index.js",
        "packages/contracts/src/define-schema.ts",
        "packages/contracts/src/skills.ts",
        "packages/contracts/src/permissions.ts",
      ]) {
        expect(runtimeTest.test(moduleId(relative))).toBe(true);
      }
      for (const relative of [
        "packages/contracts/src/index.ts",
        "packages/contracts/src/organization-access.ts",
        "packages/contracts/src/external-identities.ts",
        "packages/react/src/app/lib/permissions.tsx",
        "apps/web/src/routes/workspace-members-section.tsx",
      ]) {
        expect(runtimeTest.test(moduleId(relative))).toBe(false);
      }
    }
    const membersPriority = config.match(
      /name: "workspace-members",[\s\S]*?priority: (\d+),/u,
    )?.[1];
    expect(Number(group?.[1])).toBeGreaterThan(Number(membersPriority));

    // This eager enum must not import the barrel or its consumers back.
    const source = await readFile(
      new URL("../../../packages/contracts/src/permissions.ts", import.meta.url),
      "utf8",
    );
    const { program, errors } = parseSync("permissions.ts", source);
    expect(errors).toEqual([]);
    const imports = program.body.flatMap((node) =>
      node.type === "ImportDeclaration" && node.importKind !== "type" ? [node.source.value] : [],
    );
    // `define-schema` (#4323) is a dependency-free leaf, so it cannot import them back.
    expect(imports).toEqual(["./define-schema", "zod"]);
    const leaf = parseSync(
      "define-schema.ts",
      await readFile(
        new URL("../../../packages/contracts/src/define-schema.ts", import.meta.url),
        "utf8",
      ),
    );
    expect(leaf.program.body.some((node) => node.type === "ImportDeclaration")).toBe(false);
  });

  test("keeps the Site HTTP contracts out of the root providers' merged chunk", async () => {
    const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
    const group = config.match(/name: "site-http-contracts",[\s\S]*?priority: (\d+),/u);
    const pattern = group?.[0].match(/test: \/(.+)\/,/u)?.[1];
    expect(pattern).toBeDefined();
    expect(group?.[0]).toContain("includeDependenciesRecursively: false");
    const membersPriority = config.match(
      /name: "workspace-members",[\s\S]*?priority: (\d+),/u,
    )?.[1];
    expect(Number(group?.[1])).toBeGreaterThan(Number(membersPriority));
    const siteHttpTest = new RegExp(pattern!);
    for (const separator of ["/", "\\"]) {
      const moduleId = (relative: string) =>
        path.posix.join("/repo/packages", relative).replaceAll("/", separator);
      for (const relative of [
        "contracts/src/site-session-http.ts",
        "contracts/src/site-operations.ts",
      ]) {
        expect(siteHttpTest.test(moduleId(relative))).toBe(true);
      }
      for (const relative of [
        "contracts/src/site-publishing.ts",
        "contracts/src/app-assets.ts",
        "react/src/app/lib/site-tool-consent.tsx",
      ]) {
        expect(siteHttpTest.test(moduleId(relative))).toBe(false);
      }
    }
  });
});
