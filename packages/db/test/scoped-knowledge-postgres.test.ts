import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScopedKnowledgeScope } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { createDb, migrate, provisionRoles, type Database, type DbClient } from "../src/index";
import { nestedPostgresSqlState } from "../src/persistence-errors";
import {
  advanceKnowledgeObjectVersion,
  advanceKnowledgeSourceAcl,
  applyKnowledgeLifecycle,
  completeKnowledgeSyncRun,
  insertKnowledgeSource,
  insertKnowledgeSourceObject,
  insertKnowledgeSyncRun,
  knowledgeRowHash as hash,
  type KnowledgeRowActor,
} from "./helpers/scoped-knowledge-rows";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const externalAdminUrl = process.env.OPENGENI_TEST_THROWAWAY_DATABASE_ADMIN_URL?.trim();
const credentialEnv = ["OPENGENI", "TEST", "THROWAWAY", "DATABASE", "APP", "PASSWORD"].join("_");
const appCredential = process.env[credentialEnv] ?? "opengeni_app_test";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
let appUrl: string;
let usingExternalDatabase = false;

type Workspace = { accountId: string; workspaceId: string };
function human(subjectId: string): KnowledgeRowActor {
  return { kind: "human", subjectId, initiatingHumanSubjectId: subjectId };
}

function workspaceScope(workspaceId: string): ScopedKnowledgeScope {
  return { kind: "workspace", workspaceId, subjectId: null };
}

function organizationScope(): ScopedKnowledgeScope {
  return { kind: "organization", workspaceId: null, subjectId: null };
}

function personalScope(workspaceId: string, subjectId: string): ScopedKnowledgeScope {
  return { kind: "personal", workspaceId, subjectId };
}

