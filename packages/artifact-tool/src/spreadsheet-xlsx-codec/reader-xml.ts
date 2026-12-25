/** A part of a text, from `start` up to but not including `end`. */
export type TextSpan = { start: number; end: number };

/** Excel's last day, 31 December 9999, with any time on it. */
const DATE_SERIAL_END = 2_958_466;

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;

/**
 * Whether ExcelJS reads the operands of an input rule as what they are. It takes those of these
 * types for numbers, and makes up another number, or none, from a reference or a calculation.
 */
export function isReadableRule(type: string, operands: readonly (string | null)[]): boolean {
  if (operands.includes(null)) return false;
  if (!["date", "whole", "textLength", "decimal"].includes(type)) return true;
  return operands.every((operand) => {
    const text = operand!.trim();
    const value = Number(text);
    if (text.length > 64 || !NUMBER.test(text) || !Number.isFinite(value)) return false;
    if (type === "date") return value >= 0 && value < DATE_SERIAL_END;
    return type === "decimal" || Number.parseInt(text, 10) === value;
  });
}

/**
 * The same part without the omitted elements, and with CDATA as ordinary text, which ExcelJS
 * would skip. The text is well-formed and has no DTD or processing instructions, so outside a
 * comment `<![CDATA[` is nothing else.
 */
export function xmlForReader(xml: string, omitted: readonly TextSpan[]): string {
  const parts: string[] = [];
  let position = 0;
  for (const { start, end } of omitted) {
    parts.push(xml.slice(position, start));
    position = end;
  }
  parts.push(xml.slice(position));
  return parts
    .join("")
    .replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>/gu, (match, text: string | undefined) =>
      text === undefined
        ? match
        : text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
}
