import { describe, expect, test } from "bun:test";
import type {
  EditableArtifactPendingTransaction,
  EditableArtifactSession,
  EditableArtifactSyncListener,
  EditableArtifactSyncView,
  EditablePresentationProjection,
  EditablePresentationQuery,
  PresentationArtifactCommandBatch,
  PresentationArtifactEditorSceneNode,
  PresentationArtifactRichText,
  PresentationArtifactSlideCatalogItem,
} from "@opengeni/sdk/editable-artifacts";

import { actRun, flush, registerDom, renderComponent } from "./render-hook";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

registerDom();
// Imported after the DOM exists: Radix decides at load whether layout effects
// run, and the delete confirmation dialog portals from one.
const {
  composePresentationEditorProjection,
  EditablePresentationArtifactSurface,
  flattenPresentationRichText,
  presentationNodeDeletionCommands,
  replacePresentationRichText,
} = await import("../src/components/artifacts/editable-presentation");

const ARTIFACT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PRESENTATION_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SLIDE_ID = "11111111111111111111111111111111";
const SHAPE_ID = "22222222222222222222222222222222";
const GROUP_ID = "33333333333333333333333333333333";
const CHILD_ID = "44444444444444444444444444444444";
const CONNECTOR_ID = "55555555555555555555555555555555";
const MASTER_ID = "66666666666666666666666666666666";

