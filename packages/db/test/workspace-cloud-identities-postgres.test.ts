// Concurrent writes to a workspace's cloud identities under the production
// database setup (restricted runtime role, FORCE RLS): a cloud always keeps
// exactly one default, and partial updates of different fields both stay.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  createWorkspaceAwsRole,
  createWorkspaceCloudIdentity,
  deleteWorkspaceAwsRole,
  deleteWorkspaceCloudIdentity,
  listWorkspaceAwsRoles,
  listWorkspaceCloudIdentities,
  updateWorkspaceAwsRole,
  updateWorkspaceCloudIdentity,
  withSandboxLeaseWriteFence,
  WorkspaceCloudIdentityChangedError,
  WorkspaceCloudIdentityDefaultInUseError,
  WorkspaceCloudIdentityNameTakenError,
} from "../src/index";

let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("workspace-cloud-identities");
  if (!acquired) throw new Error("PostgreSQL required");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
  // Migration 2008 dropped the one-identity-per-cloud indexes: only the
  // default-only indexes and the writes keep one default.
  const left = await shared.admin<{ indexname: string }[]>`
    select indexname from pg_indexes
    where indexname in ('workspace_cloud_identities_workspace_cloud_uq', 'workspace_aws_roles_workspace_uq')`;
  expect(left.map((row) => row.indexname)).toEqual([]);
}, 900_000);

afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

async function workspace() {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await shared.admin`insert into managed_accounts (id, name) values (${accountId}, 'Clouds')`;
  await shared.admin`insert into workspaces (id, account_id, name) values (${workspaceId}, ${accountId}, 'Clouds')`;
  return { accountId, workspaceId };
}

/**
 * Runs `writes` while another session holds `key`, checks they all wait for
 * it, then lets them through one at a time.
 */
