import { describe, expect, test } from "bun:test";
import { signDelegatedAccessToken, type AccessGrant, type Permission } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { isRlsScopeSetup } from "@opengeni/testing/rls-scope-fake";
import {
  EditableArtifactCompatibilityError,
  EditableArtifactOfficeImportError,
  editableArtifactCausalFrontier,
  editableArtifactContentHash,
  editableArtifactStateHash,
  type EditableArtifactApplicationPort,
  type EditableArtifactDurableExportService,
  type EditableArtifactOfficeImportPort,
} from "@opengeni/core";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";

import {
  EDITABLE_ARTIFACT_LIVE_TICKET_REQUEST_MAX_BYTES,
  EditableArtifactApplicationError,
  type EditableArtifactPreviewPort,
  editableArtifactActorForGrant,
  registerEditableArtifactRoutes,
} from "../src/routes/editable-artifacts";
import {
  EditableArtifactAudienceRefusedError,
  type EditableArtifactAudiencePort,
} from "../src/editable-artifact-audience";
import {
  EditableArtifactAudienceOwnerRequiredError,
  type PersistedEditableArtifactAudience,
} from "@opengeni/db";

const SECRET = "editable-artifact-route-test-secret";
const ACCOUNT_ID = "10000000-0000-4000-8000-000000000001";
const WORKSPACE_ID = "20000000-0000-4000-8000-000000000002";
const ARTIFACT_ID = "1".repeat(32);
const REPLICA_ID = "2".repeat(16);
const SESSION_ID = "30000000-0000-4000-8000-000000000003";
const TURN_ID = "40000000-0000-4000-8000-000000000004";
const ATTEMPT_ID = "50000000-0000-4000-8000-000000000005";
const FILE_ID = "60000000-0000-4000-8000-000000000006";

type RecordedApplication = {
  app: Hono;
  calls: Array<Parameters<EditableArtifactApplicationPort["mintLiveTicket"]>[0]>;
  createCalls: Array<Parameters<EditableArtifactApplicationPort["createArtifact"]>[0]>;
  importCalls: Array<Parameters<EditableArtifactApplicationPort["importArtifact"]>[0]>;
  readCalls: Array<Parameters<EditableArtifactApplicationPort["readArtifact"]>[0]>;
  listCalls: Array<readonly [{ accountId: string; workspaceId: string }, string, number]>;
  officeImportCalls: Array<Parameters<EditableArtifactOfficeImportPort["prepare"]>[0]>;
  officeImportError: { value: Error | null };
  failWith: { value: Error | null };
  audienceCalls: Array<
    | Readonly<{ kind: "resolveNew"; requested: string | undefined; sourcePrivate: boolean }>
    | Readonly<{ kind: "change"; artifactId: string; requested: string }>
  >;
  /** Stored audiences the fake returns, by artifact id. */
  audiences: Map<string, PersistedEditableArtifactAudience>;
};

function routeFixture(
  options: Readonly<{
    modality?: "document" | "spreadsheet" | "presentation";
    ticketProtocolVersion?: number;
    uncomposed?: boolean;
    privateSessionOwner?: string;
    candidateIds?: readonly string[];
    readArtifacts?: EditableArtifactApplicationPort["readArtifacts"];
    /** What the fake audience change does: store it, or refuse it. */
    audienceChange?: "store" | "not_owner" | "refused";
    /** The imported file is Only me to the caller. */
    sourcePrivate?: boolean;
    /** Draws the card picture. */
    preview?: EditableArtifactPreviewPort;
    /** Formats the deployment's export service serves per artifact type. */
    exportFormats?: Readonly<Record<string, readonly string[] | undefined>>;
    importLeftOut?: readonly string[];
    importFormulaValues?: object;
    materializerDeployed?: boolean;
  }> = {},
): RecordedApplication {
  const modality = options.modality ?? "spreadsheet";
  const calls: RecordedApplication["calls"] = [];
  const createCalls: RecordedApplication["createCalls"] = [];
  const importCalls: RecordedApplication["importCalls"] = [];
  const readCalls: RecordedApplication["readCalls"] = [];
  const listCalls: RecordedApplication["listCalls"] = [];
  const officeImportCalls: RecordedApplication["officeImportCalls"] = [];
  const officeImportError = { value: null as Error | null };
  const failWith = { value: null as Error | null };
  const audienceCalls: RecordedApplication["audienceCalls"] = [];
  const audiences = new Map<string, PersistedEditableArtifactAudience>();
  const audiencePort: EditableArtifactAudiencePort = {
    resolveNew:
      (grant, resolveOptions = {}) =>
      async (source) => {
        audienceCalls.push({
          kind: "resolveNew",
          requested: resolveOptions.requested,
          sourcePrivate: source.sourcePrivate,
        });
        return resolveOptions.requested === "private" || source.sourcePrivate
          ? { visibility: "user_private", ownerSubjectId: grant.subjectId }
          : { visibility: "workspace_shared", ownerSubjectId: grant.subjectId };
      },
    read: async (_scope, artifactIds) =>
      new Map(
        artifactIds.flatMap((id) => {
          const stored = audiences.get(id);
          return stored ? [[id, stored] as const] : [];
        }),
      ),
    change: async (grant, input) => {
      audienceCalls.push({
        kind: "change",
        artifactId: input.artifactId,
        requested: input.requested,
      });
      if (options.audienceChange === "not_owner")
        throw new EditableArtifactAudienceOwnerRequiredError();
      if (options.audienceChange === "refused") throw new EditableArtifactAudienceRefusedError();
      const stored: PersistedEditableArtifactAudience = {
        visibility: input.requested === "private" ? "user_private" : "workspace_shared",
        ownerSubjectId: grant.subjectId,
      };
      audiences.set(input.artifactId, stored);
      return stored;
    },
  };
  const application = {
    ...(options.readArtifacts ? { readArtifacts: options.readArtifacts } : {}),
    createArtifact: async (input) => {
      createCalls.push(input);
      if (failWith.value) throw failWith.value;
      return artifactResult(modality);
    },
    importArtifact: async (input) => {
      importCalls.push(input);
      if (failWith.value) throw failWith.value;
      return artifactResult(input.modality);
    },
    readArtifact: async (input) => {
      readCalls.push(input);
      if (failWith.value) throw failWith.value;
      return {
        ...(artifactResult(modality) as object),
        ...(options.importLeftOut ? { importLeftOut: options.importLeftOut } : {}),
        ...(options.importFormulaValues
          ? { importFormulaValues: options.importFormulaValues }
          : {}),
      } as never;
    },
    mintLiveTicket: async (input) => {
      calls.push(input);
      if (failWith.value) throw failWith.value;
      return {
        artifactId: input.artifactId,
        modality,
        replicaId: input.actor.replicaId,
        token: "ticket.valid_value",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        protocolVersion: options.ticketProtocolVersion ?? input.liveProtocolVersion,
      };
    },
    openLive: async () => {
      throw new Error("unused");
    },
  } satisfies EditableArtifactApplicationPort;
  const app = new Hono();
  registerEditableArtifactRoutes(app, {
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      ...(options.materializerDeployed === false ? { artifactMaterializerDeployed: false } : {}),
    }),
    db: sessionAuthorizationDb(options.privateSessionOwner),
    managedAuth: null,
    editableArtifactOfficeImports: {
      prepare: async (input) => {
        officeImportCalls.push(input);
        if (officeImportError.value) throw officeImportError.value;
        return {
          ...preparedOfficeImport(input.modality),
          ...(options.sourcePrivate ? { sourcePrivate: true } : {}),
        };
      },
    },
    editableArtifactSessionArtifactIds: async (scope, sourceSessionId, limit) => {
      listCalls.push([scope, sourceSessionId, limit]);
      return options.candidateIds ?? [ARTIFACT_ID];
    },
    editableArtifactAudiences: audiencePort,
    ...(options.uncomposed ? {} : { editableArtifacts: application }),
    ...(options.preview ? { editableArtifactAgent: options.preview } : {}),
    ...(options.exportFormats
      ? {
          editableArtifactExports: {
            supportedFormats: (type: string) => options.exportFormats![type],
          } as unknown as EditableArtifactDurableExportService,
        }
      : {}),
  });
  return {
    app,
    calls,
    createCalls,
    importCalls,
    readCalls,
    listCalls,
    officeImportCalls,
    officeImportError,
    failWith,
    audienceCalls,
    audiences,
  };
}

