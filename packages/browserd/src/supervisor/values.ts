import { createHash } from "node:crypto";
import type { BrowserProfileManifest } from "../state-artifact";

export function validateLocale(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)) {
    throw new Error("network route locale is invalid");
  }
  try {
    if (Intl.getCanonicalLocales(value).length !== 1) throw new Error();
  } catch {
    throw new Error("network route locale is unsupported");
  }
}

export function validateTimezone(value: string): void {
  if (/[,\r\n\0]/u.test(value)) throw new Error("network route timezone is invalid");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
  } catch {
    throw new Error("network route timezone is unsupported");
  }
}

export function browserManifestDigest(manifest: BrowserProfileManifest): string {
  return createHash("sha256").update(canonicalJson(manifest), "utf8").digest("hex");
}

export function browserRuntimePlatform(): BrowserProfileManifest["platform"] | null {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return null;
}

export function browserRuntimeArchitecture(): BrowserProfileManifest["architecture"] | null {
  return process.arch === "x64" || process.arch === "arm64" ? process.arch : null;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object") {
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      if (input[key] === undefined) {
        throw new Error("canonical JSON cannot contain undefined");
      }
      output[key] = canonicalValue(input[key]);
    }
    return output;
  }
  throw new Error("value cannot be represented as canonical JSON");
}

export function boundedPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be positive`);
  return value;
}

export function boundedText(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

export function boundedOpaqueText(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): string {
  const text = boundedText(value, minimum, maximum, label);
  if (text.trim() !== text || /[\u0000-\u001f\u007f]/u.test(text)) {
    throw new Error(`${label} is invalid`);
  }
  return text;
}
