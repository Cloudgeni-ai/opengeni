import {
  type Document,
  type DocumentBlock,
  type DocumentCommentThread,
  DocumentParagraph,
  type DocumentParagraphStyle,
  type DocumentStoryBlock,
  type TrackedChange,
} from "../document";
import { docxTextRunOptions } from "./export-text-runs";
import { appendMap, initials } from "./values";

export type DocxModule = typeof import("docx");

export type DocxBlock = import("docx").Paragraph | import("docx").Table;

export type DocxParagraphChild = import("docx").ParagraphChild;

export type DocxContext = {
  readonly commentsByBlock: Map<
    string,
    Array<{ thread: DocumentCommentThread; numericId: number }>
  >;
  readonly changesByBlock: Map<string, Array<{ change: TrackedChange; numericId: number }>>;
  readonly commentDefinitions: import("docx").ICommentOptions[];
  readonly listInstances: Map<string, number>;
};

export function buildDocxContext(document: Document, docx: DocxModule): DocxContext {
  const commentsByBlock = new Map<
    string,
    Array<{ thread: DocumentCommentThread; numericId: number }>
  >();
  const commentDefinitions: import("docx").ICommentOptions[] = [];
  let commentId = 0;
  for (const thread of document.comments.items) {
    const rootId = commentId++;
    appendMap(commentsByBlock, thread.blockId, { thread, numericId: rootId });
    thread.replies.forEach((reply, index) => {
      const id = index === 0 ? rootId : commentId++;
      commentDefinitions.push({
        id,
        ...(index > 0 ? { parentId: rootId } : {}),
        author: reply.author,
        initials: initials(reply.author),
        date: new Date(reply.createdAt),
        ...(index === 0 ? { resolved: thread.resolved } : {}),
        children: [
          new docx.Paragraph({
            children: [new docx.TextRun(docxTextRunOptions(reply.text, {}, docx))],
          }),
        ],
      });
    });
  }
  const changesByBlock = new Map<string, Array<{ change: TrackedChange; numericId: number }>>();
  document.changes.items.forEach((change, numericId) =>
    appendMap(changesByBlock, change.blockId, { change, numericId }),
  );
  return {
    commentsByBlock,
    changesByBlock,
    commentDefinitions,
    listInstances: buildListInstances(document),
  };
}

export function numberingConfig(docx: DocxModule): import("docx").INumberingOptions["config"] {
  const makeLevels = (kind: "bullet" | "number"): import("docx").ILevelsOptions[] =>
    Array.from({ length: 9 }, (_, level) => ({
      level,
      format: kind === "bullet" ? docx.LevelFormat.BULLET : docx.LevelFormat.DECIMAL,
      text: kind === "bullet" ? ["•", "◦", "▪"][level % 3]! : `%${level + 1}.`,
      alignment: docx.AlignmentType.LEFT,
      style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
    }));
  return [
    { reference: "opengeni-bullet", levels: makeLevels("bullet") },
    { reference: "opengeni-number", levels: makeLevels("number") },
  ];
}

function buildListInstances(document: Document): Map<string, number> {
  const instances = new Map<string, number>();
  const explicitInstances = new Map<string, number>();
  let instance = 0;
  const visit = (blocks: readonly (DocumentBlock | DocumentStoryBlock)[]): void => {
    let activeKind: "bullet" | "number" | undefined;
    for (const block of blocks) {
      if (!(block instanceof DocumentParagraph) || !block.style.list) {
        activeKind = undefined;
        continue;
      }
      const explicitId = block.style.list.instanceId;
      if (explicitId) {
        const key = `${block.style.list.kind}:${explicitId}`;
        let explicitInstance = explicitInstances.get(key);
        if (explicitInstance === undefined) {
          explicitInstance = ++instance;
          explicitInstances.set(key, explicitInstance);
        }
        instances.set(block.id, explicitInstance);
        activeKind = undefined;
        continue;
      }
      if (activeKind !== block.style.list.kind) instance += 1;
      activeKind = block.style.list.kind;
      instances.set(block.id, instance);
    }
  };
  visit(document.blocks.items);
  for (const section of document.sections.items)
    for (const story of section.allStories()) visit(story.items);
  return instances;
}

export function alignment(
  value: DocumentParagraphStyle["alignment"],
  docx: DocxModule,
): (typeof import("docx").AlignmentType)[keyof typeof import("docx").AlignmentType] | undefined {
  if (!value) return undefined;
  return {
    left: docx.AlignmentType.LEFT,
    center: docx.AlignmentType.CENTER,
    right: docx.AlignmentType.RIGHT,
    justify: docx.AlignmentType.JUSTIFIED,
  }[value];
}
