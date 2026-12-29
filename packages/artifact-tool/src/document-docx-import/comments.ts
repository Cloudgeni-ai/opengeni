import { parseBlockContainer } from "./body";
import { type ParseContext, limitError } from "./context";
import {
  DocxImportError,
  type ImportedBlock,
  type ImportedComment,
  type ImportedHeaderFooter,
} from "./contract";
import { rejectUnsupportedContent, unsupportedElement } from "./unsupported";
import { COMMENTS_EXTENDED_NAMESPACE, FALSE_VALUES, stripUndefined } from "./values";
import {
  type XmlElement,
  attribute,
  elementChildren,
  lastDescendant,
  prefixedAttribute,
  requireLocalName,
  requirePrefixedNamespaceTree,
  requireWordNamespace,
  requiredAttribute,
  requiredPrefixedAttribute,
} from "./xml";

export type ExtendedComment = { parentParagraphId?: string; resolved?: boolean };

export function parseCommentsExtended(
  root: XmlElement,
  maximum: number,
): Map<string, ExtendedComment> {
  requireLocalName(root, "commentsEx", "word/commentsExtended.xml");
  requirePrefixedNamespaceTree(
    root,
    "w15",
    COMMENTS_EXTENDED_NAMESPACE,
    "word/commentsExtended.xml",
  );
  const result = new Map<string, ExtendedComment>();
  for (const comment of elementChildren(root)) {
    if (comment.localName !== "commentEx")
      throw unsupportedElement(comment, "word/commentsExtended.xml");
    if (result.size >= maximum)
      throw limitError("DOCX exceeds maxComments", "word/commentsExtended.xml");
    const paragraphId = requiredPrefixedAttribute(
      comment,
      "w15",
      "paraId",
      "word/commentsExtended.xml",
    );
    if (result.has(paragraphId))
      throw new DocxImportError(
        "invalid_package",
        "Duplicate extended comment paragraph id",
        "word/commentsExtended.xml",
      );
    const parentParagraphId = prefixedAttribute(comment, "w15", "paraIdParent");
    const done = prefixedAttribute(comment, "w15", "done");
    result.set(paragraphId, {
      ...(parentParagraphId !== undefined ? { parentParagraphId } : {}),
      ...(done !== undefined ? { resolved: !FALSE_VALUES.has(done.toLowerCase()) } : {}),
    });
  }
  return result;
}

export function parseComments(
  root: XmlElement,
  context: ParseContext,
  extended: ReadonlyMap<string, ExtendedComment>,
  maximum: number,
): ImportedComment[] {
  requireLocalName(root, "comments", "word/comments.xml");
  rejectUnsupportedContent(root, "word/comments.xml");
  requireWordNamespace(root, "word/comments.xml");
  const drafts: Array<{ paragraphId?: string; comment: ImportedComment }> = [];
  for (const comment of elementChildren(root)) {
    if (comment.localName !== "comment") throw unsupportedElement(comment, "word/comments.xml");
    if (drafts.length >= maximum) throw limitError("DOCX exceeds maxComments", "word/comments.xml");
    const lastParagraph = lastDescendant(comment, "p");
    const paragraphId = prefixedAttribute(lastParagraph, "w14", "paraId");
    drafts.push({
      // commentsExtended keys a comment by the paraId of its final paragraph.
      ...(paragraphId !== undefined ? { paragraphId } : {}),
      comment: stripUndefined<ImportedComment>({
        id: requiredAttribute(comment, "id", "word/comments.xml"),
        author: attribute(comment, "author"),
        initials: attribute(comment, "initials"),
        createdAt: attribute(comment, "date"),
        blocks: parseBlockContainer(comment, context),
      }),
    });
  }
  const commentIdByParagraphId = new Map<string, string>();
  const commentIds = new Set<string>();
  for (const draft of drafts) {
    if (commentIds.has(draft.comment.id))
      throw new DocxImportError("invalid_package", "Duplicate comment id", "word/comments.xml");
    commentIds.add(draft.comment.id);
    if (!draft.paragraphId) continue;
    if (commentIdByParagraphId.has(draft.paragraphId)) {
      throw new DocxImportError(
        "invalid_package",
        "Duplicate comment paragraph id",
        "word/comments.xml",
      );
    }
    commentIdByParagraphId.set(draft.paragraphId, draft.comment.id);
  }
  for (const draft of drafts) {
    if (!draft.paragraphId) continue;
    const metadata = extended.get(draft.paragraphId);
    if (!metadata) continue;
    if (metadata.resolved !== undefined) draft.comment.resolved = metadata.resolved;
    if (metadata.parentParagraphId !== undefined) {
      const parentId = commentIdByParagraphId.get(metadata.parentParagraphId);
      if (!parentId)
        throw new DocxImportError(
          "invalid_package",
          "Comment reply references a missing parent",
          "word/commentsExtended.xml",
        );
      draft.comment.parentId = parentId;
    }
  }
  for (const paragraphId of extended.keys()) {
    if (!commentIdByParagraphId.has(paragraphId)) {
      throw new DocxImportError(
        "invalid_package",
        "Extended comment references a missing comment paragraph",
        "word/commentsExtended.xml",
      );
    }
  }
  return drafts.map((draft) => draft.comment);
}