function sessionAuthorizationDb(privateSessionOwner?: string) {
  type QueryBuilder = {
    from(table: unknown): QueryBuilder;
    where(): QueryBuilder;
    limit(): Promise<Record<string, unknown>[]>;
  };
  type FakeDatabase = {
    transaction<T>(execute: (transaction: FakeDatabase) => Promise<T>): Promise<T>;
    execute(query: SQL): Promise<Record<string, unknown>[]>;
    select(fields?: Record<string, unknown>): QueryBuilder;
  };
  const select = (fields?: Record<string, unknown>): QueryBuilder => {
    const selected = new Set(Object.keys(fields ?? {}));
    let tableName: string | null = null;
    const builder: QueryBuilder = {
      from: (table) => {
        tableName = getTableName(table as never);
        return builder;
      },
      where: () => builder,
      limit: async () => {
        if (tableName === "workspaces" && selected.size === 1 && selected.has("accountId")) {
          return [{ accountId: ACCOUNT_ID }];
        }
        throw new Error("Unexpected editable artifact route select projection");
      },
    };
    return builder;
  };
  const transaction = (): FakeDatabase => {
    const rls = { accountId: "", workspaceId: "" };
    return {
      transaction: async <T>(execute: (nested: FakeDatabase) => Promise<T>): Promise<T> =>
        await execute(transaction()),
      execute: async (query): Promise<Record<string, unknown>[]> => {
        const text = sqlText(query);
        if (isRlsScopeSetup(new PgDialect().sqlToQuery(query).sql)) {
          // The scope's one setup statement applies the tenant and reads it back.
          rls.accountId = ACCOUNT_ID;
          rls.workspaceId = WORKSPACE_ID;
          return [
            { resolved_account_id: ACCOUNT_ID, account_id: ACCOUNT_ID, workspace_id: WORKSPACE_ID },
          ];
        }
        let appliedTenantContext = false;
        if (text.includes("set_config('opengeni.account_id'")) {
          rls.accountId = ACCOUNT_ID;
          appliedTenantContext = true;
        }
        if (text.includes("set_config('opengeni.workspace_id'")) {
          rls.workspaceId = WORKSPACE_ID;
          appliedTenantContext = true;
        }
        if (appliedTenantContext) {
          return [];
        }
        if (
          text.includes("set_config('opengeni.lossless_content_writer'") ||
          text.includes("set_config('opengeni.sandbox_recovery_protocol_v2'") ||
          text.includes("set_config('opengeni.agent_root_session_id'")
        ) {
          return [];
        }
        if (text.includes("pg_advisory_xact_lock_shared")) {
          return [];
        }
        if (
          text.includes("current_setting('opengeni.account_id'") &&
          text.includes("current_setting('opengeni.workspace_id'")
        ) {
          return [{ account_id: rls.accountId, workspace_id: rls.workspaceId }];
        }
        if (text.includes("target.id as target_id")) {
          expect(rls).toEqual({ accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID });
          const compiled = new PgDialect().sqlToQuery(query);
          expect(compiled.params).toContain(WORKSPACE_ID);
          expect(compiled.params).toContain(SESSION_ID);
          return [
            {
              requested_session_index: 1,
              target_id: SESSION_ID,
              target_account_id: ACCOUNT_ID,
              target_root_session_id: SESSION_ID,
              target_visibility: privateSessionOwner ? "user_private" : "workspace_shared",
              target_authority_epoch: 1,
              target_owner_subject_id: privateSessionOwner ?? null,
              target_agent_access: "workspace",
              target_memory_scope: "workspace",
              caller_account_id: null,
              caller_root_session_id: null,
              turn_id: null,
            },
          ];
        }
        throw new Error("Unexpected editable artifact route database operation");
      },
      select,
    };
  };
  const db: FakeDatabase = {
    async transaction<T>(execute: (scoped: FakeDatabase) => Promise<T>): Promise<T> {
      return await execute(transaction());
    },
    async execute(): Promise<Record<string, unknown>[]> {
      throw new Error("Unexpected unscoped editable artifact route database operation");
    },
    select(fields?: Record<string, unknown>): QueryBuilder {
      return select(fields);
    },
  };
  return db as never;
}

