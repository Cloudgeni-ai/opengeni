import type { Document } from "../document";
import { DocumentSectionStories, type DocumentStory } from "./blocks";
import type { DocumentPageGeometry, SerializedDocumentSection } from "./contract";
import {
  DEFAULT_PAGE,
  DOCUMENT_INTERNAL_ACCESS,
  type DocumentInternalAccess,
  assertDocumentInternalAccess,
} from "./internal";
import { ensureCapacity, validatePage } from "./validation";
import { readonlyArrayView, storyCounts } from "./values";

export class DocumentSection {
  readonly id: string;
  readonly page: DocumentPageGeometry;
  readonly headers: DocumentSectionStories;
  readonly footers: DocumentSectionStories;

  constructor(
    private readonly document: Document,
    readonly startBlockIndex: number,
    page: DocumentPageGeometry,
    restored?: SerializedDocumentSection,
    private explicitTitlePage: boolean | undefined = restored?.titlePage,
    access?: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    this.page = Object.freeze({ ...page });
    this.id = document.allocateId("sec", this, restored?.id, DOCUMENT_INTERNAL_ACCESS);
    this.headers = new DocumentSectionStories(
      document,
      "header",
      restored?.headers,
      this.page,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.footers = new DocumentSectionStories(
      document,
      "footer",
      restored?.footers,
      this.page,
      DOCUMENT_INTERNAL_ACCESS,
    );
  }

  get titlePage(): boolean {
    return (
      this.explicitTitlePage ??
      (this.headers.first.items.length > 0 || this.footers.first.items.length > 0)
    );
  }

  setTitlePage(enabled: boolean): void {
    if (typeof enabled !== "boolean") throw new Error("titlePage must be boolean");
    if (this.explicitTitlePage === enabled) return;
    this.document.assertCanChange();
    this.explicitTitlePage = enabled;
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
  }

  allStories(): readonly DocumentStory[] {
    return [...this.headers.all(), ...this.footers.all()];
  }

  inspectRecord(): Record<string, unknown> {
    return {
      kind: "section",
      id: this.id,
      startBlockIndex: this.startBlockIndex,
      titlePage: this.titlePage,
      page: this.page,
      headers: storyCounts(this.headers),
      footers: storyCounts(this.footers),
    };
  }

  serialize(): SerializedDocumentSection {
    return {
      id: this.id,
      startBlockIndex: this.startBlockIndex,
      ...(this.explicitTitlePage !== undefined ? { titlePage: this.explicitTitlePage } : {}),
      page: { ...this.page },
      headers: this.headers.serialize(),
      footers: this.footers.serialize(),
    };
  }
}

export class DocumentSections {
  private readonly itemStorage: DocumentSection[] = [];
  readonly items: readonly DocumentSection[];
  constructor(
    private readonly document: Document,
    access: DocumentInternalAccess,
  ) {
    assertDocumentInternalAccess(access);
    this.items = readonlyArrayView(this.itemStorage, "document sections");
  }

  add(
    options: { page?: Partial<DocumentPageGeometry>; titlePage?: boolean } = {},
  ): DocumentSection {
    ensureCapacity(this.items.length + 1, 10_000, "document sections");
    const startBlockIndex = this.document.blocks.items.length;
    if (this.items.at(-1)?.startBlockIndex === startBlockIndex) {
      throw new Error(
        "A document section must contain at least one body block before another section starts",
      );
    }
    const page = { ...(this.items.at(-1)?.page ?? DEFAULT_PAGE), ...options.page };
    validatePage(page);
    if (options.titlePage !== undefined && typeof options.titlePage !== "boolean") {
      throw new Error("titlePage must be boolean");
    }
    this.document.assertCanChange();
    const section = new DocumentSection(
      this.document,
      startBlockIndex,
      page,
      undefined,
      options.titlePage,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(section);
    this.document.changed(DOCUMENT_INTERNAL_ACCESS);
    return section;
  }

  addRestored(
    startBlockIndex: number,
    page: DocumentPageGeometry,
    titlePage?: boolean,
    access?: DocumentInternalAccess,
  ): DocumentSection {
    assertDocumentInternalAccess(access as DocumentInternalAccess);
    ensureCapacity(this.items.length + 1, 10_000, "document sections");
    const section = new DocumentSection(
      this.document,
      startBlockIndex,
      { ...page },
      undefined,
      titlePage,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(section);
    return section;
  }

  restore(value: SerializedDocumentSection, access: DocumentInternalAccess): void {
    assertDocumentInternalAccess(access);
    ensureCapacity(this.items.length + 1, 10_000, "document sections");
    const section = new DocumentSection(
      this.document,
      value.startBlockIndex,
      { ...value.page },
      value,
      value.titlePage,
      DOCUMENT_INTERNAL_ACCESS,
    );
    this.itemStorage.push(section);
  }
}
