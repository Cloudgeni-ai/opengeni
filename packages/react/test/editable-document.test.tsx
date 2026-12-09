import { describe, expect, test } from "bun:test";
import type {
  DocumentArtifactCommandBatch,
  DocumentArtifactProjection,
  DocumentArtifactQuery,
  EditableArtifactPendingTransaction,
  EditableArtifactSession,
  EditableArtifactSyncListener,
  EditableArtifactSyncView,
} from "@opengeni/sdk/editable-artifacts";

import {
  composeDocumentEditorProjection,
  EditableDocumentArtifactSurface,
  minimalUtf16TextEdit,
} from "../src/components/artifacts/editable-document";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();

const ARTIFACT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PARAGRAPH_ID = "p/0123456789abcdef0000000000000008";
const SECTION_ID = "sec/0123456789abcdef0000000000000001";

class FakeDocumentSession {
  readonly artifactId = ARTIFACT_ID;
  readonly modality = "document" as const;
  readonly commands: DocumentArtifactCommandBatch[] = [];
  readonly queries: DocumentArtifactQuery[] = [];
  createCalls = 0;
  createFailures = 0;
  private createGate: Promise<void> | null = null;
  private releaseCreate: (() => void) | null = null;
  private revision = 1n;
  private text: string;
  private hasParagraph: boolean;
  /** Header and footer blocks per section variant (default, first, even). */
  headerBlockCounts: readonly [number, number, number] = [0, 0, 0];
  footerBlockCounts: readonly [number, number, number] = [0, 0, 0];
  private view: EditableArtifactSyncView = {
    artifactId: ARTIFACT_ID,
    modality: "document",
    state: "live",
    cursor: 1,
    headSequence: 1,
    writable: true,
    pendingTransactions: 0,
    blockedPending: [],
    queuedMessages: 0,
    reconnectAttempt: 0,
    lastError: null,
  };
  private listeners = new Set<EditableArtifactSyncListener>();

  constructor(initialText: string | null = "Alpha 😀 omega") {
    this.text = initialText ?? "";
    this.hasParagraph = initialText !== null;
  }

