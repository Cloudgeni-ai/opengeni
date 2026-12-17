import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliPublishReceipt } from "./npm-latest-guard";
import {
  isDefinitiveRefusal,
  isVersionConflict,
  markPrivate,
  NpmPublishError,
  publishUnscopedFirst,
  registryIntegrity,
  type UnscopedPublisher,
} from "./publish-unscoped-first";
import { repoRoot } from "./publishable-workspaces";

type Recorder = UnscopedPublisher & {
  publishes: { directory: string; tag: string }[];
  excluded: string[];
  warnings: string[];
  receipts: CliPublishReceipt[];
  integrityReads: number;
};

const LOCAL_INTEGRITY = "sha512-local";

function publisher(
  packages: { name: string; version: string; dir: string }[],
  published: boolean,
  latest: string | null = null,
): Recorder {
  const recorder: Recorder = {
    publishes: [],
    excluded: [],
    warnings: [],
    receipts: [],
    integrityReads: 0,
    packages: () => packages,
    published: () => published,
    latest: async () => latest,
    publish: (directory, tag) => {
      recorder.publishes.push({ directory, tag });
    },
    localIntegrity: () => LOCAL_INTEGRITY,
    registryIntegrity: async () => {
      recorder.integrityReads += 1;
      return null;
    },
    exclude: (directory) => {
      recorder.excluded.push(directory);
    },
    record: (receipt) => {
      recorder.receipts.push(receipt);
    },
    log: () => {},
    warn: (message) => {
      recorder.warnings.push(message);
    },
  };
  return recorder;
}

const conflict = () =>
  new NpmPublishError(
    "npm publish exited 1",
    "npm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/opengeni - " +
      "Cannot publish over previously staged version 6.30.2.",
  );

const cli = { name: "opengeni", version: "6.30.2", dir: "packages/cli" };
const sdk = { name: "@opengeni/sdk", version: "6.30.2", dir: "packages/sdk" };
const cliDirectory = join(repoRoot, "packages/cli");