export function validateCommentReferences(
  blocks: readonly ImportedBlock[],
  headers: readonly ImportedHeaderFooter[],
  footers: readonly ImportedHeaderFooter[],
  comments: readonly ImportedComment[],
): void {
  const ids = new Set(comments.map((comment) => comment.id));
  const commentById = new Map(comments.map((comment) => [comment.id, comment]));
  const roots = new Set(
    comments.filter((comment) => comment.parentId === undefined).map((comment) => comment.id),
  );
  for (const comment of comments) {
    if (comment.parentId !== undefined && !ids.has(comment.parentId)) {
      throw new DocxImportError(
        "invalid_package",
        "Comment reply references a missing parent",
        "word/commentsExtended.xml",
      );
    }
  }
  const visitState = new Map<string, 1 | 2>();
  for (const comment of comments) {
    if (visitState.get(comment.id) === 2) continue;
    const path: string[] = [];
    let current: ImportedComment | undefined = comment;
    while (current && visitState.get(current.id) === undefined) {
      visitState.set(current.id, 1);
      path.push(current.id);
      current = current.parentId === undefined ? undefined : commentById.get(current.parentId);
    }
    if (current && visitState.get(current.id) === 1) {
      throw new DocxImportError(
        "invalid_package",
        "Comment reply graph contains a cycle",
        "word/commentsExtended.xml",
      );
    }
    for (const id of path) visitState.set(id, 2);
  }
  type Counts = { start: number; end: number; reference: number };
  const storyCountsByComment = new Map<string, Counts[]>();
  const countStory = (items: readonly ImportedBlock[]): void => {
    const counts = new Map<string, Counts>();
    const walk = (nested: readonly ImportedBlock[]): void => {
      for (const block of nested) {
        if (block.kind === "paragraph") {
          for (const anchor of block.commentAnchors) {
            if (!ids.has(anchor.commentId))
              throw new DocxImportError(
                "invalid_package",
                "Document references a missing comment",
                "word/comments.xml",
              );
            if (!roots.has(anchor.commentId))
              throw new DocxImportError(
                "invalid_package",
                "Document anchors a comment reply instead of its root",
                "word/comments.xml",
              );
            const count = counts.get(anchor.commentId) ?? { start: 0, end: 0, reference: 0 };
            count[anchor.kind] += 1;
            counts.set(anchor.commentId, count);
          }
        } else if (block.kind === "table") {
          for (const row of block.rows) for (const cell of row.cells) walk(cell.blocks);
        }
      }
    };
    walk(items);
    for (const [commentId, count] of counts) {
      const stories = storyCountsByComment.get(commentId);
      if (stories) stories.push(count);
      else storyCountsByComment.set(commentId, [count]);
    }
  };
  countStory(blocks);
  for (const item of [...headers, ...footers]) countStory(item.blocks);
  for (const comment of comments) {
    const anchoredStories = storyCountsByComment.get(comment.id) ?? [];
    if (comment.parentId === undefined) {
      if (anchoredStories.length !== 1) {
        throw new DocxImportError(
          "invalid_package",
          "Root comment must be anchored in exactly one document story",
          "word/document.xml",
        );
      }
      const count = anchoredStories[0] as Counts;
      // OOXML permits point comments with either or both range markers absent;
      // the commentReference remains the authoritative anchor.
      if (count.reference !== 1 || count.start > 1 || count.end > 1) {
        throw new DocxImportError(
          "invalid_package",
          "Comment story has duplicate or missing reference anchors",
          "word/document.xml",
        );
      }
    } else if (anchoredStories.length > 0) {
      throw new DocxImportError(
        "invalid_package",
        "Comment replies must not have document anchors",
        "word/document.xml",
      );
    }
  }
}
