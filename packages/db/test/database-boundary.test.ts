import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import * as database from "../src/database";
import * as membershipAccess from "../src/workspace-membership-access";
import * as connectionMetadata from "../src/connection-metadata";
import * as root from "../src/index";
import * as creditLedger from "../src/credit-ledger";
import * as billingCustomer from "../src/billing-customer";
import type {
  CreateDbOptions as RootCreateDbOptions,
  Database as RootDatabase,
  DbClient as RootDbClient,
  RlsContext as RootRlsContext,
  RlsStrategy as RootRlsStrategy,
  UserLookup as RootUserLookup,
} from "../src/index";
import type {
  CreateDbOptions as FoundationCreateDbOptions,
  Database as FoundationDatabase,
  DbClient as FoundationDbClient,
  RlsContext as FoundationRlsContext,
  RlsStrategy as FoundationRlsStrategy,
  UserLookup as FoundationUserLookup,
} from "../src/database";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe("database foundation boundary", () => {
  test("every published source subpath has a JavaScript build entry", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      exports: Record<string, { default: string }>;
    };
    const { default: config } = await import("../tsup.config");
    const entries = Object.values((config as { entry: Record<string, string> }).entry);
    for (const target of Object.values(manifest.exports)) {
      if (target.default.startsWith("./src/")) expect(entries).toContain(target.default.slice(2));
    }
  });

  test("keeps the existing root runtime and type surface compatible", () => {
    expect(root.createDb).toBe(database.createDb);
    expect(root.applyCreditLedgerEntry).toBe(creditLedger.applyCreditLedgerEntry);
    expect(root.applyCreditLedgerEntryOnce).toBe(creditLedger.applyCreditLedgerEntryOnce);
    expect(root.getBillingCustomer).toBe(billingCustomer.getBillingCustomer);
    expect(root.grantWorkspaceAccess).toBe(membershipAccess.grantWorkspaceAccess);
    expect(root.listWorkspaceMembers).toBe(membershipAccess.listWorkspaceMembers);
    expect(root.getConnectionMetadata).toBe(connectionMetadata.getConnectionMetadata);
    expect(root.listConnectionsMetadata).toBe(connectionMetadata.listConnectionsMetadata);
    expect(root).not.toHaveProperty("connectionMetadataColumns");
    expect(root).not.toHaveProperty("mapConnectionMetadata");
    expect(root).not.toHaveProperty("connectionSubjectVisibility");
    expect(root).not.toHaveProperty("withConnectionSubjectRls");
    expect(root.registerDbBinding).toBe(database.registerDbBinding);
    expect(root.rlsContextForWorkspace).toBe(database.rlsContextForWorkspace);
    expect(root.rlsStrategyFor).toBe(database.rlsStrategyFor);
    expect(root.setRlsContext).toBe(database.setRlsContext);
    expect(root.setSubjectRlsContext).toBe(database.setSubjectRlsContext);
    expect(root.withAccountRls).toBe(database.withAccountRls);
    expect(root.withDatabaseStatementTimeout).toBe(database.withDatabaseStatementTimeout);
    expect(root.withRlsContext).toBe(database.withRlsContext);
    expect(root.withWorkspaceRls).toBe(database.withWorkspaceRls);
    expect(root.withWorkspaceSubjectRls).toBe(database.withWorkspaceSubjectRls);
    expect(root.withWorkspaceUsageLock).toBe(database.withWorkspaceUsageLock);
    expect(root.retryFailedSessionInTransaction).toBeFunction();
    expect(root.retainedProviderCommandPersistence).toBeFunction();
    expect(root).not.toHaveProperty("createRetryFailedSessionInTransaction");

    const typeParity: [
      Same<RootDatabase, FoundationDatabase>,
      Same<RootDbClient, FoundationDbClient>,
      Same<RootRlsContext, FoundationRlsContext>,
      Same<RootRlsStrategy, FoundationRlsStrategy>,
      Same<RootUserLookup, FoundationUserLookup>,
      Same<RootCreateDbOptions, FoundationCreateDbOptions>,
    ] = [true, true, true, true, true, true];
    expect(typeParity).toEqual([true, true, true, true, true, true]);

    expect(root).not.toHaveProperty("dbBindingFor");
    expect(root).not.toHaveProperty("rawRows");
    expect(root).not.toHaveProperty("retryRlsPersistence");
    expect(root).not.toHaveProperty("retryWorkspacePersistence");
  });

  test("keeps root-reexported DB modules off the root barrel", async () => {
    const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
    const allowedRootConsumers = new Set([
      // Executable entry point; the root does not import it.
      "runtime-posture-cli.ts",
      // Loaded only by migrate.ts; the root does not re-export it.
      "interrupted-turn-retirement-migration.ts",
      // Its own subpath (@opengeni/db/app-action-targets); the root does not import it.
      "app-action-targets.ts",
    ]);

    const offenders: string[] = [];
    // Domain folders too: their modules import each other directly, never through
    // the package entry point or a folder's export list.
    for (const name of await readdir(srcDir, { recursive: true })) {
      if (!name.endsWith(".ts") || name === "index.ts" || allowedRootConsumers.has(name)) {
        continue;
      }
      const source = await readFile(`${srcDir}/${name}`, "utf8");
      if (/from\s+["'](?:\.|\.\.|\.\.?\/(?:[\w-]+\/)*(?:index)?)["']/.test(source)) {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });
});