describe("best-effort unscoped CLI publication", () => {
  test("publishes an unpublished CLI version as latest, then keeps changeset publish off it", async () => {
    const target = publisher([sdk, cli], false);
    expect(await publishUnscopedFirst(target)).toBe("published");
    expect(target.publishes).toEqual([{ directory: cliDirectory, tag: "latest" }]);
    // npm shows a fresh version late; a second attempt by changeset publish
    // would fail with E409 even though the version is already on npm.
    expect(target.excluded).toEqual([cliDirectory]);
    expect(target.warnings).toEqual([]);
  });

  test("skips a published version and a set without the CLI", async () => {
    const published = publisher([sdk, cli], true);
    expect(await publishUnscopedFirst(published)).toBe("already-published");
    expect(published.publishes).toEqual([]);
    expect(published.excluded).toEqual([cliDirectory]);
    const absent = publisher([sdk], false);
    expect(await publishUnscopedFirst(absent)).toBe("absent");
    expect(absent.publishes).toEqual([]);
    expect(absent.excluded).toEqual([]);
  });

  test("never moves latest back: a lower version publishes as backfill", async () => {
    const target = publisher([cli], false, "6.31.0");
    expect(await publishUnscopedFirst(target)).toBe("published");
    expect(target.publishes).toEqual([{ directory: cliDirectory, tag: "backfill" }]);
    const newer = publisher([cli], false, "6.30.1");
    expect(await publishUnscopedFirst(newer)).toBe("published");
    expect(newer.publishes).toEqual([{ directory: cliDirectory, tag: "latest" }]);
  });

  test("E409 for the same version and tarball counts as published", async () => {
    const target = publisher([cli], false);
    target.publish = () => {
      throw conflict();
    };
    target.registryIntegrity = async (name, version) => {
      target.integrityReads += 1;
      expect([name, version]).toEqual(["opengeni", "6.30.2"]);
      return LOCAL_INTEGRITY;
    };
    expect(await publishUnscopedFirst(target)).toBe("already-published");
    expect(target.integrityReads).toBe(1);
    expect(target.excluded).toEqual([cliDirectory]);
    expect(target.warnings).toEqual([]);
  });

  test("E409 is not success when npm lacks the version or serves other bytes", async () => {
    const absent = publisher([cli], false);
    absent.publish = () => {
      throw conflict();
    };
    expect(await publishUnscopedFirst(absent)).toBe("skipped");
    expect(absent.integrityReads).toBe(1);
    expect(absent.warnings[0]).toContain("opengeni@6.30.2 was not published");
    const different = publisher([cli], false);
    different.publish = () => {
      throw conflict();
    };
    different.registryIntegrity = async () => "sha512-other";
    expect(await publishUnscopedFirst(different)).toBe("skipped");
    expect(different.warnings[0]).toContain("opengeni@6.30.2 was not published");
  });

  test("an unrelated publish error is never counted as published", async () => {
    const target = publisher([cli], false);
    target.publish = () => {
      throw new NpmPublishError(
        "npm publish exited 1",
        "npm error code E403\nnpm error 403 Forbidden",
      );
    };
    target.registryIntegrity = async () => LOCAL_INTEGRITY;
    expect(await publishUnscopedFirst(target)).toBe("skipped");
    expect(target.integrityReads).toBe(0);
    expect(target.warnings).toHaveLength(1);
    expect(target.warnings[0]).toContain("was not published: npm publish exited 1");
  });

  test("an unreadable npm latest is a warning, never an unguarded latest publish", async () => {
    const target = publisher([cli], false);
    target.latest = async () => {
      throw new Error("registry unreachable");
    };
    expect(await publishUnscopedFirst(target)).toBe("skipped");
    expect(target.publishes).toEqual([]);
    expect(target.excluded).toEqual([cliDirectory]);
  });

  test("a refused write warns about trusted publishing, excludes the CLI and never throws", async () => {
    const target = publisher([cli], false);
    target.publish = () => {
      throw new Error("npm publish exited 1");
    };
    expect(await publishUnscopedFirst(target)).toBe("skipped");
    expect(target.excluded).toEqual([cliDirectory]);
    expect(target.warnings).toHaveLength(1);
    expect(target.warnings[0]).toContain("opengeni@6.30.2 was not published");
    expect(target.warnings[0]).toContain("trusted publishing");
    expect(target.warnings[0]).toContain('unscoped npm package "opengeni"');
  });

  test("registry and exclusion errors are warnings too", async () => {
    const lookup = publisher([cli], false);
    lookup.published = () => {
      throw new Error("registry unreachable");
    };
    lookup.exclude = () => {
      throw new Error("read-only");
    };
    expect(await publishUnscopedFirst(lookup)).toBe("skipped");
    expect(lookup.warnings).toHaveLength(2);
    expect(lookup.warnings[1]).toContain("Could not exclude opengeni");
    const listing = publisher([cli], false);
    listing.packages = () => {
      throw new Error("bad manifest");
    };
    expect(await publishUnscopedFirst(listing)).toBe("skipped");
  });

  test("records whether this run may have written the CLI, for the settle step", async () => {
    const written = (receipts: CliPublishReceipt[]) => receipts.map((r) => r.mayHaveWritten);
    const fresh = publisher([cli], false);
    await publishUnscopedFirst(fresh);
    expect(fresh.receipts).toEqual([{ name: "opengeni", version: "6.30.2", mayHaveWritten: true }]);
    // A conflict npm does not confirm may be a staged write npm still hides.
    const staged = publisher([cli], false);
    staged.publish = () => {
      throw conflict();
    };
    expect(await publishUnscopedFirst(staged)).toBe("skipped");
    expect(written(staged.receipts)).toEqual([true]);
    // An unknown failure may still have been accepted.
    const unknown = publisher([cli], false);
    unknown.publish = () => {
      throw new NpmPublishError("npm publish exited 1", "npm error code ETIMEDOUT");
    };
    await publishUnscopedFirst(unknown);
    expect(written(unknown.receipts)).toEqual([true]);
    // npm refused the credentials or rights: nothing was written.
    const refused = publisher([cli], false);
    refused.publish = () => {
      throw new NpmPublishError(
        "npm publish exited 1",
        "npm error code E403\nnpm error 403 Forbidden",
      );
    };
    await publishUnscopedFirst(refused);
    expect(written(refused.receipts)).toEqual([false]);
    // Never attempted: latest unreadable, already published, or no CLI at all.
    const unreadable = publisher([cli], false);
    unreadable.latest = async () => {
      throw new Error("registry unreachable");
    };
    await publishUnscopedFirst(unreadable);
    expect(written(unreadable.receipts)).toEqual([false]);
    const existing = publisher([cli], true);
    await publishUnscopedFirst(existing);
    expect(written(existing.receipts)).toEqual([false]);
    const absent = publisher([sdk], false);
    await publishUnscopedFirst(absent);
    expect(absent.receipts).toEqual([{ name: "opengeni", version: null, mayHaveWritten: false }]);
    // A receipt that cannot be written warns; the settle step then requires the CLI.
    const unrecorded = publisher([cli], false);
    unrecorded.record = () => {
      throw new Error("read-only");
    };
    expect(await publishUnscopedFirst(unrecorded)).toBe("published");
    expect(unrecorded.warnings).toEqual(["Could not record the opengeni publication: read-only"]);
  });

  test("only credential and rights refusals are definitive", () => {
    for (const code of ["E401", "E403", "E404", "ENEEDAUTH", "EOTP"]) {
      expect(
        isDefinitiveRefusal(new NpmPublishError("npm publish exited 1", `npm error code ${code}`)),
      ).toBe(true);
    }
    for (const code of ["E409", "E500", "ETIMEDOUT", "ECONNRESET"]) {
      expect(
        isDefinitiveRefusal(new NpmPublishError("npm publish exited 1", `npm error code ${code}`)),
      ).toBe(false);
    }
    expect(isDefinitiveRefusal(new Error("E403"))).toBe(false);
  });

  test("classifies only npm's version-conflict refusals as conflicts", () => {
    expect(isVersionConflict(conflict())).toBe(true);
    expect(
      isVersionConflict(
        new NpmPublishError(
          "npm publish exited 1",
          "npm error code EPUBLISHCONFLICT\nnpm error Cannot publish over previously published version",
        ),
      ),
    ).toBe(true);
    expect(isVersionConflict(new NpmPublishError("npm publish exited 1", "E403 Forbidden"))).toBe(
      false,
    );
    expect(isVersionConflict(new Error("E409 Conflict"))).toBe(false);
  });

  test("reads the registry integrity of the exact version, waiting while npm hides it", async () => {
    const urls: string[] = [];
    let clock = 0;
    const responses = [
      new Response("{}", { status: 404 }),
      Response.json({ name: "opengeni", version: "6.30.2", dist: { integrity: "sha512-x" } }),
    ];
    const integrity = await registryIntegrity("opengeni", "6.30.2", {
      request: async (url) => {
        urls.push(url);
        return responses.shift()!;
      },
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      now: () => clock,
    });
    expect(integrity).toBe("sha512-x");
    expect(urls).toEqual([
      "https://registry.npmjs.org/opengeni/6.30.2?write=true",
      "https://registry.npmjs.org/opengeni/6.30.2?write=true",
    ]);
    clock = 0;
    const missing = await registryIntegrity("opengeni", "6.30.2", {
      request: async () => Response.json({ name: "opengeni", version: "6.30.1", dist: {} }),
      sleep: async (milliseconds) => {
        clock += milliseconds;
      },
      now: () => clock,
      timeoutMs: 30_000,
    });
    expect(missing).toBeNull();
  });

  test("markPrivate makes changeset publish skip the package in the CI checkout", () => {
    const directory = mkdtempSync(join(tmpdir(), "opengeni-cli-private-"));
    try {
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ name: "opengeni", version: "6.30.2" }),
      );
      markPrivate(directory);
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      expect(manifest).toEqual({ name: "opengeni", version: "6.30.2", private: true });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("release scripts run it before the scoped publication and only the contract is strict", () => {
    const script = readFileSync(join(repoRoot, "scripts/release-publish.sh"), "utf8");
    const step = script.indexOf("bun scripts/publish-unscoped-first.ts");
    expect(step).toBeGreaterThan(script.indexOf("bun scripts/rewrite-entry-points.ts"));
    expect(step).toBeLessThan(script.indexOf("bun node_modules/@changesets/cli/bin.js publish"));
    const stable = readFileSync(join(repoRoot, "scripts/publish-stable.ts"), "utf8");
    expect(stable).toContain("topologicallySortedPackages(releaseContractPackages())");
    expect(stable.indexOf("await publishUnscopedFirst();")).toBeGreaterThan(
      stable.indexOf('run("bun", ["scripts/rewrite-entry-points.ts"]);'),
    );
    const canary = readFileSync(join(repoRoot, "scripts/publish-canary.ts"), "utf8");
    expect(canary).toContain("topologicallySortedPackages(releaseContractPackages())");
  });
});
