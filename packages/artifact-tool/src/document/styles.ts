import type {
  DocumentParagraphStyle,
  DocumentTableStyle,
  DocumentTextStyle,
  DocumentTextStylePatch,
} from "./contract";
import type { DocumentTextRun } from "./text-run";

export function cloneParagraphStyle(style: DocumentParagraphStyle): DocumentParagraphStyle {
  return { ...style, ...(style.list ? { list: { ...style.list } } : {}) };
}

export function freezeParagraphStyle(style: DocumentParagraphStyle): DocumentParagraphStyle {
  const clone = cloneParagraphStyle(style);
  if (clone.list) Object.freeze(clone.list);
  return Object.freeze(clone);
}

export function cloneTableStyle(style: DocumentTableStyle): DocumentTableStyle {
  return {
    ...style,
    ...(style.columnWidthsPt ? { columnWidthsPt: [...style.columnWidthsPt] } : {}),
  };
}

export function freezeTableStyle(style: DocumentTableStyle): DocumentTableStyle {
  const clone = cloneTableStyle(style);
  if (clone.columnWidthsPt) Object.freeze(clone.columnWidthsPt);
  return Object.freeze(clone);
}

export function freezeTableRows(
  rows: DocumentTextRun[][][],
): readonly (readonly (readonly DocumentTextRun[])[])[] {
  for (const row of rows) {
    for (const cell of row) Object.freeze(cell);
    Object.freeze(row);
  }
  return Object.freeze(rows) as readonly (readonly (readonly DocumentTextRun[])[])[];
}

export function applyTextStylePatch(
  style: DocumentTextStyle,
  patch: DocumentTextStylePatch,
): DocumentTextStyle {
  const result: DocumentTextStyle = { ...style };
  for (const key of [
    "fontFamily",
    "fontSizePt",
    "color",
    "bold",
    "italic",
    "underline",
    "strike",
  ] as const) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null || value === undefined) delete result[key];
    else Object.assign(result, { [key]: value });
  }
  return result;
}
