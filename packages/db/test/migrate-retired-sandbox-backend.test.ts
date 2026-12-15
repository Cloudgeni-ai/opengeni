import { afterEach, describe, expect, test } from "bun:test";
import { runMigrateCli } from "../src/migrate";

// OpenSandbox was removed. The migration hook is the live check for installs
// whose Helm render could not read their Secrets: it must stop before any
// database change, not after the migrations ran.
describe("migrations on a deployment that still selects OpenSandbox", () => {
  const saved = {
    backend: process.env.OPENGENI_SANDBOX_BACKEND,
    database: process.env.OPENGENI_DATABASE_URL,
  };
  afterEach(() => {
    for (const [key, value] of [
      ["OPENGENI_SANDBOX_BACKEND", saved.backend],
      ["OPENGENI_DATABASE_URL", saved.database],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("stop before connecting to the database, with the switch", async () => {
    process.env.OPENGENI_SANDBOX_BACKEND = " OpenSandbox ";
    // Unroutable: reaching the database would fail differently.
    process.env.OPENGENI_DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
    const error = await runMigrateCli().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("OpenSandbox was removed in this version");
    expect((error as Error).message).toContain("/dev/kvm");
  });
});