function sqlText(query: SQL): string {
  return query.queryChunks
    .flatMap((chunk) =>
      typeof chunk === "object" && chunk !== null && "value" in chunk
        ? (chunk.value as readonly string[])
        : [],
    )
    .join("");
}

function preparedOfficeImport(modality: "document" | "spreadsheet" | "presentation") {
  const mimeType =
    modality === "spreadsheet"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : modality === "document"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const common = {
    blobReference: `editable-artifacts/snapshots/sha256/${"b".repeat(64)}`,
    byteSize: 8_192,
    contentHash: editableArtifactContentHash(`sha256:${"b".repeat(64)}`),
    mimeType: "application/vnd.opengeni.editable-artifact-snapshot" as const,
    coveredHeadSequence: 0 as const,
    stateHash: editableArtifactStateHash(`sha256:${"c".repeat(64)}`),
    kernelVersion: "artifact-kernel-1",
  };
  return {
    originalImport: {
      fileId: FILE_ID,
      blobReference: `workspaces/${WORKSPACE_ID}/files/${FILE_ID}/original/source`,
      byteSize: 4_096,
      contentHash: editableArtifactContentHash(`sha256:${"a".repeat(64)}`),
      mimeType,
    },
    snapshot:
      modality === "spreadsheet"
        ? {
            ...common,
            modality: "spreadsheet" as const,
            modelSchemaVersion: 2 as const,
            coveredCausalFrontier: editableArtifactCausalFrontier([
              { replicaId: REPLICA_ID as never, counter: 4 },
            ]),
            operationProtocolVersion: 2 as const,
            crdtStateVersion: 2 as const,
          }
        : { ...common, modality, modelSchemaVersion: 1 as const, nativeRevision: 0 },
  } as const;
}

function artifactResult(modality: "document" | "spreadsheet" | "presentation" = "spreadsheet") {
  const common = {
    scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
    id: ARTIFACT_ID,
    modality,
    title: "Forecast",
    lifecycle: "active",
    authorizationRevision: 1,
    headSequence: 0,
    stateHash: `sha256:${"0".repeat(64)}`,
    currentSnapshotId: "3".repeat(32),
    createdAt: "2026-08-08T12:00:00.000Z",
    updatedAt: "2026-08-08T12:00:00.000Z",
  };
  return (
    modality === "spreadsheet" ? { ...common, modality, causalFrontier: [] } : common
  ) as never;
}

