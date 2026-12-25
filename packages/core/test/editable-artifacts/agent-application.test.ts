import { describe, expect, test } from "bun:test";
import {
  encodeSpreadsheetMetadataKernelProjection,
  encodeDocumentArtifactQueryResponse,
  spreadsheetSheetId,
} from "@opengeni/contracts/editable-artifacts";

import {
  EditableArtifactAgentApplication,
  type EditableArtifactAgentApplicationDependencies,
} from "../../src/domain/editable-artifacts/agent-application";
import {
  EditableArtifactDurableExportError,
  unsupportedEditableArtifactExport,
  describeEditableArtifactExportFormats,
  type EditableArtifactDurableExportService,
  type EditableArtifactMaterializationJob,
  type EditableArtifactPinnedVersion,
} from "../../src/domain/editable-artifacts/durable-export";
import {
  editableArtifactId,
  editableArtifactClientTransactionId,
  editableArtifactContentHash,
  editableArtifactReplicaId,
  type EditableArtifactActor,
} from "../../src/domain/editable-artifacts/types";
import {
  artifactFixture,
  artifactId,
  initialStateHash,
  scope,
  snapshotRequest,
  stableHex,
  transactionRequest,
} from "./fixtures";

const sessionId = "64f8c722-463d-418e-b586-60f981269bb5";
const agentActor: EditableArtifactActor = Object.freeze({
  kind: "agent",
  subjectId: "worker:first-party-mcp",
  replicaId: editableArtifactReplicaId("aaaabbbbccccdddd"),
  sessionId,
  turnId: "aa9345e2-b40b-4c49-9d68-9a8dd560ae30",
  attemptId: "ee36aa8f-6421-4daf-9442-5157f8616ba0",
  generation: 1,
});