class FakePresentationSession {
  readonly artifactId = ARTIFACT_ID;
  readonly modality = "presentation" as const;
  readonly commands: PresentationArtifactCommandBatch[] = [];
  createCalls = 0;
  private revision = 1n;
  private nodes = makeNodes();
  private slides: PresentationArtifactSlideCatalogItem[] = [slide()];
  private view: EditableArtifactSyncView = {
    artifactId: ARTIFACT_ID,
    modality: "presentation",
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
  blockAuthoring(reason: "pending_conflict" | "prior_writer"): void {
    this.view = { ...this.view, authoringBlockedReason: reason };
    for (const listener of this.listeners) listener(this.view);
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
  /** A collaborator's committed slide deletion arriving from the server. */
  removeSlideRemotely(slideId: string): void {
    this.slides = this.slides
      .filter((candidate) => candidate.id !== slideId)
      .map((candidate, index) => ({ ...candidate, index }));
    this.refreshProjection();
  }
  refreshProjection(): void {
    this.revision += 1n;
    this.view = {
      ...this.view,
      cursor: this.view.cursor + 1,
      headSequence: this.view.headSequence + 1,
    };
    for (const listener of this.listeners) listener(this.view);
  }
  async queryPresentation(
    query: EditablePresentationQuery,
  ): Promise<EditablePresentationProjection> {
    if (query.kind !== "metadata") throw new Error("Unexpected generic presentation query");
    return {
      kind: "metadata",
      revision: this.revision,
      presentationId: PRESENTATION_ID,
      slideSize: { width: 9_144_000, height: 5_143_500 },
      masters: 1,
      layouts: 0,
      slides: this.slides.length,
    };
  }
  async queryPresentationSlideCatalog() {
    return {
      kind: "slide-catalog" as const,
      revision: this.revision,
      startSlide: 0,
      nextSlide: null,
      projectedTextBytes: 5,
      slides: this.slides,
      truncated: false,
    };
  }
  async queryPresentationEditorSlide(query: { slideId: string }) {
    return {
      kind: "editor-slide" as const,
      revision: this.revision,
      slide: this.slides.find((candidate) => candidate.id === query.slideId)!,
      notes: null,
      projectedTextBytes: 20,
      nodes: query.slideId === SLIDE_ID ? this.nodes : [],
      truncated: false,
    };
  }
  async applyPresentationCommands(
    batch: PresentationArtifactCommandBatch,
  ): Promise<EditableArtifactPendingTransaction> {
    // Mirror the kernel's structural delete rules: only empty slides and
    // groups can be deleted, never a node a connector still attaches to.
    let nodes = this.nodes;
    for (const command of batch.commands) {
      if (command.kind === "node.delete") {
        if (nodes.some((node) => node.parentId === command.id)) {
          throw new Error("[ARTIFACT_PRESENTATION_BATCH_REJECTED] presentation scene is not empty");
        }
        if (
          nodes.some(
            (node) =>
              node.content.kind === "connector" &&
              (node.content.start.nodeId === command.id || node.content.end.nodeId === command.id),
          )
        ) {
          throw new Error("[ARTIFACT_PRESENTATION_BATCH_REJECTED] referenced object");
        }
        nodes = nodes.filter((node) => node.id !== command.id);
      } else if (command.kind === "slide.delete") {
        if (
          nodes.some(
            (node) =>
              !node.inherited && node.source.kind === "slide" && node.source.id === command.id,
          )
        ) {
          throw new Error("[ARTIFACT_PRESENTATION_BATCH_REJECTED] presentation scene is not empty");
        }
      }
    }
    this.commands.push(batch);
    const command = batch.commands[0];
    if (command?.kind === "node.bounds.set") {
      this.nodes = this.nodes.map((node) =>
        node.id === command.id ? Object.freeze({ ...node, bounds: command.bounds }) : node,
      );
    } else if (command?.kind === "node.content.set") {
      this.nodes = this.nodes.map((node) =>
        node.id === command.id ? Object.freeze({ ...node, content: command.content }) : node,
      );
    } else if (command?.kind === "node.insert") {
      this.nodes = [
        ...this.nodes.slice(0, command.index),
        {
          id: command.node.id,
          source: command.owner,
          inherited: false,
          parentId: command.parentId,
          order: command.index,
          name: command.node.name,
          bounds: command.node.bounds,
          transform: command.node.transform,
          content: command.node.content,
        },
        ...this.nodes.slice(command.index),
      ];
    } else if (command?.kind === "node.delete" || command?.kind === "slide.delete") {
      this.nodes = nodes;
      const deletedSlides = new Set(
        batch.commands.flatMap((other) => (other.kind === "slide.delete" ? [other.id] : [])),
      );
      this.slides = this.slides
        .filter((candidate) => !deletedSlides.has(candidate.id))
        .map((candidate, index) => ({ ...candidate, index }));
    }
    this.revision += 1n;
    this.view = {
      ...this.view,
      cursor: this.view.cursor + 1,
      headSequence: this.view.headSequence + 1,
    };
    for (const listener of this.listeners) listener(this.view);
    return pending();
  }
  async createPresentationSlide(input: { slideId?: string; index: number }) {
    this.createCalls += 1;
    const slideId = input.slideId!;
    this.slides = [
      ...this.slides.slice(0, input.index),
      slide(slideId, ""),
      ...this.slides.slice(input.index),
    ].map((candidate, index) => ({ ...candidate, index }));
    this.revision += 1n;
    this.view = {
      ...this.view,
      cursor: this.view.cursor + 1,
      headSequence: this.view.headSequence + 1,
    };
    for (const listener of this.listeners) listener(this.view);
    return { slideId, pending: pending() };
  }
}

describe("SDK-backed editable presentation", () => {
  test("forwards an authoring conflict without revoking edit permission or browsing", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface session={fake as unknown as EditableArtifactSession} />,
    );
    try {
      await flush(30);
      await actRun(() => fake.blockAuthoring("pending_conflict"));
      expect(fake.getView().writable).toBe(true);
      expect(rendered.container.querySelector('[role="application"]')).not.toBeNull();
      expect(
        rendered.container.querySelector<HTMLButtonElement>('button[aria-label="Add slide"]')
          ?.disabled,
      ).toBe(true);
      expect(rendered.container.textContent).toContain("An earlier change needs attention");
      expect(
        rendered.container
          .querySelector("[data-og-presentation-editor]")
          ?.getAttribute("data-og-command-state"),
      ).toBe("error");
    } finally {
      await rendered.unmount();
    }
  });
  test("removes retained slide content immediately after read access is revoked", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Private deck"
      />,
    );
    await flush(30);
    expect(rendered.container.querySelector('[role="application"]')).not.toBeNull();

    await actRun(() => fake.revokeReadAccess());
    await flush();
    expect(rendered.container.querySelector('[role="application"]')).toBeNull();
    expect(rendered.container.textContent).toContain("You no longer have access");
    await rendered.unmount();
  });

  test("the slides display shows the deck to swipe through, without the editor, and hides it when access goes", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
        showHeader={false}
        display="slides"
      />,
    );
    await flush(30);
    expect(rendered.container.querySelector("[data-og-presentation-slides]")).not.toBeNull();
    expect(
      rendered.container.querySelectorAll('[aria-roledescription="slide"]').length,
    ).toBeGreaterThan(0);
    expect(rendered.container.querySelector('[role="application"]')).toBeNull();
    expect(rendered.container.querySelector('button[aria-label="Add slide"]')).toBeNull();

    await actRun(() => fake.revokeReadAccess());
    await flush();
    expect(rendered.container.querySelector("[data-og-presentation-slides]")).toBeNull();
    expect(rendered.container.textContent).toContain("You no longer have access");
    await rendered.unmount();
  });

  test("a replaced session never waits on the previous session's pending load", async () => {
    const stalled = new FakePresentationSession();
    // The first session's Worker never answers its projection query.
    stalled.queryPresentation = () => new Promise<never>(() => undefined);
    const healthy = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={stalled as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(10);
    expect(rendered.container.querySelector('[role="application"]')).toBeNull();
    await rendered.rerender(
      <EditablePresentationArtifactSurface
        session={healthy as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(30);
    expect(rendered.container.querySelector('[role="application"]')).not.toBeNull();
    await rendered.unmount();
  });

  test("composes catalog/editor-slide ABI while preserving hierarchy and inheritance", async () => {
    const composed = await composePresentationEditorProjection(
      englishText,
      new FakePresentationSession() as unknown as EditableArtifactSession,
    );
    expect(composed.projection.slideSize).toEqual({ width: 960, height: 540 });
    const elements = composed.projection.slides[0]?.elements ?? [];
    expect(elements.map((element) => element.kind)).toEqual(["shape", "group", "connector"]);
    expect(elements[1]).toMatchObject({
      kind: "group",
      id: GROUP_ID,
      children: [{ id: CHILD_ID }],
      nodeSource: { kind: "slide", id: SLIDE_ID },
      order: 1,
    });
    expect(elements[2]).toMatchObject({
      kind: "connector",
      id: CONNECTOR_ID,
      inherited: true,
      readOnly: true,
      nodeSource: { kind: "master", id: MASTER_ID },
    });
  });

  test("leaves out the prompt of an inherited placeholder, and keeps the slide's own", async () => {
    const session = new FakePresentationSession();
    const [heading, ...others] = makeNodes();
    if (heading?.content.kind !== "shape") throw new Error("The first node is the heading");
    const own: PresentationArtifactEditorSceneNode = {
      ...heading,
      content: { ...heading.content, placeholder: { kind: "title", index: null } },
    };
    const prompt: PresentationArtifactEditorSceneNode = {
      ...own,
      id: "77777777777777777777777777777777",
      source: { kind: "master", id: MASTER_ID },
      inherited: true,
      order: 3,
      name: "Click to edit title",
    };
    (session as unknown as { nodes: PresentationArtifactEditorSceneNode[] }).nodes = [
      own,
      ...others,
      prompt,
    ];
    const composed = await composePresentationEditorProjection(
      englishText,
      session as unknown as EditableArtifactSession,
    );
    expect(composed.projection.slides[0]?.elements.map((element) => element.id)).toEqual([
      SHAPE_ID,
      GROUP_ID,
      CONNECTOR_ID,
    ]);
  });

  test("downloads PPTX only after an in-flight slide edit has been submitted", async () => {
    const fake = new FakePresentationSession();
    const apply = fake.applyPresentationCommands.bind(fake);
    let release!: () => void;
    fake.applyPresentationCommands = async (batch) => {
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
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Q4 deck.pptx"
        download={async (signal) => {
          downloads.push(signal);
          return new Blob(["pptx"]);
        }}
      />,
    );
    try {
      await flush(30);
      const download = [...rendered.container.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes("Download"),
      )!;
      expect(download.disabled).toBe(false);
      expect(download.title).toBe("Download presentation as PPTX");

      const editor = rendered.container.querySelector<SVGSVGElement>('[role="application"]')!;
      await actRun(() => editor.focus());
      await actRun(() =>
        editor.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true })),
      );
      await actRun(() => {
        editor.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        // Same event turn: the move is submitting but not yet an SDK pending transaction.
        download.click();
      });
      expect(downloads).toHaveLength(0);
      expect(download.disabled).toBe(true);

      await actRun(() => release());
      await flush(30);
      expect(fake.commands).toHaveLength(1);
      expect(download.disabled).toBe(false);
      await actRun(() => download.click());
      await flush();
      expect(downloads).toHaveLength(1);
      expect(saved).toEqual(["Q4 deck.pptx"]);
    } finally {
      await rendered.unmount();
      URL.createObjectURL = oldCreate;
      URL.revokeObjectURL = oldRevoke;
      HTMLAnchorElement.prototype.click = oldClick;
    }
  });

  test("maps canvas movement to exact canonical node bounds", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(30);
    const editor = rendered.container.querySelector<SVGSVGElement>('[role="application"]')!;
    await actRun(() => editor.focus());
    await actRun(() =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true })),
    );
    await actRun(() =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
    );
    await flush(30);

    expect(fake.commands).toHaveLength(1);
    expect(fake.commands[0]?.commands[0]).toEqual({
      kind: "node.bounds.set",
      id: SHAPE_ID,
      bounds: { x: 962_025, y: 952_500, width: 1_905_000, height: 952_500 },
    });
    await rendered.unmount();
  });

  test("adds and removes slides through durable SDK commands", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(30);

    const add = rendered.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add slide"]',
    )!;
    await actRun(() => add.click());
    await flush(40);
    expect(fake.createCalls).toBe(1);
    expect(rendered.container.querySelectorAll('[role="option"]')).toHaveLength(2);

    const remove = deleteControl(rendered.container);
    expect(remove.textContent).toBe("Delete slide");
    await actRun(() => remove.click());
    await flush();
    expect(fake.commands).toHaveLength(0);
    await actRun(() => confirmButton("Delete slide").click());
    await flush(40);
    expect(fake.commands.at(-1)?.commands[0]).toMatchObject({ kind: "slide.delete" });
    expect(rendered.container.querySelectorAll('[role="option"]')).toHaveLength(1);
    await rendered.unmount();
  });

  test("deletes a slide that still has objects, after confirmation", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    try {
      await flush(30);
      const remove = deleteControl(rendered.container);
      expect(remove.textContent).toBe("Delete slide");
      await actRun(() => remove.click());
      await flush();
      expect(document.body.textContent).toContain("Delete slide 1?");
      expect(document.body.textContent).toContain("The slide and everything on it are removed.");
      expect(fake.commands).toHaveLength(0);

      await actRun(() => confirmButton("Delete slide").click());
      await flush(60);
      // One atomic batch: children before their group, inherited master
      // objects untouched, then the emptied slide.
      expect(fake.commands.map((batch) => batch.commands)).toEqual([
        [
          { kind: "node.delete", id: SHAPE_ID },
          { kind: "node.delete", id: CHILD_ID },
          { kind: "node.delete", id: GROUP_ID },
          { kind: "slide.delete", id: SLIDE_ID },
        ],
      ]);
      expect(rendered.container.querySelectorAll('[role="option"]')).toHaveLength(0);
      expect(rendered.container.textContent).not.toContain("Change not saved");
    } finally {
      await rendered.unmount();
    }
  });

  test("cancelling the delete confirmation changes nothing", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    try {
      await flush(30);
      await actRun(() => deleteControl(rendered.container).click());
      await flush();
      await actRun(() => confirmButton("Cancel").click());
      await flush(30);
      expect(fake.commands).toHaveLength(0);
      expect(rendered.container.querySelectorAll('[role="option"]')).toHaveLength(1);
    } finally {
      await rendered.unmount();
    }
  });

  test("an open confirmation closes, deleting nothing, when its slide is removed meanwhile", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    try {
      await flush(30);
      await actRun(() => deleteControl(rendered.container).click());
      await flush();
      expect(document.body.querySelector('[role="alertdialog"], [role="dialog"]')).not.toBeNull();
      await actRun(() => fake.removeSlideRemotely(SLIDE_ID));
      await flush(40);
      expect(document.body.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull();
      expect(fake.commands).toHaveLength(0);
    } finally {
      await rendered.unmount();
    }
  });

  test("adds and removes an editable text box through canonical node commands", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(30);

    const add = rendered.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add text box"]',
    )!;
    await actRun(() => add.click());
    await flush(40);
    expect(fake.commands.at(-1)?.commands[0]).toMatchObject({
      kind: "node.insert",
      owner: { kind: "slide", id: SLIDE_ID },
      node: { name: "Text box", content: { kind: "shape", geometry: "text-box" } },
    });

    const remove = deleteControl(rendered.container);
    expect(remove.textContent).toBe("Delete object");
    expect(remove.disabled).toBe(false);
    await actRun(() => remove.click());
    await flush();
    await actRun(() => confirmButton("Delete object").click());
    await flush(40);
    expect(fake.commands.at(-1)?.commands[0]).toMatchObject({ kind: "node.delete" });
    await rendered.unmount();
  });

  test("deletes a selected group with its children", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    try {
      await flush(30);
      const editor = rendered.container.querySelector<SVGSVGElement>('[role="application"]')!;
      await actRun(() => editor.focus());
      // "]" selects the next object in paint order: Heading, then Group.
      for (let step = 0; step < 2; step += 1) {
        await actRun(() =>
          editor.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true })),
        );
      }
      await actRun(() => deleteControl(rendered.container).click());
      await flush();
      expect(document.body.textContent).toContain("Delete Group?");
      await actRun(() => confirmButton("Delete object").click());
      await flush(40);
      expect(fake.commands.at(-1)?.commands).toEqual([
        { kind: "node.delete", id: CHILD_ID },
        { kind: "node.delete", id: GROUP_ID },
      ]);
    } finally {
      await rendered.unmount();
    }
  });

  test("preserves an active text draft across authoritative projection refreshes", async () => {
    const fake = new FakePresentationSession();
    const rendered = await renderComponent(
      <EditablePresentationArtifactSurface
        session={fake as unknown as EditableArtifactSession}
        title="Deck"
      />,
    );
    await flush(30);

    const editor = rendered.container.querySelector<SVGSVGElement>('[role="application"]')!;
    await actRun(() => editor.focus());
    await actRun(() =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true })),
    );
    await actRun(() =>
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    const textEditor = rendered.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit Heading"]',
    )!;
    expect(textEditor).not.toBeNull();
    await actRun(() => {
      textEditor.value = "Draft survives refresh";
      textEditor.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });

    await actRun(() => fake.refreshProjection());
    await flush(30);

    const retainedEditor = rendered.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit Heading"]',
    )!;
    expect(retainedEditor).not.toBeNull();
    expect(retainedEditor.value).toBe("Draft survives refresh");
    await actRun(() =>
      retainedEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      ),
    );
    await flush(30);

    expect(fake.commands.at(-1)?.commands[0]).toMatchObject({
      kind: "node.content.set",
      id: SHAPE_ID,
    });
    await rendered.unmount();
  });

  test("node deletion order: connectors and children first, outside connectors detached", () => {
    const owner = { kind: "slide" as const, id: SLIDE_ID };
    const base = makeNodes()[0]!;
    const node = (
      id: string,
      parentId: string | null,
      content: PresentationArtifactEditorSceneNode["content"] = base.content,
      inherited = false,
    ): PresentationArtifactEditorSceneNode => ({
      ...base,
      id,
      parentId,
      inherited,
      source: inherited ? { kind: "master", id: MASTER_ID } : owner,
      content,
    });
    const connector = (from: string | null, to: string | null) =>
      ({
        kind: "connector",
        connectorKind: "straight",
        start: { nodeId: from, x: 0, y: 0 },
        end: { nodeId: to, x: 1, y: 1 },
        line: { fill: { kind: "none" }, width: 1, dash: "solid" },
      }) as PresentationArtifactEditorSceneNode["content"];
    const group = {
      kind: "group",
      childOffsetX: 0,
      childOffsetY: 0,
      childExtentWidth: 1,
      childExtentHeight: 1,
      children: [],
    } as unknown as PresentationArtifactEditorSceneNode["content"];
    const nodes = [
      node("outer", null, group),
      node("inner", "outer", group),
      node("leaf", "inner"),
      node("other", null),
      node("inside-link", "outer", connector("leaf", "inner")),
      node("outside-link", null, connector("leaf", "other")),
      node("master", null, base.content, true),
    ];
    const order = (commands: ReturnType<typeof presentationNodeDeletionCommands>) =>
      commands.map((command) => `${command.kind}:${"id" in command ? command.id : ""}`);
    const subtree = presentationNodeDeletionCommands(nodes, SLIDE_ID, "outer");
    expect(order(subtree)).toEqual([
      "node.content.set:outside-link",
      "node.delete:inside-link",
      "node.delete:leaf",
      "node.delete:inner",
      "node.delete:outer",
    ]);
    expect(subtree[0]).toMatchObject({
      content: { start: { nodeId: null }, end: { nodeId: "other" } },
    });
    const everything = order(presentationNodeDeletionCommands(nodes, SLIDE_ID, null));
    expect(everything).not.toContain("node.delete:master");
    expect(everything.filter((entry) => entry.startsWith("node.content.set"))).toEqual([]);
    for (const [before, after] of [
      ["inside-link", "leaf"],
      ["outside-link", "leaf"],
      ["outside-link", "other"],
      ["leaf", "inner"],
      ["inner", "outer"],
    ]) {
      expect(everything.indexOf(`node.delete:${before}`)).toBeLessThan(
        everything.indexOf(`node.delete:${after}`),
      );
    }
    // A cycle cannot be ordered; every node is still emitted for the kernel to judge.
    const cyclic = [node("a", null, connector("b", null)), node("b", null, connector("a", null))];
    expect(presentationNodeDeletionCommands(cyclic, SLIDE_ID, null)).toHaveLength(2);
    // Unknown root falls back to a plain delete.
    expect(presentationNodeDeletionCommands(nodes, SLIDE_ID, "missing")).toEqual([
      { kind: "node.delete", id: "missing" },
    ]);
  });

  test("node deletion order stays fast on a slide at the interactive node limit", () => {
    const base = makeNodes()[0]!;
    const nodes: PresentationArtifactEditorSceneNode[] = [];
    // Groups listed before their children, the worst case for a rescanning order.
    for (let index = 0; index < 16_384; index += 1) {
      nodes.push({ ...base, id: `n${index}`, parentId: index === 0 ? null : `n${index - 1}` });
    }
    const started = performance.now();
    const commands = presentationNodeDeletionCommands(nodes, SLIDE_ID, null);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(commands).toHaveLength(16_384);
    expect(commands[0]).toEqual({ kind: "node.delete", id: "n16383" });
    expect(commands.at(-1)).toEqual({ kind: "node.delete", id: "n0" });
  });

  test("rich-text replacement preserves unaffected styles and paragraph alignment", () => {
    const before = richText();
    const after = replacePresentationRichText(before, "Hello world", "Hello brave world");
    expect(flattenPresentationRichText(after)).toBe("Hello brave world");
    expect(after.paragraphs[0]?.alignment).toBe("center");
    expect(after.paragraphs[0]?.runs).toMatchObject([
      { text: "Hello ", style: { bold: true } },
      { text: "brave world", style: { italic: true } },
    ]);
  });
});

