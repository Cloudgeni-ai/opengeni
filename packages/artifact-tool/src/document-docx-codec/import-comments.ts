import {
  type Document,
  type DocumentCommentThread,
  DocumentParagraph,
  type TrackedChange,
} from "../document";
import {
  type ImportedComment,
  type ImportedDocument,
  type ImportedParagraph,
  hasRunFormatting,
} from "../document-docx-import";
import { UnsupportedArtifactFeatureError } from "../errors";
import {
  validateNonCrossingComments,
  validateNonOverlappingChanges,
  validateReviewMarkupForDocx,
} from "./export-review";
import { mergeRunStyles } from "./import-fonts";
import {
  type ImportedStyleMap,
  noteLeftOutRunSettings,
  resolveImportedStyle,
} from "./import-styles";
import { type ParagraphProjection, appendMap, initials } from "./values";

export function importComments(
  document: Document,
  comments: readonly ImportedComment[],
  paragraphs: ReadonlyMap<string, readonly ParagraphProjection[]>,
  styles: ImportedStyleMap,
): void {
  type ExtendedComment = ImportedComment & { parentId?: string; resolved?: boolean };
  const byId = new Map(comments.map((comment) => [comment.id, comment as ExtendedComment]));
  const roots: ExtendedComment[] = [];
  const repliesByParent = new Map<string, ExtendedComment[]>();
  for (const raw of comments) {
    const comment = raw as ExtendedComment;
    if (comment.parentId === undefined) roots.push(comment);
    else appendMap(repliesByParent, comment.parentId, comment);
  }
  const anchorsByComment = new Map<
    string,
    Array<{
      source: ImportedParagraph;
      target: DocumentParagraph;
      start: number;
      end: number;
    }>
  >();
  // Build one review index. The previous root-by-paragraph scan was bounded,
  // but still quadratic for a large legitimate document with many comments.
  for (const projections of paragraphs.values()) {
    for (const { source, target } of projections) {
      const anchors = new Map<string, ImportedParagraph["commentAnchors"]>();
      for (const anchor of source.commentAnchors) appendMap(anchors, anchor.commentId, anchor);
      for (const [commentId, values] of anchors) {
        const start =
          values.find((anchor) => anchor.kind === "start")?.textOffset ??
          values.find((anchor) => anchor.kind === "reference")?.textOffset;
        const end = values.find((anchor) => anchor.kind === "end")?.textOffset ?? start;
        if (start === undefined || end === undefined) {
          throw new Error(`Imported comment ${commentId} has an incomplete anchor`);
        }
        appendMap(anchorsByComment, commentId, { source, target, start, end });
      }
    }
  }
  for (const root of roots) {
    const matches = anchorsByComment.get(root.id) ?? [];
    const sourceIds = new Set(matches.map((match) => match.source.id));
    if (matches.length === 0 || sourceIds.size !== 1)
      throw new Error(`Imported comment ${root.id} must have exactly one source text anchor`);
    if (matches.length > 1) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "comments in shared or inherited header/footer stories",
        "DOCX import",
      );
    }
    const rootText = importedCommentText(root, styles);
    assertRepresentableCommentInitials(root.author ?? "Unknown", root.initials);
    const replies = repliesByParent.get(root.id) ?? [];
    for (const match of matches) {
      const thread = document.comments.addThread(
        { block: match.target, start: match.start, end: match.end },
        rootText,
        {
          author: root.author ?? "Unknown",
          createdAt: normalizedImportedDate(root.createdAt),
          resolved: root.resolved ?? false,
        },
      );
      for (const reply of replies) {
        assertRepresentableCommentInitials(reply.author ?? "Unknown", reply.initials);
        thread.addReply(
          importedCommentText(reply, styles),
          reply.author ?? "Unknown",
          normalizedImportedDate(reply.createdAt),
        );
      }
    }
    byId.delete(root.id);
    for (const reply of replies) byId.delete(reply.id);
  }
  if (byId.size > 0)
    throw new Error(`Imported DOCX has orphaned comment replies: ${[...byId.keys()].join(", ")}`);
}

