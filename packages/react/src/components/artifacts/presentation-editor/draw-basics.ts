import type {
  PresentationFill,
  PresentationLine,
  PresentationPosition,
  PresentationTextStyle,
} from "@opengeni/artifact-tool/reference";
import type { OpenGeniText } from "../../../messages/runtime";

export function drawText(
  t: OpenGeniText,
  context: CanvasRenderingContext2D,
  text: string,
  style: PresentationTextStyle,
  position: PresentationPosition,
): void {
  const fontSize = style.fontSize ?? 18;
  const fontStyle = style.italic ? "italic " : "";
  const fontWeight = style.bold ? "700 " : "400 ";
  context.font = `${fontStyle}${fontWeight}${fontSize}px ${style.fontFamily ?? t("artifacts.presentationEditor.arialSansSerif")}`;
  context.fillStyle = resolveColor(style.color ?? "slate-950");
  context.textAlign =
    style.alignment === "center" ? "center" : style.alignment === "right" ? "right" : "left";
  context.textBaseline = "top";
  const x =
    style.alignment === "center"
      ? position.left + position.width / 2
      : style.alignment === "right"
        ? position.left + position.width
        : position.left;
  const lineHeight = fontSize * 1.2;
  const lines = wrapCanvasText(context, text, position.width);
  const totalHeight = lines.length * lineHeight;
  const top =
    style.verticalAlignment === "middle"
      ? position.top + (position.height - totalHeight) / 2
      : style.verticalAlignment === "bottom"
        ? position.top + position.height - totalHeight
        : position.top;
  context.save();
  context.beginPath();
  context.rect(position.left, position.top, position.width, position.height);
  context.clip();
  lines.forEach((line, index) => context.fillText(line, x, top + index * lineHeight));
  context.restore();
}

function wrapCanvasText(context: CanvasRenderingContext2D, text: string, width: number): string[] {
  const result: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      result.push("");
      continue;
    }
    let line = words[0] ?? "";
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index] ?? "";
      const candidate = `${line} ${word}`;
      if (context.measureText(candidate).width <= width || line.length === 0) line = candidate;
      else {
        result.push(line);
        line = word;
      }
    }
    result.push(line);
  }
  return result;
}

export function applyFillAndLine(
  context: CanvasRenderingContext2D,
  fill: PresentationFill,
  line: PresentationLine,
  lineOnly: boolean,
): void {
  if (!lineOnly && resolveColor(fill) !== "transparent") {
    context.fillStyle = resolveColor(fill);
    context.fill();
  }
  if (
    line.style !== "none" &&
    resolveColor(line.fill ?? "slate-900") !== "transparent" &&
    (line.width ?? 1) > 0
  ) {
    context.strokeStyle = resolveColor(line.fill ?? "slate-900");
    context.lineWidth = line.width ?? 1;
    context.setLineDash(line.style === "dash" ? [8, 5] : line.style === "dot" ? [2, 4] : []);
    context.stroke();
    context.setLineDash([]);
  }
}

export function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(Math.max(0, radius), width / 2, height / 2);
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

export function resolveRadius(
  value: number | string | undefined,
  position: PresentationPosition,
): number {
  if (typeof value === "number") return value;
  const min = Math.min(position.width, position.height);
  const preset = value?.startsWith("rounded-") ? value.slice("rounded-".length) : undefined;
  if (preset === "full") return min / 2;
  if (preset === "2xl") return 16;
  if (preset === "xl") return 12;
  if (preset === "lg") return 8;
  return 6;
}

const COLORS: Record<string, string> = {
  none: "transparent",
  transparent: "transparent",
  white: "#ffffff",
  black: "#000000",
  "slate-50": "#f8fafc",
  "slate-100": "#f1f5f9",
  "slate-200": "#e2e8f0",
  "slate-300": "#cbd5e1",
  "slate-400": "#94a3b8",
  "slate-500": "#64748b",
  "slate-600": "#475569",
  "slate-700": "#334155",
  "slate-800": "#1e293b",
  "slate-900": "#0f172a",
  "slate-950": "#020617",
};

export function resolveColor(fill: PresentationFill): string {
  const value = typeof fill === "string" ? fill : fill.color;
  return COLORS[value] ?? value;
}