function slide(id = SLIDE_ID, title = "Intro"): PresentationArtifactSlideCatalogItem {
  return {
    index: 0,
    id,
    title,
    background: { kind: "solid", color: 0xffffffff },
    layout: null,
  };
}

function deleteControl(container: HTMLElement): HTMLButtonElement {
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    "button[data-og-presentation-delete]",
  );
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
}

function confirmButton(label: string): HTMLButtonElement {
  const dialog = document.body.querySelector('[role="dialog"], [role="alertdialog"]');
  expect(dialog).not.toBeNull();
  const button = [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  return button!;
}

function makeNodes(): readonly PresentationArtifactEditorSceneNode[] {
  const nodes: PresentationArtifactEditorSceneNode[] = [
    {
      id: SHAPE_ID,
      source: { kind: "slide", id: SLIDE_ID },
      inherited: false,
      parentId: null,
      order: 0,
      name: "Heading",
      bounds: { x: 952_500, y: 952_500, width: 1_905_000, height: 952_500 },
      transform: { rotation: 0, flipHorizontal: false, flipVertical: false },
      content: {
        kind: "shape",
        geometry: "text-box",
        fill: { kind: "none" },
        line: { fill: { kind: "solid", color: 0x111827ff }, width: 9_525, dash: "solid" },
        text: richText(),
        placeholder: null,
      },
    },
    {
      id: GROUP_ID,
      source: { kind: "slide", id: SLIDE_ID },
      inherited: false,
      parentId: null,
      order: 1,
      name: "Group",
      bounds: { x: 3_000_000, y: 1_000_000, width: 2_000_000, height: 2_000_000 },
      transform: { rotation: 0, flipHorizontal: false, flipVertical: false },
      content: {
        kind: "group",
        childOffsetX: 0,
        childOffsetY: 0,
        childExtentWidth: 2_000_000,
        childExtentHeight: 2_000_000,
        children: [CHILD_ID],
      },
    },
    {
      id: CHILD_ID,
      source: { kind: "slide", id: SLIDE_ID },
      inherited: false,
      parentId: GROUP_ID,
      order: 0,
      name: "Grouped chart",
      bounds: { x: 0, y: 0, width: 1_000_000, height: 1_000_000 },
      transform: { rotation: 0, flipHorizontal: false, flipVertical: false },
      content: {
        kind: "chart",
        chartType: "bar",
        title: richText(),
        series: [],
        hasLegend: false,
      },
    },
    {
      id: CONNECTOR_ID,
      source: { kind: "master", id: MASTER_ID },
      inherited: true,
      parentId: null,
      order: 2,
      name: "Master connector",
      bounds: { x: 0, y: 0, width: 1_000_000, height: 1_000_000 },
      transform: { rotation: 0, flipHorizontal: false, flipVertical: false },
      content: {
        kind: "connector",
        connectorKind: "straight",
        start: { nodeId: null, x: 0, y: 0 },
        end: { nodeId: null, x: 1_000_000, y: 1_000_000 },
        line: { fill: { kind: "solid", color: 0x111827ff }, width: 9_525, dash: "solid" },
      },
    },
  ];
  return Object.freeze(nodes);
}

function richText(): PresentationArtifactRichText {
  return {
    verticalAlignment: "middle",
    paragraphs: [
      {
        alignment: "center",
        runs: [
          {
            text: "Hello ",
            style: {
              fontFamily: "Inter",
              fontSizeCentipoints: 2_400,
              color: 0x111827ff,
              bold: true,
              italic: false,
              underline: false,
              language: "en",
            },
          },
          {
            text: "world",
            style: {
              fontFamily: "Inter",
              fontSizeCentipoints: 2_400,
              color: 0x111827ff,
              bold: false,
              italic: true,
              underline: false,
              language: "en",
            },
          },
        ],
      },
    ],
  };
}

function pending(): EditableArtifactPendingTransaction {
  return {
    modality: "presentation",
    artifactId: ARTIFACT_ID,
    clientTransactionId: "presentation-transaction",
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
