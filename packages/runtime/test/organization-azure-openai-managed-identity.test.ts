import { test } from "bun:test";
import { join } from "node:path";
import { runTestFileInFreshProcess } from "@opengeni/testing/process";

test("an organization connection signs in with the host's managed identity through the real client", async () => {
  // Microsoft's managed identity client keeps process-wide state, so these
  // tests run in a process of their own.
  const { passed, output } = await runTestFileInFreshProcess(
    join(import.meta.dir, "organization-azure-openai-managed-identity.msal.ts"),
  );
  if (!passed) throw new Error(output);
}, 90_000);
