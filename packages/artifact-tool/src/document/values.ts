import type { DocumentSectionStories } from "./blocks";

export function readonlyArrayView<T>(storage: T[], label: string): readonly T[] {
  return new Proxy(storage, {
    set(): boolean {
      throw new Error(`${label} are read-only; use the authoritative mutation API`);
    },
    deleteProperty(): boolean {
      throw new Error(`${label} are read-only; use the authoritative mutation API`);
    },
    defineProperty(): boolean {
      throw new Error(`${label} are read-only; use the authoritative mutation API`);
    },
    preventExtensions(): boolean {
      throw new Error(`${label} are read-only; use the authoritative mutation API`);
    },
    setPrototypeOf(): boolean {
      throw new Error(`${label} are read-only; use the authoritative mutation API`);
    },
  });
}

export function createNamespace(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function storyCounts(stories: DocumentSectionStories): Record<string, number> {
  return {
    default: stories.default.items.length,
    first: stories.first.items.length,
    even: stories.even.items.length,
  };
}

export function inspectCharacterLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000) {
    throw new Error("Document inspection maxChars must be an integer between 1 and 1000000");
  }
  return limit;
}