export function importTrackedChanges(
  document: Document,
  imported: ImportedDocument,
  paragraphs: ReadonlyMap<string, readonly ParagraphProjection[]>,
): void {
  for (const source of imported.trackedChanges) {
    const projections = paragraphs.get(source.blockId);
    if (!projections || projections.length === 0)
      throw new UnsupportedArtifactFeatureError(
        "document",
        "tracked changes outside body/header/footer paragraphs",
        "DOCX import",
      );
    if (projections.length > 1) {
      throw new UnsupportedArtifactFeatureError(
        "document",
        "tracked changes in shared or inherited header/footer stories",
        "DOCX import",
      );
    }
    const extended = source as typeof source & { startTextOffset?: number; endTextOffset?: number };
    for (const paragraph of projections) {
      const start =
        extended.startTextOffset ??
        inlineIndexToTextOffset(paragraph.source, source.startInlineIndex);
      const end =
        extended.endTextOffset ?? inlineIndexToTextOffset(paragraph.source, source.endInlineIndex);
      document.changes.add(
        { block: paragraph.target, start, end },
        source.kind,
        source.author ?? "Unknown",
        normalizedImportedDate(source.createdAt),
      );
    }
  }
}

export function validateImportedReviewProjection(document: Document): void {
  const commentsByBlock = new Map<string, DocumentCommentThread[]>();
  for (const comment of document.comments.items) {
    appendMap(commentsByBlock, comment.blockId, comment);
  }
  const changesByBlock = new Map<string, TrackedChange[]>();
  for (const change of document.changes.items) {
    appendMap(changesByBlock, change.blockId, change);
  }
  for (const block of document.allStoryBlocks()) {
    if (!(block instanceof DocumentParagraph)) continue;
    const comments = commentsByBlock.get(block.id) ?? [];
    const changes = changesByBlock.get(block.id) ?? [];
    validateNonCrossingComments(comments);
    validateNonOverlappingChanges(changes);
    validateReviewMarkupForDocx(block, comments, changes);
  }
}

function importedCommentText(comment: ImportedComment, styles: ImportedStyleMap): string {
  const paragraph = comment.blocks[0];
  if (
    comment.blocks.length !== 1 ||
    paragraph?.kind !== "paragraph" ||
    paragraph.styleId !== undefined ||
    Object.keys(paragraph.style).length > 0 ||
    paragraph.inlines.some(
      (inline) =>
        inline.kind !== "run" || inline.styleId !== undefined || hasRunFormatting(inline.style),
    ) ||
    paragraph.commentAnchors.length > 0
  ) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "multi-paragraph or formatted content inside comments",
      "DOCX import",
    );
  }
  // Resolve defaults solely to detect a formatted default that would otherwise
  // be silently flattened from this deliberately plain comment subset.
  const defaults = resolveImportedStyle(undefined, styles, "paragraph");
  if (Object.keys(defaults.paragraph).length > 0 || hasRunFormatting(defaults.run)) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "formatted default style inside comments",
      "DOCX import",
    );
  }
  return paragraph.inlines
    .map((inline) => {
      if (inline.kind !== "run") return "";
      const style = mergeRunStyles(defaults.run, inline.style);
      noteLeftOutRunSettings(style, inline.text, styles.leftOut);
      return inline.text;
    })
    .join("");
}

function inlineIndexToTextOffset(paragraph: ImportedParagraph, index: number): number {
  if (!Number.isInteger(index) || index < 0 || index > paragraph.inlines.length)
    throw new Error("Imported tracked-change inline index is invalid");
  return paragraph.inlines
    .slice(0, index)
    .reduce((total, inline) => total + (inline.kind === "run" ? inline.text.length : 0), 0);
}

function normalizedImportedDate(value: string | undefined): string {
  if (!value) {
    throw new UnsupportedArtifactFeatureError(
      "document",
      "comment or tracked-change timestamp omitted",
      "DOCX import",
    );
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new Error(`Imported DOCX contains an invalid timestamp: ${value}`);
  return date.toISOString();
}

function assertRepresentableCommentInitials(author: string, value: string | undefined): void {
  if (value !== undefined && value !== initials(author)) {
    throw new UnsupportedArtifactFeatureError("document", "custom comment initials", "DOCX import");
  }
}