async function bearer(
  input: {
    principalKind?: "human_session" | "agent_attempt" | "service";
    permissions?: Permission[];
    sessionId?: string;
    turnId?: string;
    attemptId?: string;
    executionGeneration?: number;
    serviceInitiator?: { kind: "service"; subjectId: string; label?: string };
  } = {},
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    subjectId: "user:artifact-test",
    permissions: input.permissions ?? ["artifacts:read", "artifacts:publish", "files:read"],
    principalKind: input.principalKind ?? "human_session",
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.executionGeneration ? { executionGeneration: input.executionGeneration } : {}),
    ...(input.serviceInitiator ? { serviceInitiator: input.serviceInitiator } : {}),
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  })}`;
}

function ticketBody(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    replicaId: REPLICA_ID,
    modality: "spreadsheet",
    liveProtocolVersion: 2,
    kernelVersion: "artifact-kernel-1",
    modelSchemaVersion: 2,
    snapshotVersion: 2,
    commandProtocolVersion: 2,
    committedTransactionProtocolVersion: 2,
    ...extra,
  });
}

async function mint(
  fixture: RecordedApplication,
  options: {
    authorization?: string;
    body?: string;
    artifactId?: string;
  } = {},
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.authorization) headers.set("authorization", options.authorization);
  return await fixture.app.request(
    `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${options.artifactId ?? ARTIFACT_ID}/live-ticket`,
    {
      method: "POST",
      headers,
      body: options.body ?? ticketBody(),
    },
  );
}

async function createArtifact(
  fixture: RecordedApplication,
  authorization: string,
): Promise<Response> {
  return await fixture.app.request(
    `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts`,
    {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        replicaId: REPLICA_ID,
        idempotencyKey: "create-1",
        modality: "spreadsheet",
        title: "Forecast",
      }),
    },
  );
}

function importBody(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    replicaId: REPLICA_ID,
    idempotencyKey: "import-1",
    modality: "spreadsheet",
    title: "Imported forecast",
    sourceFileId: FILE_ID,
    ...extra,
  });
}

async function importArtifact(
  fixture: RecordedApplication,
  authorization: string,
  body = importBody(),
): Promise<Response> {
  return await fixture.app.request(
    `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/imports`,
    {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body,
    },
  );
}

describe("editable artifact create/open routes", () => {
  test("parses bounded create bodies from Bun's real HTTP request stream", async () => {
    const fixture = routeFixture();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: fixture.app.fetch,
    });
    try {
      const response = await fetch(
        new URL(`/v1/workspaces/${WORKSPACE_ID}/editable-artifacts`, server.url),
        {
          method: "POST",
          headers: {
            authorization: await bearer(),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            replicaId: REPLICA_ID,
            idempotencyKey: "bun-http-create",
            modality: "document",
            title: "Real request stream",
          }),
        },
      );
      expect(response.status).toBe(201);
      expect(fixture.createCalls).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  });

  test("creates verified genesis through the application and returns bounded metadata", async () => {
    const fixture = routeFixture();
    const response = await createArtifact(fixture, await bearer());
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      id: ARTIFACT_ID,
      modality: "spreadsheet",
      title: "Forecast",
      lifecycle: "active",
      headSequence: 0,
      stateHash: `sha256:${"0".repeat(64)}`,
      createdAt: "2026-08-08T12:00:00.000Z",
      updatedAt: "2026-08-08T12:00:00.000Z",
      visibility: "workspace",
      ownedByViewer: false,
      exportFormats: [],
    });
    expect(fixture.createCalls[0]).toMatchObject({
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      actor: { kind: "human", replicaId: REPLICA_ID },
      idempotencyKey: "create-1",
      modality: "spreadsheet",
      title: "Forecast",
      audience: { visibility: "workspace_shared", ownerSubjectId: "user:artifact-test" },
    });
    expect(fixture.audienceCalls).toEqual([
      { kind: "resolveNew", requested: undefined, sourcePrivate: false },
    ]);
  });

  test("creates an Only me artifact when its owner asks for one", async () => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts`,
      {
        method: "POST",
        headers: { authorization: await bearer(), "content-type": "application/json" },
        body: JSON.stringify({
          replicaId: REPLICA_ID,
          idempotencyKey: "create-private",
          modality: "document",
          title: "Notes",
          visibility: "private",
        }),
      },
    );
    expect(response.status).toBe(201);
    expect(fixture.createCalls[0]?.audience).toEqual({
      visibility: "user_private",
      ownerSubjectId: "user:artifact-test",
    });
    expect(fixture.audienceCalls).toEqual([
      { kind: "resolveNew", requested: "private", sourcePrivate: false },
    ]);
  });

  test("rejects an unknown audience on create", async () => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts`,
      {
        method: "POST",
        headers: { authorization: await bearer(), "content-type": "application/json" },
        body: JSON.stringify({
          replicaId: REPLICA_ID,
          idempotencyKey: "create-bad",
          modality: "document",
          title: "Notes",
          visibility: "everyone",
        }),
      },
    );
    expect(response.status).toBe(422);
    expect(fixture.createCalls).toHaveLength(0);
  });

  test("shows who can open each artifact, and whether the viewer owns it", async () => {
    const fixture = routeFixture();
    fixture.audiences.set(ARTIFACT_ID, {
      visibility: "user_private",
      ownerSubjectId: "user:artifact-test",
    });
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ visibility: "private", ownedByViewer: true });

    // An agent acting for the owner opens it, but never owns the choice.
    const agent = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
      {
        headers: {
          authorization: await bearer({
            principalKind: "agent_attempt",
            sessionId: SESSION_ID,
            turnId: TURN_ID,
            attemptId: ATTEMPT_ID,
            executionGeneration: 1,
          }),
        },
      },
    );
    expect(agent.status).toBe(200);
    expect(await agent.json()).toMatchObject({ visibility: "private", ownedByViewer: false });
  });

  test("opens metadata under exact artifact authorization", async () => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(response.status).toBe(200);
    expect(fixture.readCalls[0]).toMatchObject({
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      artifactId: ARTIFACT_ID,
      actor: { kind: "human", replicaId: REPLICA_ID },
    });
  });

  test("says what the Office import left out, only when something was", async () => {
    const path = `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`;
    const headers = { authorization: await bearer() };
    const importFormulaValues = {
      saved: { cells: ["Budget!D2:D50"], more: 3 },
      empty: { cells: [], more: 0 },
      dates: { cells: ["Budget!F2"], more: 0 },
    };
    const imported = routeFixture({ importLeftOut: ["comments", "charts"], importFormulaValues });
    expect(await (await imported.app.request(path, { headers })).json()).toMatchObject({
      importLeftOut: ["comments", "charts"],
      importFormulaValues,
    });
    const plain = await (await routeFixture().app.request(path, { headers })).json();
    expect(plain).not.toHaveProperty("importLeftOut");
    expect(plain).not.toHaveProperty("importFormulaValues");
  });

  test("reports the formats a download can produce for each artifact type", async () => {
    const served = { spreadsheet: ["xlsx"], document: ["docx"], presentation: [] };
    for (const [modality, expected] of [
      ["spreadsheet", ["xlsx"]],
      ["document", ["docx"]],
      ["presentation", []],
    ] as const) {
      const fixture = routeFixture({ modality, exportFormats: served });
      const response = await fixture.app.request(
        `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
        { headers: { authorization: await bearer() } },
      );
      expect(response.status).toBe(200);
      expect((await response.json()).exportFormats).toEqual([...expected]);
    }

    // Nothing to offer without a materializer or an export service.
    for (const fixture of [
      routeFixture({ exportFormats: served, materializerDeployed: false }),
      routeFixture(),
    ]) {
      const response = await fixture.app.request(
        `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
        { headers: { authorization: await bearer() } },
      );
      expect((await response.json()).exportFormats).toEqual([]);
    }

    // A custom profile that decides per request reports nothing either way.
    const unknown = routeFixture({ exportFormats: {} });
    const response = await unknown.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}?replicaId=${REPLICA_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(await response.json()).not.toHaveProperty("exportFormats");
  });

  test("discovers session artifacts then authorizes each exact resource", async () => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}&replicaId=${REPLICA_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      artifacts: [
        {
          id: ARTIFACT_ID,
          modality: "spreadsheet",
          title: "Forecast",
          lifecycle: "active",
          headSequence: 0,
          stateHash: `sha256:${"0".repeat(64)}`,
          createdAt: "2026-08-08T12:00:00.000Z",
          updatedAt: "2026-08-08T12:00:00.000Z",
          visibility: "workspace",
          ownedByViewer: false,
          exportFormats: [],
        },
      ],
    });
    expect(fixture.listCalls).toEqual([
      [{ accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID }, SESSION_ID, 64],
    ]);
    expect(fixture.readCalls[0]).toMatchObject({
      artifactId: ARTIFACT_ID,
      actor: { kind: "human", replicaId: REPLICA_ID },
    });
  });

  test.each([0, 1, 8, 9, 20, 64])(
    "batch discovery preserves order for %i candidates",
    async (count) => {
      const ids = Array.from({ length: count }, (_, index) =>
        (index + 1).toString(16).padStart(32, "0"),
      );
      const batches: string[][] = [];
      const fixture = routeFixture({
        candidateIds: ids,
        readArtifacts: async (input) => {
          expect(input.scope).toEqual({ accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID });
          expect(input.actor).toMatchObject({ kind: "human", replicaId: REPLICA_ID });
          expect(input.artifactIds.length).toBeLessThanOrEqual(8);
          batches.push([...input.artifactIds]);
          return input.artifactIds.map((id) => ({
            status: "fulfilled" as const,
            value: { ...artifactResult("document"), id },
          }));
        },
      });
      const response = await fixture.app.request(
        `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}&replicaId=${REPLICA_ID}`,
        { headers: { authorization: await bearer() } },
      );
      expect(response.status).toBe(200);
      expect((await response.json()).artifacts.map((item: { id: string }) => item.id)).toEqual(ids);
      expect(batches.flat()).toEqual(ids);
      expect(batches).toHaveLength(Math.ceil(count / 8));
      expect(fixture.readCalls).toEqual([]);
    },
  );

  test("batch discovery skips invisible entries and fails closed on malformed results or storage failures", async () => {
    const ids = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((id) => id.repeat(32));
    for (const mode of ["mixed", "short", "throw", "rejected"] as const) {
      let batches = 0;
      const fixture = routeFixture({
        candidateIds: ids,
        readArtifacts: async (input) => {
          batches++;
          if (mode === "short") return [];
          if (mode === "throw") throw new EditableArtifactApplicationError("unavailable");
          return input.artifactIds.map((id, index) => {
            if (index < 2)
              return {
                status: "rejected" as const,
                reason: new EditableArtifactApplicationError(
                  index === 0 ? "not_found" : "forbidden",
                ),
              };
            if (mode === "rejected")
              return {
                status: "rejected" as const,
                reason: new EditableArtifactApplicationError("unavailable"),
              };
            return { status: "fulfilled" as const, value: { ...artifactResult("document"), id } };
          });
        },
      });
      const response = await fixture.app.request(
        `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}&replicaId=${REPLICA_ID}`,
        { headers: { authorization: await bearer() } },
      );
      if (mode === "mixed") {
        expect(response.status).toBe(200);
        expect((await response.json()).artifacts.map((item: { id: string }) => item.id)).toEqual(
          ids.slice(2, 8),
        );
        expect(batches).toBe(2);
      } else {
        expect(response.status).toBeGreaterThanOrEqual(500);
        expect(batches).toBe(1);
      }
      expect(fixture.readCalls).toEqual([]);
    }
  });

  test("rejects incomplete session discovery queries before touching storage", async () => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(response.status).toBe(422);
    expect(fixture.listCalls).toEqual([]);
    expect(fixture.readCalls).toEqual([]);
  });

  test("does not reveal artifacts associated with another subject's private session", async () => {
    const fixture = routeFixture({ privateSessionOwner: "user:someone-else" });
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}&replicaId=${REPLICA_ID}`,
      { headers: { authorization: await bearer() } },
    );
    expect(response.status).toBe(404);
    expect(fixture.listCalls).toEqual([]);
    expect(fixture.readCalls).toEqual([]);
  });

  test.each(["forbidden", "not_found"] as const)(
    "does not expose %s discovery candidates",
    async (code) => {
      const fixture = routeFixture();
      fixture.failWith.value = new EditableArtifactApplicationError(code);
      const response = await fixture.app.request(
        `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts?sourceSessionId=${SESSION_ID}&replicaId=${REPLICA_ID}`,
        { headers: { authorization: await bearer() } },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ artifacts: [] });
      expect(fixture.readCalls).toHaveLength(1);
    },
  );

  test.each([
    [" padded", 422],
    ["padded ", 422],
    ["\ud800", 422],
    ["😀".repeat(129), 422],
    ["😀".repeat(128), 201],
  ] as const)("enforces the domain title boundary for %j", async (title, status) => {
    const fixture = routeFixture();
    const response = await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(),
          "content-type": "application/json",
        },
        body:
          title === "\ud800"
            ? `{"replicaId":"${REPLICA_ID}","idempotencyKey":"title-boundary","modality":"spreadsheet","title":"\\ud800"}`
            : JSON.stringify({
                replicaId: REPLICA_ID,
                idempotencyKey: "title-boundary",
                modality: "spreadsheet",
                title,
              }),
      },
    );
    expect(response.status).toBe(status);
    expect(fixture.createCalls).toHaveLength(status === 201 ? 1 : 0);
  });
});