  start(): void {}
  async whenReady(): Promise<void> {}
  async close(): Promise<void> {}
  getView(): EditableArtifactSyncView {
    return this.view;
  }
  subscribe(listener: EditableArtifactSyncListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  revokeReadAccess(): void {
    this.view = {
      ...this.view,
      state: "failed",
      writable: false,
      lastError: Object.assign(new Error("permission changed"), {
        code: "permission_changed",
      }),
    };
    for (const listener of this.listeners) listener(this.view);
  }
  deferNextCreate(): () => void {
    if (this.createGate) throw new Error("document create is already deferred");
    this.createGate = new Promise((resolve) => {
      this.releaseCreate = resolve;
    });
    return () => {
      this.releaseCreate?.();
      this.releaseCreate = null;
    };
  }
  failNextCreates(count = 1): void {
    this.createFailures += count;
  }
  async applyDocumentCommands(
    batch: DocumentArtifactCommandBatch,
  ): Promise<EditableArtifactPendingTransaction> {
    this.commands.push(batch);
    const command = batch.commands[0];
    if (command?.kind === "paragraph.edit") {
      this.text =
        this.text.slice(0, command.range.start) +
        command.replacement +
        this.text.slice(command.range.end);
    }
    this.revision += 1n;
    this.view = {
      ...this.view,
      headSequence: this.view.headSequence + 1,
      cursor: this.view.cursor + 1,
    };
    for (const listener of this.listeners) listener(this.view);
    return pending("document");
  }
  async createDocumentParagraph() {
    this.createCalls += 1;
    if (this.createGate) {
      await this.createGate;
      this.createGate = null;
    }
    if (this.createFailures > 0) {
      this.createFailures -= 1;
      throw new Error("paragraph allocation temporarily unavailable");
    }
    this.hasParagraph = true;
    this.revision += 1n;
    this.view = {
      ...this.view,
      headSequence: this.view.headSequence + 1,
      cursor: this.view.cursor + 1,
    };
    for (const listener of this.listeners) listener(this.view);
    return { paragraphId: PARAGRAPH_ID, pending: pending("document") };
  }
  inFlightQueries = 0;
  maxInFlightQueries = 0;
  queryDelayMs = 0;
  /** Applies one committed transaction, as each step of a durable replay does. */
  applyReplayedRevision(text: string): void {
    this.text = text;
    this.hasParagraph = true;
    this.revision += 1n;
    this.view = {
      ...this.view,
      headSequence: this.view.headSequence + 1,
      cursor: this.view.cursor + 1,
    };
    for (const listener of this.listeners) listener(this.view);
  }
  async queryDocument(query: DocumentArtifactQuery): Promise<DocumentArtifactProjection> {
    this.inFlightQueries += 1;
    this.maxInFlightQueries = Math.max(this.maxInFlightQueries, this.inFlightQueries);
    try {
      if (this.queryDelayMs > 0)
        await new Promise((resolve) => setTimeout(resolve, this.queryDelayMs));
      return this.projectDocument(query);
    } finally {
      this.inFlightQueries -= 1;
    }
  }
  private projectDocument(query: DocumentArtifactQuery): DocumentArtifactProjection {
    this.queries.push(query);
    if (query.kind === "summary") {
      return projection(this.revision, [
        {
          kind: "summary",
          idNamespace: 0x0123456789abcdefn,
          revision: this.revision,
          nextIdCounter: 9n,
          blockCount:
            (this.hasParagraph ? 1 : 0) +
            [...this.headerBlockCounts, ...this.footerBlockCounts].reduce(
              (total, count) => total + count,
              0,
            ),
          sectionCount: 1,
          commentCount: 0,
          trackedChangeCount: 0,
          evenAndOddHeaders: false,
          trackRevisions: false,
          page: page(),
        },
      ]);
    }
    if (query.kind === "body") {
      if (!this.hasParagraph) return projection(this.revision, []);
      return projection(
        this.revision,
        [
          {
            kind: "paragraph",
            id: PARAGRAPH_ID,
            runs: [
              { text: this.text.slice(0, 5), style: { bold: true } },
              { text: this.text.slice(5), style: { italic: true } },
            ],
            style: { alignment: "left" },
          },
        ],
        this.text.length,
      );
    }
    if (query.kind === "sections") {
      return projection(this.revision, [
        {
          kind: "section",
          id: SECTION_ID,
          startBlockIndex: 0,
          titlePage: false,
          page: page(),
          headerBlockCounts: this.headerBlockCounts,
          footerBlockCounts: this.footerBlockCounts,
        },
      ]);
    }
    if (query.kind === "review") return projection(this.revision, []);
    throw new Error("Unexpected story query");
  }
}

describe("SDK-backed editable document", () => {
  test("composes bounded public projections without snapshots", async () => {
    const fake = new FakeDocumentSession();
    const editorProjection = await composeDocumentEditorProjection(
      englishText,
      fake as unknown as EditableArtifactSession,
    );
    expect(editorProjection.revision).toBe("1");
    expect(editorProjection.blocks[0]).toMatchObject({ kind: "paragraph", id: PARAGRAPH_ID });
    expect(editorProjection.sections?.[0]).toMatchObject({
      id: SECTION_ID,
      titlePage: false,
      headerBlockCounts: [0, 0, 0],
    });
    expect(fake.queries.map((query) => query.kind)).toEqual([
      "summary",
      "body",
      "sections",
      "review",
    ]);
  });

  test("opens a document whose sections have header and footer blocks", async () => {
    // An imported DOCX usually carries header/footer paragraphs; the summary's
    // blockCount includes them while the body pages do not.
    const fake = new FakeDocumentSession();
    fake.headerBlockCounts = [1, 1, 0];
    fake.footerBlockCounts = [2, 0, 0];
    const editorProjection = await composeDocumentEditorProjection(
      englishText,
      fake as unknown as EditableArtifactSession,
    );
    expect(editorProjection.blocks).toHaveLength(1);
    expect(editorProjection.sections?.[0]).toMatchObject({
      headerBlockCounts: [1, 1, 0],
      footerBlockCounts: [2, 0, 0],
    });
  });

  test("still rejects a body whose block count disagrees with the summary", async () => {
    const fake = new FakeDocumentSession();
    fake.headerBlockCounts = [1, 0, 0];
    const realQuery = fake.queryDocument.bind(fake);
    fake.queryDocument = async (query) => {
      const projected = await realQuery(query);
      return query.kind === "body" ? { ...projected, items: [] } : projected;
    };
    await expect(
      composeDocumentEditorProjection(englishText, fake as unknown as EditableArtifactSession),
    ).rejects.toThrow("Document body changed while it was opening");
  });

  test("removes a retained projection immediately after read access is revoked", async () => {
    const fake = new FakeDocumentSession("Confidential board material");
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Board plan"
      />,
    );
    await flush(30);
    expect(rendered.container.textContent).toContain("Confidential board material");

    await actRun(() => fake.revokeReadAccess());
    await flush();
    expect(rendered.container.textContent).not.toContain("Confidential board material");
    expect(rendered.container.textContent).toContain("You no longer have access");
    await rendered.unmount();
  });

  test("composes one projection at a time while a long history replays", async () => {
    const fake = new FakeDocumentSession(null);
    fake.queryDelayMs = 1;
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Weekly report"
      />,
    );
    // Each replayed transaction emits its own revision, as the SDK controller
    // does after every committed apply.
    for (let index = 0; index < 150; index += 1) {
      await actRun(() => fake.applyReplayedRevision("Replayed paragraph"));
    }
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await actRun(() => new Promise((resolve) => setTimeout(resolve, 5)));
      if (rendered.container.textContent?.includes("Replayed paragraph")) break;
    }
    expect(rendered.container.textContent).toContain("Replayed paragraph");
    expect(rendered.container.textContent).not.toContain("Could not open this document");
    // One composition at a time, and a revision superseded while it waits never
    // starts one, so the Worker queue stays at one request instead of a burst
    // per replayed transaction.
    expect(fake.maxInFlightQueries).toBe(1);
    expect(fake.queries.filter((query) => query.kind === "summary").length).toBeLessThan(150);
    await rendered.unmount();
  });

  test("a replaced session never waits on the previous session's pending load", async () => {
    const stalled = new FakeDocumentSession("Stalled session");
    // The first session's Worker never answers its projection query.
    stalled.queryDocument = () => new Promise<never>(() => undefined);
    const healthy = new FakeDocumentSession("Healthy session");
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={stalled as unknown as EditableArtifactSession}
        title="Report"
      />,
    );
    await flush(10);
    await rendered.rerender(
      <EditableDocumentArtifactSurface
        session={healthy as unknown as EditableArtifactSession}
        title="Report"
      />,
    );
    await flush(30);
    expect(rendered.container.textContent).toContain("Healthy session");
    expect(rendered.container.textContent).not.toContain("Stalled session");
    await rendered.unmount();
  });

  test("submits one minimal UTF-16 paragraph edit through the public session", async () => {
    const fake = new FakeDocumentSession();
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Plan"
        layout="continuous"
        viewportHeight={240}
      />,
    );
    await flush(20);
    const editor = rendered.container.querySelector<HTMLElement>(
      `[data-og-paragraph="${PARAGRAPH_ID}"]`,
    )!;
    expect(editor.textContent).toBe("Alpha 😀 omega");

    editor.textContent = "Alpha 😀 strong omega";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush(20);

    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]?.commands[0]).toEqual({
      kind: "paragraph.edit",
      id: PARAGRAPH_ID,
      range: { start: 9, end: 9 },
      replacement: "strong ",
      style: null,
    });
    await rendered.unmount();
  });

  test("downloads DOCX only after typed text has been submitted", async () => {
    const fake = new FakeDocumentSession();
    const apply = fake.applyDocumentCommands.bind(fake);
    let release!: () => void;
    fake.applyDocumentCommands = async (batch) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return apply(batch);
    };
    const downloads: AbortSignal[] = [];
    const saved: string[] = [];
    const oldCreate = URL.createObjectURL;
    const oldRevoke = URL.revokeObjectURL;
    const oldClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => "blob:test";
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function () {
      saved.push(this.download);
    };
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Plan: 2027"
        layout="continuous"
        viewportHeight={240}
        download={async (signal) => {
          downloads.push(signal);
          return new Blob(["docx"]);
        }}
      />,
    );
    try {
      await flush(20);
      const download = [...rendered.container.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes("Download"),
      )!;
      expect(download.disabled).toBe(false);
      expect(download.title).toBe("Download document as DOCX");

      const editor = rendered.container.querySelector<HTMLElement>(
        `[data-og-paragraph="${PARAGRAPH_ID}"]`,
      )!;
      editor.textContent = "Alpha 😀 strong omega";
      await actRun(() => {
        editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
        // Same event turn: the edit is submitting but not yet an SDK pending transaction.
        download.click();
      });
      expect(downloads).toHaveLength(0);
      expect(download.disabled).toBe(true);

      await actRun(() => release());
      await flush(20);
      expect(fake.commands).toHaveLength(1);
      expect(download.disabled).toBe(false);
      await actRun(() => download.click());
      await flush();
      expect(downloads).toHaveLength(1);
      expect(saved).toEqual(["Plan_ 2027.docx"]);
    } finally {
      await rendered.unmount();
      URL.createObjectURL = oldCreate;
      URL.revokeObjectURL = oldRevoke;
      HTMLAnchorElement.prototype.click = oldClick;
    }
  });

  test("starts an empty durable document through the SDK allocator", async () => {
    const fake = new FakeDocumentSession(null);
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Plan"
        layout="continuous"
        viewportHeight={240}
      />,
    );
    await flush(20);

    const start = [...rendered.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Start writing",
    );
    expect(start?.textContent).toBe("Start writing");
    await actRun(() => start!.click());
    await flush(20);

    expect(fake.createCalls).toBe(1);
    expect(
      rendered.container.querySelector(`[data-og-paragraph="${PARAGRAPH_ID}"]`),
    ).not.toBeNull();
    await rendered.unmount();
  });

  test("serializes immediate typing behind optimistic paragraph allocation", async () => {
    const fake = new FakeDocumentSession(null);
    const releaseCreate = fake.deferNextCreate();
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Plan"
        layout="continuous"
        viewportHeight={240}
      />,
    );
    await flush(20);

    const start = [...rendered.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Start writing",
    )!;
    await actRun(() => start.click());
    await flush();

    const editor = rendered.container.querySelector<HTMLElement>(
      '[data-og-paragraph="projection-paragraph-1"]',
    )!;
    expect(editor).not.toBeNull();
    editor.textContent = "Written before allocation returns";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();

    expect(fake.createCalls).toBe(1);
    expect(fake.commands).toHaveLength(0);

    await actRun(() => releaseCreate());
    await flush(30);

    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]?.commands[0]).toEqual({
      kind: "paragraph.edit",
      id: PARAGRAPH_ID,
      range: { start: 0, end: 0 },
      replacement: "Written before allocation returns",
      style: null,
    });
    expect(rendered.container.textContent).not.toContain("Change not saved");
    await rendered.unmount();
  });

  test("retains immediate typing and retries after paragraph allocation fails", async () => {
    const fake = new FakeDocumentSession(null);
    const releaseCreate = fake.deferNextCreate();
    fake.failNextCreates();
    const errors: Error[] = [];
    const rendered = await renderComponent(
      <EditableDocumentArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Plan"
        layout="continuous"
        viewportHeight={240}
        onCommandError={(error) => errors.push(error)}
      />,
    );
    await flush(20);

    const start = [...rendered.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Start writing",
    )!;
    await actRun(() => start.click());
    await flush();

    const editor = rendered.container.querySelector<HTMLElement>(
      '[data-og-paragraph="projection-paragraph-1"]',
    )!;
    editor.textContent = "Never lose this text";
    await actRun(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    await flush();
    await actRun(() => releaseCreate());
    await flush(40);

    expect(fake.createCalls).toBe(2);
    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]?.commands[0]).toEqual({
      kind: "paragraph.edit",
      id: PARAGRAPH_ID,
      range: { start: 0, end: 0 },
      replacement: "Never lose this text",
      style: null,
    });
    expect(rendered.container.textContent).toContain("Never lose this text");
    expect(rendered.container.textContent).not.toContain("Change not saved");
    expect(errors).toHaveLength(0);
    await rendered.unmount();
  });

  test("never splits surrogate pairs when deriving the minimal edit", () => {
    expect(minimalUtf16TextEdit("A😀B", "A😁B")).toEqual({
      range: { start: 1, end: 3 },
      replacement: "😁",
    });
    expect(minimalUtf16TextEdit("same", "same")).toBeNull();
  });
});

