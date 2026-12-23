import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { resolve } from "node:path";
import { isAbsolute } from "node:path";

export async function rejectSymlinkIfPresent(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink())
      throw new TypeError("outputRoot must not be a symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function rejectBroadOutput(path: string): void {
  const normalized = resolve(path);
  if (normalized === resolve("/") || normalized === dirname(normalized)) {
    throw new TypeError("outputRoot is too broad");
  }
}

export function requireAbsolute(path: string, name: string): void {
  if (!isAbsolute(path)) throw new TypeError(`${name} must be absolute`);
}
