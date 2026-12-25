import { describe, expect, test } from "bun:test";
import {
  OPENGENI_CLI_PACKAGE_NAME,
  PUBLISHED_DEP_FIELDS,
  isBestEffortPublication,
  isPublishedPackageName,
  npmTarballStem,
  publishableWorkspacePackages,
  publishedPackageOfSpecifier,
  releaseContractPackages,
} from "./publishable-workspaces";

describe("published package names", () => {
  test("admit the @opengeni scope and only the exact unscoped opengeni CLI", () => {
    for (const name of ["@opengeni/sdk", "@opengeni/vaults-keeper", OPENGENI_CLI_PACKAGE_NAME]) {
      expect(isPublishedPackageName(name)).toBe(true);
    }
    for (const name of [
      "opengeni-web",
      "opengeni2",
      "react",
      "@opengeni/",
      "@opengeni/Sdk",
      "@opengeni/a_b",
      "@opengeni/a.b",
      "@opengeni/-sdk",
      "@opengeni/sdk/artifacts",
      "@other/opengeni",
      "opengeni/sub",
      "",
      undefined,
      42,
    ]) {
      expect(isPublishedPackageName(name)).toBe(false);
    }
  });

  test("map module specifiers to their published package", () => {
    expect(publishedPackageOfSpecifier("@opengeni/sdk")).toBe("@opengeni/sdk");
    expect(publishedPackageOfSpecifier("@opengeni/sdk/artifacts")).toBe("@opengeni/sdk");
    expect(publishedPackageOfSpecifier("opengeni")).toBe("opengeni");
    expect(publishedPackageOfSpecifier("opengeni/package.json")).toBe("opengeni");
    for (const specifier of ["opengeni-web", "react", "./opengeni", "node:fs"]) {
      expect(publishedPackageOfSpecifier(specifier)).toBeNull();
    }
  });

  test("name npm tarballs without their scope", () => {
    expect(npmTarballStem("@opengeni/sdk")).toBe("sdk");
    expect(npmTarballStem("opengeni")).toBe("opengeni");
  });

  test("the publishable workspace set includes the opengeni CLI package", () => {
    const cli = publishableWorkspacePackages().find(
      (pkg) => pkg.name === OPENGENI_CLI_PACKAGE_NAME,
    );
    expect(cli?.dir).toBe("packages/cli");
    expect(publishableWorkspacePackages().map((pkg) => pkg.name)).not.toContain("opengeni-web");
  });

  test("the release contract is the publishable set without the best-effort CLI", () => {
    expect(isBestEffortPublication(OPENGENI_CLI_PACKAGE_NAME)).toBe(true);
    expect(isBestEffortPublication("@opengeni/sdk")).toBe(false);
    const contract = releaseContractPackages().map((pkg) => pkg.name);
    expect(contract).not.toContain(OPENGENI_CLI_PACKAGE_NAME);
    expect(contract).toContain("@opengeni/sdk");
    expect(contract).toEqual(
      publishableWorkspacePackages()
        .map((pkg) => pkg.name)
        .filter((name) => name !== OPENGENI_CLI_PACKAGE_NAME),
    );
  });

  test("published packages keep accepting the zod version customers already use", () => {
    // A customer combines our schemas with their own zod, which only works while
    // both resolve to one copy. A range that leaves out their version installs a
    // second copy, so their z.toJSONSchema and type checks fail on our schemas.
    // Security fixes go in our lockfile; raising this minimum is a breaking change.
    const oldestSupportedZod = "4.2.1";
    const ranges = publishableWorkspacePackages().flatMap((pkg) =>
      PUBLISHED_DEP_FIELDS.flatMap((field) => {
        const range = pkg.packageJson[field]?.zod;
        return range === undefined ? [] : [{ name: pkg.name, range }];
      }),
    );
    expect(ranges.map(({ name }) => name)).toContain("@opengeni/contracts");
    expect(
      ranges
        .filter(({ range }) => !Bun.semver.satisfies(oldestSupportedZod, range))
        .map(({ name }) => name),
      // The runtime pins one exact zod and brings its own copy.
    ).toEqual(["@opengeni/runtime"]);
  });
});