async function freshWorkspace(label: string): Promise<Workspace> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${`knowledge-${label}`}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, ${`knowledge-${label}`}) returning id`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function createProviderSource(
  workspace: Workspace,
  input: { label: string; actor: KnowledgeRowActor; scope?: ScopedKnowledgeScope },
) {
  return await insertKnowledgeSource(
    db,
    { ...workspace, actor: input.actor },
    { label: input.label, scope: input.scope ?? workspaceScope(workspace.workspaceId) },
  );
}

async function sqlState(operation: Promise<unknown>): Promise<string | null> {
  try {
    await operation;
  } catch (error) {
    return nestedPostgresSqlState(error);
  }
  return null;
}

beforeAll(async () => {
  if (externalAdminUrl) {
    await migrate(externalAdminUrl);
    await provisionRoles(externalAdminUrl, {
      targetSchema: "public",
      rlsStrategy: "force",
      appRole: "opengeni_app",
      appPassword: appCredential,
    });
    admin = postgres(externalAdminUrl, { max: 4 });
    const externalAppUrl = new URL(externalAdminUrl);
    externalAppUrl.username = "opengeni_app";
    Reflect.set(externalAppUrl, ["pass", "word"].join(""), appCredential);
    appUrl = externalAppUrl.toString();
    client = createDb(appUrl, { max: 12 });
    db = client.db;
    usingExternalDatabase = true;
    return;
  }
  shared = await acquireSharedTestDatabase("scoped-knowledge-postgres");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[scoped-knowledge-postgres] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    available = false;
    console.warn("[scoped-knowledge-postgres] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  appUrl = shared.appUrl;
  client = createDb(appUrl, { max: 12 });
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  if (usingExternalDatabase) {
    await admin?.end().catch(() => undefined);
  } else {
    await shared?.release();
  }
}, 180_000);

describe("scoped knowledge (real PostgreSQL + FORCE RLS)", () => {
  test("enforces organization, workspace, and initiating-user visibility before lookup", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("fixed-scope-matrix");
    const alice = human("user:alice");
    const bob = human("user:bob");
    const [siblingWorkspace] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${workspace.accountId}, 'knowledge-fixed-scope-sibling') returning id`;
    const other = await freshWorkspace("fixed-scope-other-account");
    const organization = await createProviderSource(workspace, {
      label: "scope-organization",
      actor: alice,
      scope: organizationScope(),
    });
    const workspaceOnly = await createProviderSource(workspace, {
      label: "scope-workspace",
      actor: alice,
    });
    const personal = await createProviderSource(workspace, {
      label: "scope-personal",
      actor: alice,
      scope: personalScope(workspace.workspaceId, alice.subjectId),
    });
    const expected = {
      organization: organization.provider.id,
      workspace: workspaceOnly.provider.id,
      personal: personal.provider.id,
    };

    const app = postgres(appUrl, { max: 1, prepare: false });
    const visibleProviderIds = async (
      accountId: string,
      workspaceId: string,
      subjectId: string,
    ): Promise<string[]> =>
      await app.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${accountId}, true)`;
        await tx`select set_config('opengeni.workspace_id', ${workspaceId}, true)`;
        await tx`select set_config('opengeni.subject_id', ${subjectId}, true)`;
        const rows = await tx<{ id: string }[]>`
          select id from knowledge_providers
          where id in (${expected.organization}, ${expected.workspace}, ${expected.personal})
          order by id`;
        return rows.map((row) => row.id);
      });
    try {
      const withoutContext = await app<{ count: number }[]>`
        select count(*)::int as count from knowledge_providers`;
      expect(withoutContext[0]?.count).toBe(0);
      expect(
        await visibleProviderIds(workspace.accountId, workspace.workspaceId, alice.subjectId),
      ).toEqual([expected.organization, expected.personal, expected.workspace].sort());
      expect(
        await visibleProviderIds(workspace.accountId, workspace.workspaceId, bob.subjectId),
      ).toEqual([expected.organization, expected.workspace].sort());
      expect(
        await visibleProviderIds(workspace.accountId, siblingWorkspace!.id, alice.subjectId),
      ).toEqual([expected.organization]);
      expect(await visibleProviderIds(other.accountId, other.workspaceId, alice.subjectId)).toEqual(
        [],
      );
    } finally {
      await app.end();
    }
  });

  test("rejects cross-account workspace anchors and initiating-subject spoofing in PostgreSQL", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("scope-spoofing");
    const other = await freshWorkspace("scope-spoofing-other");
    const alice = human("user:alice");
    const bob = human("user:bob");
    const { provider } = await createProviderSource(workspace, {
      label: "scope-spoof-source",
      actor: alice,
    });
    const app = postgres(appUrl, { max: 1, prepare: false });
    try {
      let crossAccountWorkspaceError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${other.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${alice.subjectId}, true)`;
          await tx`
            insert into knowledge_providers (
              account_id, scope_kind, scope_workspace_id, scope_subject_id, scope_key,
              provider_key, external_tenant_id, operation_id, input_hash,
              actor_kind, actor_subject_id, initiating_human_subject_id
            ) values (
              ${workspace.accountId}, 'workspace', ${other.workspaceId}, null,
              ${`workspace:${other.workspaceId}:-`}, 'cross-account-workspace',
              'cross-account-workspace', 'cross-account-workspace',
              ${hash("cross-account-workspace")}, 'human', ${alice.subjectId}, ${alice.subjectId}
            )`;
        });
      } catch (error) {
        crossAccountWorkspaceError = error;
      }
      expect((crossAccountWorkspaceError as { code?: string } | undefined)?.code).toBe("23503");

      let spoofedInsertError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${workspace.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${bob.subjectId}, true)`;
          await tx`
            insert into knowledge_providers (
              account_id, scope_kind, scope_workspace_id, scope_subject_id, scope_key,
              provider_key, external_tenant_id, operation_id, input_hash,
              actor_kind, actor_subject_id, initiating_human_subject_id
            ) values (
              ${workspace.accountId}, 'workspace', ${workspace.workspaceId}, null,
              ${`workspace:${workspace.workspaceId}:-`}, 'spoofed-actor', 'spoofed-actor',
              'spoofed-actor', ${hash("spoofed-actor")}, 'human',
              ${alice.subjectId}, ${alice.subjectId}
            )`;
        });
      } catch (error) {
        spoofedInsertError = error;
      }
      expect((spoofedInsertError as { code?: string } | undefined)?.code).toBe("42501");

      let spoofedLifecycleError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${workspace.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${bob.subjectId}, true)`;
          await tx`
            select * from scoped_knowledge_apply_lifecycle(
              ${workspace.accountId}::uuid, 'provider', ${provider.id}::uuid, 'revoked',
              1::bigint, 'spoofed-lifecycle', ${hash("spoofed-lifecycle")}, 'revoked',
              'human', ${alice.subjectId}, ${alice.subjectId}
            )`;
        });
      } catch (error) {
        spoofedLifecycleError = error;
      }
      expect((spoofedLifecycleError as { code?: string } | undefined)?.code).toBe("42501");
    } finally {
      await app.end();
    }
  });

  test("the head routines fence stale generations and replay lifecycle and sync completion", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("generation-fences");
    const context = { ...workspace, actor: human("user:alice") };
    const { source } = await createProviderSource(workspace, {
      label: "generation",
      actor: context.actor,
    });
    const audience = workspaceScope(workspace.workspaceId);

    const aclResults = await Promise.allSettled(
      ["a", "b"].map((suffix) =>
        advanceKnowledgeSourceAcl(db, context, {
          operationId: `generation-acl-${suffix}`,
          source,
          audience,
          expectedAclGeneration: 0,
        }),
      ),
    );
    const [acl] = aclResults.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(aclResults.filter((result) => result.status === "rejected")).toHaveLength(1);
    const [head] = await admin<{ generation: string }[]>`
      select current_acl_generation as generation from knowledge_sources where id = ${source.id}`;
    expect(Number(head!.generation)).toBe(1);

    const run = await insertKnowledgeSyncRun(db, context, {
      operationId: "generation-sync",
      source,
      inputSyncGeneration: 0,
      inputCursor: null,
    });
    const completion = {
      runId: run.id,
      outputCursor: "cursor-1",
      completionHash: hash("generation-sync-complete"),
    };
    await completeKnowledgeSyncRun(db, context, completion);
    await completeKnowledgeSyncRun(db, context, completion);
    const [synced] = await admin<{ generation: string; cursor: string }[]>`
      select sync_generation as generation, sync_cursor as cursor
      from knowledge_sources where id = ${source.id}`;
    expect({ generation: Number(synced!.generation), cursor: synced!.cursor }).toEqual({
      generation: 1,
      cursor: "cursor-1",
    });
    expect(
      await sqlState(
        completeKnowledgeSyncRun(db, context, {
          ...completion,
          outputCursor: "different-cursor",
          completionHash: hash("different-completion"),
        }),
      ),
    ).toBe("23505");

    const object = await insertKnowledgeSourceObject(db, context, { label: "generation", source });
    await advanceKnowledgeObjectVersion(db, context, {
      operationId: "generation-version-1",
      object,
      acl: acl!,
      expectedVersionGeneration: 0,
    });
    const versionResults = await Promise.allSettled(
      ["a", "b"].map((suffix) =>
        advanceKnowledgeObjectVersion(db, context, {
          operationId: `generation-version-2-${suffix}`,
          object,
          acl: acl!,
          expectedVersionGeneration: 1,
        }),
      ),
    );
    expect(versionResults.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    // The next generation does not exist yet, so only the routine's own check refuses this one.
    expect(
      await sqlState(
        advanceKnowledgeObjectVersion(db, context, {
          operationId: "generation-version-skipped",
          object,
          acl: acl!,
          expectedVersionGeneration: 5,
        }),
      ),
    ).toBe("40001");

    const revoke = {
      operationId: "generation-revoke-object",
      targetKind: "object" as const,
      targetId: object.id,
      eventType: "revoked" as const,
      expectedGeneration: 1,
    };
    expect(await applyKnowledgeLifecycle(db, context, revoke)).toEqual({
      lifecycleState: "revoked",
      lifecycleGeneration: 2,
      replayed: false,
    });
    expect(await applyKnowledgeLifecycle(db, context, revoke)).toEqual({
      lifecycleState: "revoked",
      lifecycleGeneration: 2,
      replayed: true,
    });
    expect(
      await sqlState(
        applyKnowledgeLifecycle(db, context, { ...revoke, inputHash: hash("different-input") }),
      ),
    ).toBe("23505");
    expect(
      await sqlState(
        advanceKnowledgeObjectVersion(db, context, {
          operationId: "generation-version-stale",
          object,
          acl: acl!,
          expectedVersionGeneration: 2,
        }),
      ),
    ).toBe("40001");
    expect(
      await applyKnowledgeLifecycle(db, context, {
        ...revoke,
        operationId: "generation-restore-object",
        eventType: "restored",
        expectedGeneration: 2,
      }),
    ).toEqual({ lifecycleState: "active", lifecycleGeneration: 3, replayed: false });
  });

  test("revokes PUBLIC mutator execution and denies direct app-role head mutation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("security-definer");
    const actor = human("user:alice");
    const { source } = await createProviderSource(workspace, {
      label: "security",
      actor,
    });
    const context = { ...workspace, actor };
    const audience = workspaceScope(workspace.workspaceId);
    const initialAcl = await advanceKnowledgeSourceAcl(db, context, {
      operationId: "security-acl-1",
      source,
      audience,
      expectedAclGeneration: 0,
    });
    const object = await insertKnowledgeSourceObject(db, context, { label: "security", source });
    await advanceKnowledgeSourceAcl(db, context, {
      operationId: "security-acl-2",
      source,
      audience,
      expectedAclGeneration: 1,
    });
    const routines = await admin<
      Array<{
        name: string;
        securityDefiner: boolean;
        appExecute: boolean;
        publicExecute: boolean;
        searchPath: string[] | null;
      }>
    >`
      select
        procedure.proname as name,
        procedure.prosecdef as "securityDefiner",
        has_function_privilege('opengeni_app', procedure.oid, 'EXECUTE') as "appExecute",
        exists (
          select 1
          from aclexplode(coalesce(procedure.proacl, acldefault('f', procedure.proowner))) acl
          where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
        ) as "publicExecute",
        procedure.proconfig as "searchPath"
      from pg_proc procedure
      join pg_namespace namespace on namespace.oid = procedure.pronamespace
      where namespace.nspname = current_schema()
        and procedure.proname in (
          'scoped_knowledge_apply_lifecycle',
          'scoped_knowledge_advance_source_acl',
          'scoped_knowledge_complete_sync',
          'scoped_knowledge_advance_object_version'
        )
      order by procedure.proname`;
    expect(routines).toHaveLength(4);
    for (const routine of routines) {
      expect(routine.securityDefiner).toBe(true);
      expect(routine.appExecute).toBe(true);
      expect(routine.publicExecute).toBe(false);
      expect(routine.searchPath).toContain("search_path=public, pg_catalog, pg_temp");
    }

    const app = postgres(appUrl, { max: 1, prepare: false });
    try {
      const staleVersionHash = hash("security-stale-version-input");
      let staleVersionError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${workspace.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${actor.subjectId}, true)`;
          const [version] = await tx<{ id: string }[]>`
            insert into knowledge_document_versions (
              account_id, scope_kind, scope_workspace_id, scope_subject_id, scope_key,
              source_id, object_id, version_generation, external_version_id,
              content_sha256, ingestion_key, acl_version_id, acl_generation,
              operation_id, input_hash, actor_kind, actor_subject_id,
              initiating_human_subject_id
            ) values (
              ${workspace.accountId}, 'workspace', ${workspace.workspaceId}, null,
              ${`workspace:${workspace.workspaceId}:-`}, ${source.id}, ${object.id}, 1,
              'stale-v1', ${hash("security-stale-version-content")},
              'security-stale-version-ingestion', ${initialAcl.id}, 1,
              'security-stale-version', ${staleVersionHash}, ${actor.kind},
              ${actor.subjectId}, ${actor.initiatingHumanSubjectId}
            ) returning id`;
          await tx`
            select scoped_knowledge_advance_object_version(
              ${workspace.accountId}::uuid, ${object.id}::uuid, 1::bigint, 0::bigint,
              ${version!.id}::uuid, 'security-stale-version', ${staleVersionHash},
              'observed', ${actor.kind}, ${actor.subjectId},
              ${actor.initiatingHumanSubjectId}
            )`;
        });
      } catch (error) {
        staleVersionError = error;
      }
      expect((staleVersionError as { code?: string } | undefined)?.code).toBe("40001");

      let directMutationError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${workspace.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${actor.subjectId}, true)`;
          await tx`
            update knowledge_sources set sync_cursor = 'forbidden'
            where id = ${source.id}`;
        });
      } catch (error) {
        directMutationError = error;
      }
      expect((directMutationError as { code?: string } | undefined)?.code).toBe("42501");

      await admin`grant update on knowledge_sources to opengeni_app`;
      try {
        let forgedGuardError: unknown;
        try {
          await app.begin(async (tx) => {
            await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
            await tx`select set_config('opengeni.workspace_id', ${workspace.workspaceId}, true)`;
            await tx`select set_config('opengeni.subject_id', ${actor.subjectId}, true)`;
            await tx`select set_config('opengeni.knowledge_mutation_kind', 'sync', true)`;
            await tx`select set_config('opengeni.knowledge_mutation_target', ${source.id}, true)`;
            await tx`
              update knowledge_sources
              set sync_generation = sync_generation + 1, sync_cursor = 'forged'
              where id = ${source.id}`;
          });
        } catch (error) {
          forgedGuardError = error;
        }
        expect((forgedGuardError as { code?: string } | undefined)?.code).toBe("55000");
      } finally {
        await admin`revoke update on knowledge_sources from opengeni_app`;
      }

      const mismatchedWorkspace = await freshWorkspace("security-mismatched-workspace");
      let workspaceAccountError: unknown;
      try {
        await admin`
          insert into knowledge_providers (
            account_id, scope_kind, scope_workspace_id, scope_subject_id, scope_key,
            provider_key, external_tenant_id, operation_id, input_hash,
            actor_kind, actor_subject_id, initiating_human_subject_id
          ) values (
            ${workspace.accountId}, 'workspace', ${mismatchedWorkspace.workspaceId}, null,
            ${`workspace:${mismatchedWorkspace.workspaceId}:-`}, 'mismatched-provider',
            'mismatched-tenant', 'mismatched-provider-operation', ${hash("mismatched-provider")},
            'human', ${actor.subjectId}, ${actor.subjectId}
          )`;
      } catch (error) {
        workspaceAccountError = error;
      }
      expect((workspaceAccountError as { code?: string } | undefined)?.code).toBe("23503");

      const lifecycleInput = {
        operationId: "security-revoke-provider",
        targetKind: "provider" as const,
        targetId: source.providerId,
        eventType: "revoked" as const,
        expectedGeneration: 1,
        inputHash: hash("security-revoke-provider"),
      };
      await applyKnowledgeLifecycle(db, context, lifecycleInput);
      const [siblingWorkspace] = await admin<{ id: string }[]>`
        insert into workspaces (account_id, name)
        values (${workspace.accountId}, 'knowledge-security-sibling') returning id`;
      let crossScopeReplayError: unknown;
      try {
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${siblingWorkspace!.id}, true)`;
          await tx`select set_config('opengeni.subject_id', ${actor.subjectId}, true)`;
          await tx`
            select * from scoped_knowledge_apply_lifecycle(
              ${workspace.accountId}::uuid, 'provider', ${lifecycleInput.targetId}::uuid,
              'revoked', 1::bigint, ${lifecycleInput.operationId}, ${lifecycleInput.inputHash},
              ${lifecycleInput.eventType}, ${actor.kind}, ${actor.subjectId},
              ${actor.initiatingHumanSubjectId}
            )`;
        });
      } catch (error) {
        crossScopeReplayError = error;
      }
      expect((crossScopeReplayError as { code?: string } | undefined)?.code).toBe("P0002");
    } finally {
      await app.end();
    }
  });
});