async function whileLocked(key: string, writes: () => Promise<unknown>[]): Promise<void> {
  const holder = await shared.admin.reserve();
  try {
    await holder`select pg_advisory_lock(hashtextextended(${key}, 0))`;
    let settled = 0;
    const pending = writes().map((write) =>
      write.finally(() => {
        settled += 1;
      }),
    );
    await Bun.sleep(300);
    expect(settled).toBe(0);
    await holder`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
    await Promise.allSettled(pending);
  } finally {
    holder.release();
  }
}

describe("workspace cloud identities under concurrent writes", () => {
  test("adding an identity while the default is removed leaves exactly one default", async () => {
    for (let round = 0; round < 5; round += 1) {
      const scope = await workspace();
      const first = await createWorkspaceCloudIdentity(app.db, {
        ...scope,
        cloud: "azure",
        settings: { tenantId: "t", clientId: "first" },
        createdBySubjectId: null,
      });
      await whileLocked(`workspace_cloud_identities:${scope.workspaceId}:azure`, () => [
        deleteWorkspaceCloudIdentity(app.db, scope, "azure", undefined, {
          identityId: first.id,
        }).catch((error: unknown) => {
          expect(error).toBeInstanceOf(WorkspaceCloudIdentityDefaultInUseError);
          return false;
        }),
        createWorkspaceCloudIdentity(app.db, {
          ...scope,
          cloud: "azure",
          name: "Second",
          settings: { tenantId: "t", clientId: "second" },
          createdBySubjectId: null,
        }),
      ]);
      const rows = await listWorkspaceCloudIdentities(app.db, scope);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
    }
  });

  test("adding an AWS role while the default is removed leaves exactly one default", async () => {
    const scope = await workspace();
    const role = (name: string) => ({
      ...scope,
      name,
      roleArn: `arn:aws:iam::123456789012:role/${name}`,
      externalId: `ogx-${crypto.randomUUID()}`,
      region: null,
      federation: "web_identity" as const,
      createdBySubjectId: null,
    });
    const first = await createWorkspaceAwsRole(app.db, role("First"));
    await whileLocked(`workspace_aws_roles:${scope.workspaceId}`, () => [
      deleteWorkspaceAwsRole(app.db, scope, undefined, { identityId: first.id }).catch(
        (error: unknown) => {
          expect(error).toBeInstanceOf(WorkspaceCloudIdentityDefaultInUseError);
          return false;
        },
      ),
      createWorkspaceAwsRole(app.db, role("Second")),
    ]);
    const rows = await listWorkspaceAwsRoles(app.db, scope);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
  });

  test("a write that needs the role's federation unchanged fails once it changed", async () => {
    const scope = await workspace();
    const role = await createWorkspaceAwsRole(app.db, {
      ...scope,
      name: "Role",
      roleArn: "arn:aws:iam::123456789012:role/Role",
      externalId: `ogx-${crypto.randomUUID()}`,
      region: null,
      federation: "web_identity",
      createdBySubjectId: null,
    });
    await expect(
      updateWorkspaceAwsRole(app.db, {
        ...scope,
        identityId: role.id,
        federation: "external_id",
        onlyIfFederation: "external_id",
      }),
    ).rejects.toBeInstanceOf(WorkspaceCloudIdentityChangedError);
    const [row] = await listWorkspaceAwsRoles(app.db, scope);
    expect(row?.federation).toBe("web_identity");
  });

  test("no two identities of a cloud show as the same name", async () => {
    const scope = await workspace();
    const azure = (name: string | null) =>
      createWorkspaceCloudIdentity(app.db, {
        ...scope,
        cloud: "azure",
        name,
        settings: { tenantId: "t", clientId: crypto.randomUUID() },
        createdBySubjectId: null,
      });
    // The single identity from before, unnamed: it shows as "Azure".
    await azure(null);
    await expect(azure(" azure ")).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    await expect(azure(null)).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    const admin = await azure("Azure admin");
    for (const same of ["AZURE ADMIN", "Azure  admin", " azure\tadmin "]) {
      await expect(azure(same)).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    }
    // The same accented name, precomposed and with a combining accent.
    await azure("Caf\u00e9 admin");
    for (const same of ["Cafe\u0301 admin", "CAF\u00c9 ADMIN"]) {
      await expect(azure(same)).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    }
    await expect(
      updateWorkspaceCloudIdentity(app.db, {
        ...scope,
        cloud: "azure",
        identityId: admin.id,
        name: null,
      }),
    ).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    // Its own name again, and another cloud's identity of the same name, are fine.
    await updateWorkspaceCloudIdentity(app.db, {
      ...scope,
      cloud: "azure",
      identityId: admin.id,
      name: "Azure admin",
    });
    await createWorkspaceCloudIdentity(app.db, {
      ...scope,
      cloud: "gcp",
      name: "Azure admin",
      settings: {
        projectNumber: "1",
        workloadIdentityPoolId: "pool",
        workloadIdentityProviderId: "provider",
        serviceAccountEmail: "sa@example.iam.gserviceaccount.com",
      },
      createdBySubjectId: null,
    });
    const role = (name: string | null) => ({
      ...scope,
      name,
      roleArn: "arn:aws:iam::123456789012:role/Role",
      externalId: `ogx-${crypto.randomUUID()}`,
      region: null,
      federation: "web_identity" as const,
      createdBySubjectId: null,
    });
    await createWorkspaceAwsRole(app.db, role("Read-only"));
    const second = await createWorkspaceAwsRole(app.db, role(null));
    await expect(createWorkspaceAwsRole(app.db, role("aws"))).rejects.toBeInstanceOf(
      WorkspaceCloudIdentityNameTakenError,
    );
    await expect(
      updateWorkspaceAwsRole(app.db, { ...scope, identityId: second.id, name: "read-only" }),
    ).rejects.toBeInstanceOf(WorkspaceCloudIdentityNameTakenError);
    expect((await listWorkspaceCloudIdentities(app.db, scope)).length).toBe(4);
    expect((await listWorkspaceAwsRoles(app.db, scope)).length).toBe(2);
  });

  test("concurrent changes of different fields both stay", async () => {
    const scope = await workspace();
    const identity = await createWorkspaceCloudIdentity(app.db, {
      ...scope,
      cloud: "gcp",
      settings: {
        projectNumber: "1",
        workloadIdentityPoolId: "pool",
        workloadIdentityProviderId: "provider",
        serviceAccountEmail: "old@example.iam.gserviceaccount.com",
      },
      createdBySubjectId: null,
    });
    await Promise.all([
      updateWorkspaceCloudIdentity(app.db, {
        ...scope,
        cloud: "gcp",
        identityId: identity.id,
        settingsPatch: { workloadIdentityPoolId: "new-pool" },
      }),
      updateWorkspaceCloudIdentity(app.db, {
        ...scope,
        cloud: "gcp",
        identityId: identity.id,
        settingsPatch: { serviceAccountEmail: "new@example.iam.gserviceaccount.com" },
      }),
    ]);
    const [row] = await listWorkspaceCloudIdentities(app.db, scope);
    expect(row?.settings).toEqual({
      projectNumber: "1",
      workloadIdentityPoolId: "new-pool",
      workloadIdentityProviderId: "provider",
      serviceAccountEmail: "new@example.iam.gserviceaccount.com",
    });
  });
});

describe("background credential writes on a box", () => {
  async function box() {
    const scope = await workspace();
    const sandboxGroupId = crypto.randomUUID();
    await shared.admin`insert into sandbox_leases ${shared.admin({
      id: crypto.randomUUID(),
      account_id: scope.accountId,
      workspace_id: scope.workspaceId,
      sandbox_group_id: sandboxGroupId,
      backend: "modal",
      expires_at: new Date(Date.now() + 60_000),
    })}`;
    return { ...scope, sandboxGroupId };
  }

  test("no capture or rotation can start while a write holds the lease", async () => {
    const target = await box();
    const outcome = await withSandboxLeaseWriteFence(app.db, target, async (lease) => {
      expect(lease?.sandboxGroupId).toBe(target.sandboxGroupId);
      // A capture claim or rotation request updates the row: it waits.
      const claim = shared.admin.begin(async (tx) => {
        await tx`set local lock_timeout = '300ms'`;
        await tx`update sandbox_leases set rotation_requested_at = now()
          where sandbox_group_id = ${target.sandboxGroupId}::uuid`;
      });
      await expect(claim).rejects.toMatchObject({ code: "55P03" });
      return "written";
    });
    expect(outcome).toEqual({ status: "held", value: "written" });
  });

  test("a write waits briefly behind a lease being claimed, then tries again later", async () => {
    const target = await box();
    const holder = await shared.admin.reserve();
    try {
      await holder`begin`;
      await holder`select id from sandbox_leases
        where sandbox_group_id = ${target.sandboxGroupId}::uuid for update`;
      let wrote = false;
      const outcome = await withSandboxLeaseWriteFence(
        app.db,
        { ...target, lockTimeoutMs: 200 },
        async () => {
          wrote = true;
        },
      );
      expect(outcome).toEqual({ status: "locked" });
      expect(wrote).toBe(false);
      await holder`rollback`;
    } finally {
      holder.release();
    }
  });
});