describe("editable artifact card picture route", () => {
  const STATE_HASH = `sha256:${"7".repeat(64)}`;
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text>Q3 plan</text></svg>';
  const TAG = `${STATE_HASH}.1`;
  const previewFixture = (fail: Error | null = null) => {
    const calls: Array<Parameters<EditableArtifactPreviewPort["preview"]>[0]> = [];
    const fixture = routeFixture({
      preview: {
        preview: async (input) => {
          calls.push(input);
          if (fail) throw fail;
          return { tag: TAG, svg: input.knownTag === TAG ? null : SVG };
        },
      },
    });
    return { ...fixture, previewCalls: calls };
  };
  const plainUrl = `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}/preview`;
  const url = `${plainUrl}?replicaId=${REPLICA_ID}`;

  test("returns the picture as an inert SVG, revalidated by the head's state", async () => {
    const fixture = previewFixture();
    const response = await fixture.app.request(url, {
      headers: { authorization: await bearer({ permissions: ["artifacts:read"] }) },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SVG);
    expect(response.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    expect(response.headers.get("vary")).toBe("Authorization, Cookie");
    expect(response.headers.get("etag")).toBe(`"${TAG}"`);
    expect(fixture.previewCalls[0]).toMatchObject({
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      artifactId: ARTIFACT_ID,
      actor: { kind: "human", replicaId: REPLICA_ID },
    });
    expect(fixture.previewCalls[0]?.knownTag).toBeUndefined();

    // A browser revalidates with the tag, weak or in a list.
    for (const header of [`"${TAG}"`, `W/"${TAG}"`, `"${TAG}", "other"`]) {
      const unchanged = await fixture.app.request(url, {
        headers: {
          authorization: await bearer({ permissions: ["artifacts:read"] }),
          "if-none-match": header,
        },
      });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe("");
      expect(unchanged.headers.get("etag")).toBe(`"${TAG}"`);
    }
    expect(fixture.previewCalls.at(-1)?.knownTag).toBe(TAG);
  });

  test("needs no replica, so the URL stays the same and the browser can revalidate", async () => {
    const fixture = previewFixture();
    const response = await fixture.app.request(plainUrl, {
      headers: { authorization: await bearer({ permissions: ["artifacts:read"] }) },
    });
    expect(response.status).toBe(200);
    expect(fixture.previewCalls[0]).toMatchObject({ actor: { kind: "human" } });
  });

  test("needs artifact read access and maps denial and absence", async () => {
    const fixture = previewFixture();
    const denied = await fixture.app.request(url, {
      headers: { authorization: await bearer({ permissions: ["files:read"] }) },
    });
    expect(denied.status).toBe(403);
    expect(fixture.previewCalls).toHaveLength(0);
    for (const [code, status] of [
      ["not_found", 404],
      ["forbidden", 403],
    ] as const) {
      const failing = previewFixture(new EditableArtifactApplicationError(code));
      const response = await failing.app.request(url, {
        headers: { authorization: await bearer() },
      });
      expect(response.status).toBe(status);
    }
  });

  test("is unavailable on a deployment without the artifact engine", async () => {
    const response = await routeFixture().app.request(url, {
      headers: { authorization: await bearer() },
    });
    expect(response.status).toBe(503);
  });
});

describe("editable artifact Office import route", () => {
  test("derives the verified import server-side from one ready workspace file", async () => {
    const fixture = routeFixture();
    const response = await importArtifact(
      fixture,
      await bearer({
        principalKind: "agent_attempt",
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        attemptId: ATTEMPT_ID,
        executionGeneration: 7,
      }),
    );

    expect(response.status).toBe(201);
    expect(fixture.officeImportCalls).toHaveLength(1);
    expect(fixture.officeImportCalls[0]).toMatchObject({
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      fileId: FILE_ID,
      modality: "spreadsheet",
    });
    expect(fixture.importCalls).toHaveLength(1);
    expect(fixture.importCalls[0]).toMatchObject({
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      actor: {
        kind: "agent",
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        attemptId: ATTEMPT_ID,
        generation: 7,
      },
      modality: "spreadsheet",
      title: "Imported forecast",
      originalImport: {
        fileId: FILE_ID,
        byteSize: 4_096,
        contentHash: `sha256:${"a".repeat(64)}`,
      },
      snapshot: {
        coveredHeadSequence: 0,
        coveredCausalFrontier: [{ replicaId: REPLICA_ID, counter: 4 }],
      },
    });
    expect(await response.json()).toMatchObject({ id: ARTIFACT_ID, modality: "spreadsheet" });
  });

  test("requires both artifact edit and retained-file read authority", async () => {
    const fixture = routeFixture();
    const response = await importArtifact(
      fixture,
      await bearer({ permissions: ["artifacts:publish"] }),
    );
    expect(response.status).toBe(403);
    expect(fixture.officeImportCalls).toHaveLength(0);
    expect(fixture.importCalls).toHaveLength(0);
  });

  test("maps typed source failures and rejects the removed client snapshot shape", async () => {
    const missing = routeFixture();
    missing.officeImportError.value = new EditableArtifactOfficeImportError("invalid_source");
    expect((await importArtifact(missing, await bearer())).status).toBe(422);
    expect(missing.importCalls).toHaveLength(0);

    const refused = routeFixture();
    refused.officeImportError.value = new EditableArtifactOfficeImportError(
      "unsupported_content",
      "Spreadsheet pictures are not supported",
    );
    const refusedResponse = await importArtifact(refused, await bearer());
    expect(refusedResponse.status).toBe(422);
    expect(await refusedResponse.text()).toContain(
      "cannot be imported as this artifact modality. Reason: Spreadsheet pictures are not supported",
    );

    const changed = routeFixture();
    changed.officeImportError.value = new EditableArtifactOfficeImportError("source_changed");
    expect((await importArtifact(changed, await bearer())).status).toBe(409);
    expect(changed.importCalls).toHaveLength(0);

    for (const code of ["busy", "interrupted"] as const) {
      const again = routeFixture();
      again.officeImportError.value = new EditableArtifactOfficeImportError(code, "Try again.");
      const againResponse = await importArtifact(again, await bearer());
      expect(againResponse.status).toBe(503);
      expect(await againResponse.text()).toBe("Try again.");
      expect(again.importCalls).toHaveLength(0);
    }

    const legacyShape = routeFixture();
    const body = JSON.parse(importBody()) as Record<string, unknown>;
    body.snapshot = { blobReference: "private/arbitrary" };
    expect((await importArtifact(legacyShape, await bearer(), JSON.stringify(body))).status).toBe(
      422,
    );
    expect(legacyShape.officeImportCalls).toHaveLength(0);
    expect(legacyShape.importCalls).toHaveLength(0);
  });

  test("does not misclassify an importer infrastructure failure as invalid input", async () => {
    const fixture = routeFixture();
    fixture.officeImportError.value = new Error("database unavailable");
    const response = await importArtifact(fixture, await bearer());
    expect(response.status).toBe(500);
    expect(fixture.officeImportCalls).toHaveLength(1);
    expect(fixture.importCalls).toHaveLength(0);
  });

  test("passes the requested modality to the trusted importer", async () => {
    const fixture = routeFixture();
    const response = await importArtifact(
      fixture,
      await bearer(),
      importBody({ modality: "document" }),
    );
    expect(response.status).toBe(201);
    expect(fixture.officeImportCalls[0]).toMatchObject({ modality: "document" });
    expect(fixture.importCalls[0]).toMatchObject({
      modality: "document",
      snapshot: { modality: "document" },
    });
  });

  test("an artifact imported from an Only me file starts Only me", async () => {
    const fixture = routeFixture({ sourcePrivate: true });
    const response = await importArtifact(fixture, await bearer());
    expect(response.status).toBe(201);
    expect(fixture.audienceCalls).toEqual([
      { kind: "resolveNew", requested: undefined, sourcePrivate: true },
    ]);
    expect(fixture.importCalls[0]?.audience).toEqual({
      visibility: "user_private",
      ownerSubjectId: "user:artifact-test",
    });
  });
});

describe("editable artifact audience route", () => {
  const put = async (
    fixture: RecordedApplication,
    body: unknown,
    authorization?: string,
  ): Promise<Response> =>
    await fixture.app.request(
      `http://api.test/v1/workspaces/${WORKSPACE_ID}/editable-artifacts/${ARTIFACT_ID}/visibility`,
      {
        method: "PUT",
        headers: {
          authorization: authorization ?? (await bearer()),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );

  test("its owner shares it with the workspace or limits it to themselves", async () => {
    const fixture = routeFixture({ modality: "document" });
    const limited = await put(fixture, { visibility: "private" });
    expect(limited.status).toBe(200);
    expect(limited.headers.get("cache-control")).toBe("private, no-store");
    expect(await limited.json()).toMatchObject({
      id: ARTIFACT_ID,
      modality: "document",
      visibility: "private",
      ownedByViewer: true,
    });
    const shared = await put(fixture, { visibility: "workspace" });
    expect(await shared.json()).toMatchObject({ visibility: "workspace", ownedByViewer: true });
    expect(fixture.audienceCalls).toEqual([
      { kind: "change", artifactId: ARTIFACT_ID, requested: "private" },
      { kind: "change", artifactId: ARTIFACT_ID, requested: "workspace" },
    ]);
  });

  test("someone who does not own it cannot change it", async () => {
    const fixture = routeFixture({ audienceChange: "not_owner" });
    const response = await put(fixture, { visibility: "private" });
    expect(response.status).toBe(403);
  });

  test("an agent, key or service cannot change it", async () => {
    const fixture = routeFixture({ audienceChange: "refused" });
    const response = await put(fixture, { visibility: "workspace" });
    expect(response.status).toBe(403);
  });

  test("someone else's Only me artifact answers like a missing one", async () => {
    const fixture = routeFixture();
    fixture.failWith.value = new EditableArtifactApplicationError("forbidden");
    const response = await put(fixture, { visibility: "workspace" });
    expect(response.status).toBe(404);
    expect(fixture.audienceCalls).toEqual([]);
  });

  test("asks for a valid choice", async () => {
    const fixture = routeFixture();
    for (const body of [{}, { visibility: "everyone" }, { visibility: "private", extra: 1 }]) {
      const response = await put(fixture, body);
      expect(response.status).toBe(422);
    }
    expect(fixture.audienceCalls).toEqual([]);
  });

  test("needs permission to publish artifacts", async () => {
    const fixture = routeFixture();
    const response = await put(
      fixture,
      { visibility: "workspace" },
      await bearer({ permissions: ["artifacts:read"] }),
    );
    expect(response.status).toBe(403);
    expect(fixture.audienceCalls).toEqual([]);
  });
});

describe("editable artifact live-ticket route", () => {
  test("keeps the API available while the uncomposed artifact engine fails closed", async () => {
    const fixture = routeFixture({ uncomposed: true });
    const response = await mint(fixture, { authorization: await bearer() });
    expect(response.status).toBe(503);
    expect(fixture.calls).toHaveLength(0);
  });

  test("authenticates before reading or validating the request", async () => {
    const fixture = routeFixture();
    const response = await mint(fixture, {
      artifactId: "not-an-artifact-id",
      body: "x".repeat(EDITABLE_ARTIFACT_LIVE_TICKET_REQUEST_MAX_BYTES + 1),
    });
    expect(response.status).toBe(401);
    expect(fixture.calls).toHaveLength(0);
  });

  test("derives human authority and passes a bounded immutable request to the application", async () => {
    const fixture = routeFixture();
    const response = await mint(fixture, {
      authorization: await bearer({ permissions: ["artifacts:read"] }),
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      artifactId: ARTIFACT_ID,
      modality: "spreadsheet",
      replicaId: REPLICA_ID,
      token: "ticket.valid_value",
      protocolVersion: 2,
    });
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0]).toMatchObject({
      artifactId: ARTIFACT_ID,
      modality: "spreadsheet",
      liveProtocolVersion: 2,
      kernelVersion: "artifact-kernel-1",
      modelSchemaVersion: 2,
      snapshotVersion: 2,
      commandProtocolVersion: 2,
      committedTransactionProtocolVersion: 2,
      scope: { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID },
      actor: {
        kind: "human",
        subjectId: "user:artifact-test",
        replicaId: REPLICA_ID,
      },
    });
    expect(Object.isFrozen(fixture.calls[0]!.scope)).toBe(true);
    expect(Object.isFrozen(fixture.calls[0]!.actor)).toBe(true);
  });

  test("accepts the real kernel identity budget and rejects one byte beyond it", async () => {
    const accepted = routeFixture();
    const acceptedResponse = await mint(accepted, {
      authorization: await bearer(),
      body: ticketBody({ kernelVersion: "k".repeat(512) }),
    });
    expect(acceptedResponse.status).toBe(201);
    expect(accepted.calls[0]?.kernelVersion).toBe("k".repeat(512));

    const rejected = routeFixture();
    const rejectedResponse = await mint(rejected, {
      authorization: await bearer(),
      body: ticketBody({ kernelVersion: "k".repeat(513) }),
    });
    expect(rejectedResponse.status).toBe(422);
    expect(rejected.calls).toHaveLength(0);
  });

  test.each(["document", "presentation"] as const)(
    "preserves durable %s modality in the live ticket response",
    async (modality) => {
      const fixture = routeFixture({ modality });
      const response = await mint(fixture, {
        authorization: await bearer(),
        body: ticketBody({
          modality,
          modelSchemaVersion: 1,
          snapshotVersion: 1,
          commandProtocolVersion: 1,
          committedTransactionProtocolVersion: 1,
        }),
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        artifactId: ARTIFACT_ID,
        modality,
        replicaId: REPLICA_ID,
        protocolVersion: 2,
      });
    },
  );

  test("rejects an application ticket for a different protocol version", async () => {
    const fixture = routeFixture({ ticketProtocolVersion: 1 });
    const response = await mint(fixture, { authorization: await bearer() });
    expect(response.status).toBe(500);
  });

  test("derives exact signed agent-attempt authority", async () => {
    const fixture = routeFixture();
    const response = await mint(fixture, {
      authorization: await bearer({
        principalKind: "agent_attempt",
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        attemptId: ATTEMPT_ID,
        executionGeneration: 7,
      }),
    });

    expect(response.status).toBe(201);
    expect(fixture.calls[0]!.actor).toEqual({
      kind: "agent",
      subjectId: "user:artifact-test",
      replicaId: REPLICA_ID,
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      attemptId: ATTEMPT_ID,
      generation: 7,
    });
  });

  test("rejects unknown body fields instead of accepting client-authored authority", async () => {
    const fixture = routeFixture();
    const response = await mint(fixture, {
      authorization: await bearer(),
      body: ticketBody({ actor: { kind: "service", subjectId: "forged" } }),
    });
    expect(response.status).toBe(422);
    expect(fixture.calls).toHaveLength(0);
  });

  test("enforces its own body byte ceiling even without global middleware", async () => {
    const fixture = routeFixture();
    const response = await mint(fixture, {
      authorization: await bearer(),
      body: JSON.stringify({
        padding: "x".repeat(EDITABLE_ARTIFACT_LIVE_TICKET_REQUEST_MAX_BYTES),
      }),
    });
    expect(response.status).toBe(413);
    expect(fixture.calls).toHaveLength(0);
  });

  test("maps deliberate application errors to stable HTTP statuses", async () => {
    const cases = [
      ["not_found", 404],
      ["forbidden", 403],
      ["conflict", 409],
      ["unsupported_protocol", 409],
      ["limit_exceeded", 429],
      ["unavailable", 503],
    ] as const;

    for (const [code, status] of cases) {
      const fixture = routeFixture();
      fixture.failWith.value = new EditableArtifactApplicationError(code);
      const response = await mint(fixture, { authorization: await bearer() });
      expect(response.status).toBe(status);
      expect(fixture.calls).toHaveLength(1);
    }
  });

  test("maps a production compatibility mismatch to a non-retryable conflict", async () => {
    const fixture = routeFixture();
    fixture.failWith.value = new EditableArtifactCompatibilityError();
    const response = await mint(fixture, { authorization: await bearer() });
    expect(response.status).toBe(409);
  });
});

describe("editableArtifactActorForGrant", () => {
  test("maps service and key principals without trusting client actor fields", () => {
    const base = {
      workspaceId: WORKSPACE_ID,
      accountId: ACCOUNT_ID,
      subjectId: "host:automation",
      permissions: ["workspace:read"] as Permission[],
    };
    expect(
      editableArtifactActorForGrant(
        {
          ...base,
          principalKind: "service",
          serviceInitiator: { kind: "service", subjectId: "calendar-sync" },
        },
        REPLICA_ID,
      ),
    ).toEqual({
      kind: "service",
      subjectId: "host:automation",
      replicaId: REPLICA_ID,
      service: "delegated_service",
    });
    expect(
      editableArtifactActorForGrant(
        { ...base, subjectId: "api_key:123", principalKind: "api_key" },
        REPLICA_ID,
      ),
    ).toEqual({
      kind: "service",
      subjectId: "api_key:123",
      replicaId: REPLICA_ID,
      service: "api_key",
    });
    expect(
      editableArtifactActorForGrant(
        {
          ...base,
          subjectId: "api_key:00000000-0000-4000-8000-000000000001",
          principalKind: "service",
          serviceInitiator: { kind: "service", subjectId: "api_key" },
        },
        REPLICA_ID,
      ),
    ).toEqual({
      kind: "service",
      subjectId: "api_key:00000000-0000-4000-8000-000000000001",
      replicaId: REPLICA_ID,
      service: "delegated_service",
    });
  });

  test("fails closed for missing or contradictory principal provenance", () => {
    const grant = {
      workspaceId: WORKSPACE_ID,
      accountId: ACCOUNT_ID,
      subjectId: "user:artifact-test",
      permissions: ["workspace:read"] as Permission[],
    } satisfies AccessGrant;
    expect(() => editableArtifactActorForGrant(grant, REPLICA_ID)).toThrow();
    expect(() =>
      editableArtifactActorForGrant(
        {
          ...grant,
          principalKind: "human_session",
          metadata: { attemptId: ATTEMPT_ID },
        },
        REPLICA_ID,
      ),
    ).toThrow();
  });
});
