import type { DocumentTextRun, DocumentTextStyle, TrackedChange } from "../document";
import type { DocxModule, DocxParagraphChild } from "./export-context";
import { normalizeHex } from "../document/validation";

export function commentReferenceRun(numericId: number, docx: DocxModule): import("docx").TextRun {
  return new docx.TextRun({ children: [new docx.CommentReference(numericId)] });
}

export function toDocxChangedTextRun(
  text: string,
  style: DocumentTextStyle,
  active: { change: TrackedChange; numericId: number } | undefined,
  docx: DocxModule,
): DocxParagraphChild {
  const options = docxTextRunOptions(text, style, docx);
  if (!active) return materializedTextRun(text, options, docx);
  const changeOptions = {
    ...options,
    id: active.numericId,
    author: active.change.author,
    date: active.change.createdAt,
  };
  return active.change.kind === "insert"
    ? new docx.InsertedTextRun(changeOptions)
    : new docx.DeletedTextRun(changeOptions);
}

export function toDocxTextRun(run: DocumentTextRun, docx: DocxModule): import("docx").TextRun {
  return materializedTextRun(run.text, docxTextRunOptions(run.text, run.style, docx), docx);
}

function materializedTextRun(
  text: string,
  options: import("docx").IRunOptions,
  docx: DocxModule,
): import("docx").TextRun {
  if (text.length > 0) return new docx.TextRun(options);
  // `docx` elides an empty TextRun entirely, including its run properties.
  // An explicit empty w:t keeps insertion-point formatting without adding a
  // Unicode sentinel that would alter the document's text semantics.
  const { text: _text, children: _children, ...properties } = options;
  return new docx.Run({
    ...properties,
    children: [new docx.EmptyElement("w:t")],
  }) as import("docx").TextRun;
}

export function docxTextRunOptions(
  text: string,
  style: DocumentTextStyle,
  docx: DocxModule,
): import("docx").IRunOptions {
  return {
    ...(text.includes("\t") || text.includes("\n")
      ? { children: docxTextChildren(text, docx) }
      : { text }),
    ...(style.fontFamily ? { font: style.fontFamily } : {}),
    ...(style.fontSizePt !== undefined ? { size: Math.round(style.fontSizePt * 2) } : {}),
    ...(style.color ? { color: normalizeHex(style.color).slice(1) } : {}),
    ...(style.bold !== undefined ? { bold: style.bold } : {}),
    ...(style.italic !== undefined ? { italics: style.italic } : {}),
    ...(style.underline !== undefined
      ? {
          underline: {
            type: style.underline ? docx.UnderlineType.SINGLE : docx.UnderlineType.NONE,
          },
        }
      : {}),
    ...(style.strike !== undefined ? { strike: style.strike } : {}),
  };
}

function docxTextChildren(
  text: string,
  docx: DocxModule,
): Array<string | import("docx").Tab | import("docx").CarriageReturn> {
  const children: Array<string | import("docx").Tab | import("docx").CarriageReturn> = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character !== "\t" && character !== "\n") continue;
    if (index > start) children.push(text.slice(start, index));
    children.push(character === "\t" ? new docx.Tab() : new docx.CarriageReturn());
    start = index + 1;
  }
  if (start < text.length) children.push(text.slice(start));
  return children;
}