describe("editable artifact agent application", () => {
  test.each([0, 1, 8, 9, 20, 64])(
    "lists %i artifacts in ordered bounded batches",
    async (count) => {
      const fixture = await artifactFixture();
      const artifact = await fixture.store.getArtifact(scope, artifactId);
      if (!artifact) throw new Error("missing fixture artifact");
      const ids = Array.from({ length: count }, (_, index) =>
        editableArtifactId((index + 1).toString(16).padStart(32, "0")),
      );
      const batches: string[][] = [];
      let pending = false;
      fixture.service.getArtifacts = async (input) => {
        expect(pending).toBe(false);
        pending = true;
        expect(input.scope).toEqual(scope);
        expect(input.actor).toEqual(agentActor);
        expect(input.artifactIds.length).toBeLessThanOrEqual(8);
        batches.push([...input.artifactIds]);
        await Promise.resolve();
        pending = false;
        return input.artifactIds.map((id) => ({
          status: "fulfilled" as const,
          value: { ...artifact, id },
        }));
      };
      const application = applicationFor(fixture.service, {
        listArtifactIds: async () => ids,
        touch: async () => undefined,
      });
      const result = await application.list({ scope, actor: agentActor, sessionId });
      expect(result.map((item) => item.id)).toEqual(ids);
      expect(batches.flat()).toEqual(ids);
      expect(batches).toHaveLength(Math.ceil(count / 8));
      expect(Object.isFrozen(result)).toBe(true);
    },
  );

  test("list skips denied and missing items but propagates the first other failure before another batch", async () => {
    const fixture = await artifactFixture();
    const artifact = await fixture.store.getArtifact(scope, artifactId);
    if (!artifact) throw new Error("missing fixture artifact");
    const { EditableArtifactNotFoundError, EditableArtifactForbiddenError } =
      await import("../../src/domain/editable-artifacts/errors");
    let calls = 0;
    const failure = new Error("metadata storage unavailable");
    fixture.service.getArtifacts = async () => {
      calls++;
      return [
        { status: "rejected", reason: new EditableArtifactNotFoundError() },
        { status: "rejected", reason: new EditableArtifactForbiddenError("read") },
        { status: "fulfilled", value: artifact },
        ...Array.from({ length: 5 }, () => ({ status: "fulfilled" as const, value: artifact })),
      ];
    };
    const application = applicationFor(fixture.service, {
      listArtifactIds: async () => Array(8).fill(artifactId),
      touch: async () => undefined,
    });
    expect(await application.list({ scope, actor: agentActor, sessionId })).toHaveLength(6);
    fixture.service.getArtifacts = async () => {
      calls++;
      return [
        { status: "rejected", reason: new EditableArtifactForbiddenError("read") },
        { status: "rejected", reason: failure },
        { status: "rejected", reason: new Error("later failure must not mask first") },
        ...Array.from({ length: 5 }, () => ({ status: "fulfilled" as const, value: artifact })),
      ];
    };
    const failing = applicationFor(fixture.service, {
      listArtifactIds: async () => Array(9).fill(artifactId),
      touch: async () => undefined,
    });
    await expect(failing.list({ scope, actor: agentActor, sessionId })).rejects.toBe(failure);
    expect(calls).toBe(2);
  });

  test("mints document inspection proof only after successful native query and decode", async () => {
    const fixture = await artifactFixture({ seed: false });
    let malformed = false;
    let recorderFails = false;
    const proofs: Array<{ queryKind: string; headSequence: number; stateHash: string }> = [];
    const receiptId = "11111111-1111-4111-8111-111111111111";
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      associations: { listArtifactIds: async () => [], touch: async () => {} },
      exports: {} as EditableArtifactDurableExportService,
      officeImports: {
        prepare: async () => {
          throw new Error("unused");
        },
      },
      workspaceFiles: {
        ensureMaterializationFile: async () => {
          throw new Error("unused");
        },
      },
      inspector: {
        query: async () =>
          malformed
            ? new Uint8Array([0])
            : encodeDocumentArtifactQueryResponse({
                revision: 0n,
                items: [],
                nextCursor: null,
                truncated: false,
                projectedTextUtf16: 0,
                projectedTableCells: 0,
              }),
      },
      recordInspection: async ({ artifact, queryKind, queryHash }) => {
        expect(queryHash).toHaveLength(64);
        if (recorderFails) throw new Error("document changed during receipt recording");
        proofs.push({
          queryKind,
          headSequence: artifact.headSequence,
          stateHash: artifact.stateHash,
        });
        return receiptId;
      },
    });
    const document = await application.create({
      scope,
      actor: agentActor,
      sessionId,
      idempotencyKey: editableArtifactClientTransactionId("report-inspection"),
      modality: "document",
      title: "Report",
    });
    expect(document.artifactReference).toBe(`[Open report](artifact:${document.id})`);
    expect(
      await application.get({
        scope,
        actor: agentActor,
        sessionId,
        artifactId: document.id as never,
      }),
    ).toEqual(document);
    const input = {
      scope,
      actor: agentActor,
      sessionId,
      artifactId: document.id as never,
      request: {
        modality: "document" as const,
        query: {
          kind: "body" as const,
          startBlock: 0,
          limits: { maxItems: 10, maxTextUtf16: 1000, maxTableCells: 100 },
        },
      },
    };
    expect(await application.inspect(input)).toMatchObject({
      artifact: document,
      inspectionReceiptId: receiptId,
    });
    expect(proofs).toEqual([
      { queryKind: "body", headSequence: document.headSequence, stateHash: document.stateHash },
    ]);
    malformed = true;
    await expect(application.inspect(input)).rejects.toThrow();
    expect(proofs).toHaveLength(1);
    malformed = false;
    recorderFails = true;
    await expect(application.inspect(input)).rejects.toThrow("changed during receipt");
    expect(proofs).toHaveLength(1);
  });

  test("draws a document's card picture from bounded reads, leaving no trace", async () => {
    const fixture = await artifactFixture({ seed: false });
    const queries: number[] = [];
    let recorded = 0;
    let touched = 0;
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      associations: {
        listArtifactIds: async () => [],
        touch: async () => {
          touched += 1;
        },
      },
      exports: {} as EditableArtifactDurableExportService,
      officeImports: {
        prepare: async () => {
          throw new Error("unused");
        },
      },
      workspaceFiles: {
        ensureMaterializationFile: async () => {
          throw new Error("unused");
        },
      },
      inspector: {
        query: async ({ queryBytes }) => {
          queries.push(queryBytes.byteLength);
          return encodeDocumentArtifactQueryResponse({
            revision: 0n,
            items:
              queries.length === 1
                ? []
                : [
                    {
                      kind: "paragraph",
                      id: `p/${"1".repeat(16)}${"0".repeat(15)}1`,
                      runs: [{ text: "Launch plan <draft>", style: {} }],
                      style: { headingLevel: 1 },
                    } as never,
                  ],
            nextCursor: null,
            truncated: false,
            projectedTextUtf16: queries.length === 1 ? 0 : 19,
            projectedTableCells: 0,
          });
        },
      },
      recordInspection: async () => {
        recorded += 1;
        return "11111111-1111-4111-8111-111111111111";
      },
    });
    const document = await application.create({
      scope,
      actor: agentActor,
      sessionId,
      idempotencyKey: editableArtifactClientTransactionId("picture"),
      modality: "document",
      title: "Plan",
    });
    touched = 0;
    const humanActor: EditableArtifactActor = Object.freeze({
      kind: "human",
      subjectId: "user:viewer",
      replicaId: editableArtifactReplicaId("1111222233334444"),
    });
    const picture = await application.preview({
      scope,
      actor: humanActor,
      artifactId: document.id as never,
    });
    expect(picture.artifact).toMatchObject({ id: document.id, stateHash: document.stateHash });
    expect(picture.tag).toBe(`${document.stateHash}.1`);
    expect(picture.svg).toContain(">Launch plan &lt;draft&gt;</text>");
    // A summary for the page, then one bounded body read.
    expect(queries).toHaveLength(2);
    expect(recorded).toBe(0);
    expect(touched).toBe(0);
    // A caller holding the current picture gets no new one, and nothing is reconstructed.
    const unchanged = await application.preview({
      scope,
      actor: humanActor,
      artifactId: document.id as never,
      knownTag: picture.tag,
    });
    expect(unchanged).toMatchObject({ tag: picture.tag, svg: null });
    expect(queries).toHaveLength(2);
    // A picture from another state or drawing version is drawn again.
    const stale = await application.preview({
      scope,
      actor: humanActor,
      artifactId: document.id as never,
      knownTag: `${document.stateHash}.0`,
    });
    expect(stale.svg).toContain("Launch plan");
    expect(queries).toHaveLength(4);
  });
  for (const bound of [
    new RangeError("Spreadsheet workbook metadata exceeds maxSheets"),
    new Error("[ARTIFACT_LIMIT] spreadsheet query response exceeds a safety bound"),
  ])
    test(`a workbook beyond the picture's bounds draws an empty grid instead of failing (${bound.name})`, async () => {
      const fixture = await artifactFixture({ seed: false });
      let queries = 0;
      const application = new EditableArtifactAgentApplication({
        domain: fixture.service,
        associations: { listArtifactIds: async () => [], touch: async () => {} },
        exports: {} as EditableArtifactDurableExportService,
        officeImports: {
          prepare: async () => {
            throw new Error("unused");
          },
        },
        workspaceFiles: {
          ensureMaterializationFile: async () => {
            throw new Error("unused");
          },
        },
        inspector: {
          query: async () => {
            queries += 1;
            throw bound;
          },
        },
        recordInspection: async () => "11111111-1111-4111-8111-111111111111",
      });
      const workbook = await application.create({
        scope,
        actor: agentActor,
        sessionId,
        idempotencyKey: editableArtifactClientTransactionId("wide-workbook"),
        modality: "spreadsheet",
        title: "Ledger",
      });
      const picture = await application.preview({
        scope,
        actor: agentActor,
        artifactId: workbook.id as never,
      });
      expect(picture.svg).toStartWith("<svg");
      expect(picture.tag).toBe(`${workbook.stateHash}.1`);
      expect(queries).toBe(1);
    });
  test("a workbook the inspector fails to read fails the picture instead of caching an empty grid", async () => {
    const fixture = await artifactFixture({ seed: false });
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      associations: { listArtifactIds: async () => [], touch: async () => {} },
      exports: {} as EditableArtifactDurableExportService,
      officeImports: {
        prepare: async () => {
          throw new Error("unused");
        },
      },
      workspaceFiles: {
        ensureMaterializationFile: async () => {
          throw new Error("unused");
        },
      },
      inspector: {
        query: async () => {
          throw new Error("inspector unavailable");
        },
      },
      recordInspection: async () => "11111111-1111-4111-8111-111111111111",
    });
    const workbook = await application.create({
      scope,
      actor: agentActor,
      sessionId,
      idempotencyKey: editableArtifactClientTransactionId("down-workbook"),
      modality: "spreadsheet",
      title: "Ledger",
    });
    await expect(
      application.preview({ scope, actor: agentActor, artifactId: workbook.id as never }),
    ).rejects.toThrow("inspector unavailable");
  });
  test("routes direct commands through the authoritative domain and recovers a lost response", async () => {
    const fixture = await artifactFixture();
    const touched: string[] = [];
    const application = applicationFor(fixture.service, {
      listArtifactIds: async () => [artifactId],
      touch: async ({ artifactId: touchedId }) => {
        touched.push(touchedId);
      },
    });
    const batch = {
      modality: "spreadsheet" as const,
      commands: [
        {
          kind: "sheet.create" as const,
          sheetId: spreadsheetSheetId(stableHex(0x77, 1)),
          name: "Forecast",
          after: null,
        },
      ],
    };
    const clientTransactionId = editableArtifactClientTransactionId("artifact-operation-1");

    const first = await application.apply({
      scope,
      actor: agentActor,
      sessionId,
      artifactId,
      clientTransactionId,
      expectedHeadSequence: 0,
      expectedStateHash: initialStateHash,
      batch,
    });
    const replay = await application.apply({
      scope,
      actor: agentActor,
      sessionId,
      artifactId,
      clientTransactionId,
      expectedHeadSequence: 0,
      expectedStateHash: initialStateHash,
      batch,
    });

    expect(first.transaction).toMatchObject({ replayed: false, sequenceStart: 1, sequenceEnd: 1 });
    expect(replay.transaction).toEqual({ ...first.transaction, replayed: true });
    expect(fixture.kernel.calls).toHaveLength(1);
    expect(touched).toEqual([artifactId, artifactId]);

    await expect(
      application.apply({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        clientTransactionId,
        expectedHeadSequence: 0,
        expectedStateHash: initialStateHash,
        batch: {
          ...batch,
          commands: [{ ...batch.commands[0]!, name: "Different" }],
        },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(fixture.kernel.calls).toHaveLength(1);

    await expect(
      application.apply({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        clientTransactionId,
        expectedHeadSequence: 0,
        expectedStateHash: `sha256:${"f".repeat(64)}`,
        batch,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(fixture.kernel.calls).toHaveLength(1);

    const competingActor: EditableArtifactActor = {
      kind: "human",
      subjectId: "human:competing",
      replicaId: editableArtifactReplicaId("1111222233334444"),
    };
    const beforeCompetingEdit = await fixture.service.getArtifact({
      scope,
      actor: competingActor,
      artifactId,
    });
    const competingRequest = await transactionRequest(fixture.service, {
      actor: competingActor,
      observedHeadSequence: beforeCompetingEdit.headSequence,
      causalBase: beforeCompetingEdit.causalFrontier,
      clientTransactionId: editableArtifactClientTransactionId("competing-after-replay"),
    });
    await fixture.service.applyTransaction({
      scope,
      actor: competingActor,
      artifactId,
      request: {
        intentBytes: competingRequest.intentBytes,
        requestHash: competingRequest.requestHash,
        expectedHead: {
          sequence: beforeCompetingEdit.headSequence,
          stateHash: beforeCompetingEdit.stateHash,
        },
      },
    });
    const current = await fixture.service.getArtifact({
      scope,
      actor: agentActor,
      artifactId,
    });
    await expect(
      application.apply({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        clientTransactionId,
        expectedHeadSequence: current.headSequence,
        expectedStateHash: current.stateHash,
        batch,
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(fixture.kernel.calls).toHaveLength(2);
  });

  test("rejects an edit when the inspected head changed", async () => {
    const fixture = await artifactFixture();
    const competingActor: EditableArtifactActor = {
      kind: "human",
      subjectId: "human:competing",
      replicaId: editableArtifactReplicaId("1111222233334444"),
    };
    const application = applicationFor(fixture.service, {
      listArtifactIds: async () => [],
      touch: async () => undefined,
    });
    const competing = await fixture.service.applyTransaction({
      scope,
      actor: competingActor,
      artifactId,
      request: await transactionRequest(fixture.service, {
        actor: competingActor,
        clientTransactionId: editableArtifactClientTransactionId("competing-edit"),
      }),
    });
    expect(competing.receipt.sequenceEnd).toBe(1);

    await expect(
      application.apply({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        clientTransactionId: editableArtifactClientTransactionId("stale-agent-edit"),
        expectedHeadSequence: 0,
        expectedStateHash: initialStateHash,
        batch: {
          modality: "spreadsheet",
          commands: [
            {
              kind: "sheet.create",
              sheetId: spreadsheetSheetId(stableHex(0x77, 2)),
              name: "Stale",
              after: null,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "stale_base" });
  });

  test("lists only session-linked artifacts and rejects an unbound agent context", async () => {
    const fixture = await artifactFixture();
    const application = applicationFor(fixture.service, {
      listArtifactIds: async ({ sessionId: listedSessionId }) => {
        expect(listedSessionId).toBe(sessionId);
        return [artifactId];
      },
      touch: async () => undefined,
    });

    await expect(application.list({ scope, actor: agentActor, sessionId })).resolves.toMatchObject([
      { id: artifactId, title: "Budget", modality: "spreadsheet" },
    ]);
    await expect(
      application.list({
        scope,
        actor: { ...agentActor, sessionId: crypto.randomUUID() },
        sessionId,
      }),
    ).rejects.toThrow("not bound to its attempt session");
  });

  test("creates, imports, gets, and inspects through one shared application boundary", async () => {
    const fixture = await artifactFixture({ seed: false });
    const touched: string[] = [];
    const generatedSnapshot = snapshotRequest({
      coveredHeadSequence: 0,
      coveredCausalFrontier: [],
      stateHash: initialStateHash,
    });
    const {
      snapshotId: _snapshotId,
      verifiedAt: _verifiedAt,
      ...importSnapshot
    } = generatedSnapshot;
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      associations: {
        listArtifactIds: async () => [],
        touch: async ({ artifactId: touchedId }) => {
          touched.push(touchedId);
        },
      },
      exports: {} as EditableArtifactDurableExportService,
      officeImports: {
        prepare: async ({ fileId, modality }) => {
          expect(fileId).toBe("60000000-0000-4000-8000-000000000006");
          expect(modality).toBe("spreadsheet");
          return {
            originalImport: {
              fileId,
              blobReference: "blob:original",
              byteSize: 100,
              contentHash: editableArtifactContentHash(`sha256:${"a".repeat(64)}`),
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              leftOut: ["comments", "charts"],
              formulaValues: {
                saved: { cells: ["Budget!D2:D50"], more: 3 },
                empty: { cells: [], more: 0 },
              },
            },
            snapshot: importSnapshot,
          };
        },
      },
      inspector: {
        query: async () =>
          encodeSpreadsheetMetadataKernelProjection({
            revision: 0n,
            modeledFeatures: { dimensions: false, hidden: false, merges: false },
            sheets: [],
          }),
      },
      workspaceFiles: {
        ensureMaterializationFile: async () => Promise.reject(new Error("unused")),
      },
    });

    const created = await application.create({
      scope,
      actor: agentActor,
      sessionId,
      idempotencyKey: editableArtifactClientTransactionId("create-through-agent"),
      modality: "document",
      title: "Plan",
    });
    const { importLeftOut, importFormulaValues, ...imported } = await application.import({
      scope,
      actor: agentActor,
      sessionId,
      idempotencyKey: editableArtifactClientTransactionId("import-through-agent"),
      fileId: "60000000-0000-4000-8000-000000000006",
      modality: "spreadsheet",
      title: "Forecast",
    });
    // Only the import itself says what it left out; later reads stay as they were.
    expect(importLeftOut).toEqual(["comments", "charts"]);
    expect(importFormulaValues?.saved).toEqual({ cells: ["Budget!D2:D50"], more: 3 });
    await expect(
      application.get({
        scope,
        actor: agentActor,
        sessionId,
        artifactId: imported.id as never,
      }),
    ).resolves.toEqual(imported);
    await expect(
      application.inspect({
        scope,
        actor: agentActor,
        sessionId,
        artifactId: imported.id as never,
        request: {
          modality: "spreadsheet",
          query: { kind: "workbook-metadata", query: { maxSheets: 10, maxBytes: 4096 } },
        },
      }),
    ).resolves.toMatchObject({
      artifact: imported,
      projection: { kind: "workbook-metadata", projection: { sheets: [] } },
    });

    expect(created).toMatchObject({ modality: "document", title: "Plan" });
    expect(imported).toMatchObject({ modality: "spreadsheet", title: "Forecast" });
    expect(touched).toEqual([created.id, imported.id, imported.id, imported.id]);
  });

  test("a deleted (archived) artifact reads as missing to agents", async () => {
    const fixture = await artifactFixture();
    const artifact = await fixture.store.getArtifact(scope, artifactId);
    if (!artifact) throw new Error("missing fixture artifact");
    const archived = { ...artifact, lifecycle: "archived" as const };
    fixture.service.getArtifact = async () => archived;
    fixture.service.readCurrentKernelState = async () =>
      ({ modality: archived.modality, artifact: archived }) as never;
    const application = applicationFor(fixture.service, {
      listArtifactIds: async () => [],
      touch: async () => undefined,
    });
    const context = { scope, actor: agentActor, sessionId, artifactId: artifactId as never };
    await expect(application.get(context)).rejects.toMatchObject({ code: "not_found" });
    await expect(
      application.inspect({
        ...context,
        request: {
          modality: archived.modality,
          query: { kind: "workbook-metadata", query: { maxSheets: 1, maxBytes: 1024 } },
        } as never,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      application.startExport({ ...context, idempotencyKey: "export", format: "docx" } as never),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      application.exportStatus({ ...context, versionId: "v", jobId: "j" } as never),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  test("pins one immutable head, materializes it, and promotes the result as a workspace file", async () => {
    const fixture = await artifactFixture();
    const versionId = stableHex(0x88, 1);
    const jobId = stableHex(0x88, 2);
    const resultId = stableHex(0x88, 3);
    const now = "2026-08-10T12:00:00.000Z";
    const version: EditableArtifactPinnedVersion = Object.freeze({
      scope,
      artifactId,
      id: versionId,
      modality: "spreadsheet",
      snapshotId: stableHex(0x88, 4),
      headSequence: 0,
      causalFrontier: [],
      nativeRevision: null,
      stateHash: initialStateHash,
      name: "Export Budget",
      pinned: true,
      createdBySubjectId: agentActor.subjectId,
      createdAt: now,
    });
    const pendingJob: EditableArtifactMaterializationJob = Object.freeze({
      scope,
      artifactId,
      id: jobId,
      versionId,
      inputSnapshotId: version.snapshotId,
      targetHeadSequence: version.headSequence,
      stateHash: version.stateHash,
      format: "xlsx",
      state: "pending",
      attemptCount: 0,
      errorCode: null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      result: null,
    });
    const succeededJob: EditableArtifactMaterializationJob = Object.freeze({
      ...pendingJob,
      state: "succeeded",
      attemptCount: 1,
      startedAt: now,
      completedAt: now,
      result: Object.freeze({
        id: resultId,
        byteSize: 123,
        contentHash: editableArtifactContentHash(`sha256:${"b".repeat(64)}`),
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        verifiedAt: now,
        createdAt: now,
      }),
    });
    const pinCalls: Array<Parameters<EditableArtifactDurableExportService["pinVersion"]>[0]> = [];
    const enqueueCalls: Array<
      Parameters<EditableArtifactDurableExportService["enqueueMaterialization"]>[0]
    > = [];
    const statusCalls: Array<
      Parameters<EditableArtifactDurableExportService["getMaterialization"]>[0]
    > = [];
    const fileCalls: Array<
      Parameters<
        EditableArtifactAgentApplicationDependencies["workspaceFiles"]["ensureMaterializationFile"]
      >[0]
    > = [];
    const touched: string[] = [];
    const exports = {
      async preflight() {
        return {};
      },
      async pinVersion(input: (typeof pinCalls)[number]) {
        pinCalls.push(input);
        return { version, replayed: false };
      },
      async enqueueMaterialization(input: (typeof enqueueCalls)[number]) {
        enqueueCalls.push(input);
        return { job: pendingJob, replayed: false };
      },
      async getMaterialization(input: (typeof statusCalls)[number]) {
        statusCalls.push(input);
        return succeededJob;
      },
    } as unknown as EditableArtifactDurableExportService;
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      exports,
      associations: {
        listArtifactIds: async () => [],
        touch: async ({ artifactId: touchedId }) => {
          touched.push(touchedId);
        },
      },
      inspector: { query: async () => Promise.reject(new Error("unused")) },
      officeImports: { prepare: async () => Promise.reject(new Error("unused")) },
      workspaceFiles: {
        async ensureMaterializationFile(input) {
          fileCalls.push(input);
          return Object.freeze({
            fileId: "60000000-0000-4000-8000-000000000006",
            filename: input.filename,
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            sizeBytes: 123,
            sha256: "b".repeat(64),
            artifactId: input.artifact.id,
            versionId: input.versionId,
            materializationJobId: input.jobId,
            sourceHeadSequence: input.sourceHeadSequence,
            sourceStateHash: input.sourceStateHash,
          });
        },
      },
    });

    const started = await application.startExport({
      scope,
      actor: agentActor,
      sessionId,
      artifactId,
      idempotencyKey: "deliver-budget-xlsx",
      format: "xlsx",
      options: Object.freeze({ includeFormulas: true }),
    });
    expect(started).toMatchObject({
      artifact: { id: artifactId, title: "Budget" },
      versionId,
      jobId,
      sourceHeadSequence: 0,
      sourceStateHash: initialStateHash,
      state: "pending",
    });
    expect(pinCalls).toHaveLength(1);
    expect(enqueueCalls).toHaveLength(1);
    expect(pinCalls[0]!.idempotencyKey).not.toBe(enqueueCalls[0]!.idempotencyKey);
    expect(enqueueCalls[0]).toMatchObject({
      artifactId,
      versionId,
      format: "xlsx",
      options: { includeFormulas: true },
    });

    const completed = await application.exportStatus({
      scope,
      actor: agentActor,
      sessionId,
      artifactId,
      versionId,
      jobId,
    });
    expect(completed).toMatchObject({
      versionId,
      jobId,
      state: "succeeded",
      file: {
        fileId: "60000000-0000-4000-8000-000000000006",
        filename: "Budget.xlsx",
        artifactId,
        versionId,
        materializationJobId: jobId,
        sourceHeadSequence: 0,
        sourceStateHash: initialStateHash,
      },
    });
    expect(statusCalls).toHaveLength(1);
    expect(fileCalls).toEqual([
      expect.objectContaining({
        artifact: expect.objectContaining({ id: artifactId, title: "Budget" }),
        versionId,
        jobId,
        filename: "Budget.xlsx",
        sourceHeadSequence: 0,
        sourceStateHash: initialStateHash,
      }),
    ]);
    expect(touched).toEqual([artifactId, artifactId]);
  });

  test("refuses an unserved export format before pinning and names what exists", async () => {
    const fixture = await artifactFixture();
    let pinned = 0;
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      exports: {
        async preflight() {
          throw unsupportedEditableArtifactExport("spreadsheet", "pdf");
        },
        async pinVersion() {
          pinned += 1;
          throw new Error("must not pin");
        },
      } as unknown as EditableArtifactDurableExportService,
      associations: { listArtifactIds: async () => [], touch: async () => undefined },
      inspector: { query: async () => Promise.reject(new Error("unused")) },
      officeImports: { prepare: async () => Promise.reject(new Error("unused")) },
      workspaceFiles: {
        ensureMaterializationFile: async () => Promise.reject(new Error("unused")),
      },
    });
    const refusal = await application
      .startExport({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        idempotencyKey: "deliver-budget-pdf",
        format: "pdf",
      })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(EditableArtifactDurableExportError);
    expect((refusal as EditableArtifactDurableExportError).code).toBe("unsupported_format");
    expect((refusal as Error).message).toContain("cannot be exported as pdf");
    expect((refusal as Error).message).toContain("spreadsheet → xlsx");
    expect(pinned).toBe(0);
    expect(describeEditableArtifactExportFormats()).toBe(
      "Supported exports: spreadsheet → xlsx; document → docx, pdf; presentation → pptx, pdf.",
    );
  });

  test("does not create a workspace file for a mismatched export version", async () => {
    const fixture = await artifactFixture();
    let fileCalls = 0;
    const job = Object.freeze({
      scope,
      artifactId,
      id: stableHex(0x89, 1),
      versionId: stableHex(0x89, 2),
      inputSnapshotId: stableHex(0x89, 3),
      targetHeadSequence: 0,
      stateHash: initialStateHash,
      format: "xlsx" as const,
      state: "succeeded" as const,
      attemptCount: 1,
      errorCode: null,
      createdAt: "2026-08-10T12:00:00.000Z",
      startedAt: "2026-08-10T12:00:00.000Z",
      completedAt: "2026-08-10T12:00:00.000Z",
      result: Object.freeze({
        id: stableHex(0x89, 4),
        byteSize: 123,
        contentHash: editableArtifactContentHash(`sha256:${"c".repeat(64)}`),
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const,
        verifiedAt: "2026-08-10T12:00:00.000Z",
        createdAt: "2026-08-10T12:00:00.000Z",
      }),
    }) satisfies EditableArtifactMaterializationJob;
    const application = new EditableArtifactAgentApplication({
      domain: fixture.service,
      exports: {
        async getMaterialization() {
          return job;
        },
      } as unknown as EditableArtifactDurableExportService,
      associations: { listArtifactIds: async () => [], touch: async () => undefined },
      inspector: { query: async () => Promise.reject(new Error("unused")) },
      officeImports: { prepare: async () => Promise.reject(new Error("unused")) },
      workspaceFiles: {
        async ensureMaterializationFile() {
          fileCalls += 1;
          throw new Error("must not create a file");
        },
      },
    });

    await expect(
      application.exportStatus({
        scope,
        actor: agentActor,
        sessionId,
        artifactId,
        versionId: stableHex(0x89, 5),
        jobId: job.id,
      }),
    ).rejects.toThrow("Export version mismatch");
    expect(fileCalls).toBe(0);
  });
});

function applicationFor(
  domain: EditableArtifactAgentApplicationDependencies["domain"],
  associations: EditableArtifactAgentApplicationDependencies["associations"],
): EditableArtifactAgentApplication {
  const unavailable = async (): Promise<never> => {
    throw new Error("unexpected test dependency call");
  };
  return new EditableArtifactAgentApplication({
    domain,
    associations,
    exports: {} as EditableArtifactDurableExportService,
    inspector: { query: unavailable },
    officeImports: { prepare: unavailable },
    workspaceFiles: { ensureMaterializationFile: unavailable },
  });
}
