import { FileBlob } from "../file-blob";
import { boundInspectionRecords } from "../inspection";
import {
  InvalidPresentationInputError,
  type PresentationFill,
  type PresentationInspectResult,
  type PresentationPosition,
} from "./contract";

export function colorValue(fill: PresentationFill): string {
  if (typeof fill !== "string") {
    if (!fill || typeof fill !== "object" || (fill.type !== undefined && fill.type !== "solid")) {
      throw new InvalidPresentationInputError("fill", "must be a string or a solid color object");
    }
  }
  const value = typeof fill === "string" ? fill : fill.color;
  if (typeof value !== "string") {
    throw new InvalidPresentationInputError("color", "must be a string");
  }
  if (value === "none") return "none";
  const token = COLOR_TOKENS[value];
  if (token) return token;
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`.toLowerCase();
  }
  throw new InvalidPresentationInputError("color", "must be a known token, none, #RGB, or #RRGGBB");
}

const COLOR_TOKENS: Readonly<Record<string, string>> = {
  white: "#ffffff",
  black: "#000000",
  accent1: "#2563eb",
  accent2: "#0f766e",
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

export function projectRecord(
  record: Record<string, unknown>,
  includeText: string | undefined,
  excludeText: string | undefined,
): Record<string, unknown> {
  const include = parseProjection(includeText);
  const exclude = parseProjection(excludeText);
  if (include.size === 0 && exclude.size === 0) return record;
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if ((include.size === 0 || include.has(key)) && !exclude.has(key)) projected[key] = value;
  }
  return projected;
}

function parseProjection(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  );
}

export function boundPresentationRecords(
  records: Array<Record<string, unknown>>,
  maxChars: number,
): PresentationInspectResult {
  if (!Number.isInteger(maxChars) || maxChars <= 0)
    throw new Error("inspect maxChars must be a positive integer");
  return boundInspectionRecords(records, maxChars);
}

export function jsonBlob(value: unknown, name: string): FileBlob {
  return new FileBlob([JSON.stringify(value, null, 2)], { name, type: "application/json" });
}

export function positionTuple(position: PresentationPosition): [number, number, number, number] {
  return [position.left, position.top, position.width, position.height];
}

export function finiteOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) {
    throw new InvalidPresentationInputError("number", "must be finite");
  }
  return value;
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}