function page() {
  return {
    widthMillipoints: 612_000n,
    heightMillipoints: 792_000n,
    marginTopMillipoints: 72_000n,
    marginRightMillipoints: 72_000n,
    marginBottomMillipoints: 72_000n,
    marginLeftMillipoints: 72_000n,
    headerMillipoints: 36_000n,
    footerMillipoints: 36_000n,
    gutterMillipoints: 0n,
  } as const;
}

function projection(
  revision: bigint,
  items: DocumentArtifactProjection["items"],
  projectedTextUtf16 = 0,
): DocumentArtifactProjection {
  return {
    revision,
    items,
    nextCursor: null,
    truncated: false,
    projectedTextUtf16,
    projectedTableCells: 0,
  };
}

function pending(modality: "document"): EditableArtifactPendingTransaction {
  return {
    modality,
    artifactId: ARTIFACT_ID,
    clientTransactionId: "document-transaction",
    requestHash: `sha256:${"a".repeat(64)}`,
    protocolVersion: 1,
    modelSchemaVersion: 1,
    commandVersion: 1,
    replicaId: "1111111111111111",
    replicaCounter: 1,
    previousLocalTransactionId: null,
    observedHeadSequence: 1,
    observedNativeRevision: 1,
    commandBytes: new Uint8Array(),
    intentBytes: new Uint8Array(),
    createdAt: 1,
  };
}
