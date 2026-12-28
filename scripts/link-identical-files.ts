import { createHash } from "node:crypto";
import { link, lstat, readdir, readFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Store byte-identical files under `root` once, as hard links. Every path
 * keeps its content, so readers see no difference; an image layer that keeps
 * the links carries the bytes once. Only for finished, read-only output: a
 * later write through one path would change the others.
 */
export async function linkIdenticalFiles(root: string): Promise<{ files: number; bytes: number }> {
  const firstPaths = new Map<string, string>();
  let files = 0;
  let bytes = 0;
  for (const path of await listFiles(resolve(root))) {
    const { mode, uid, gid, size } = await lstat(path);
    if (size === 0) continue;
    // Links share one inode, so only files with the same owner and mode match.
    const digest = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    const key = [mode, uid, gid, digest].join(":");
    const first = firstPaths.get(key);
    if (first === undefined) {
      firstPaths.set(key, path);
      continue;
    }
    if ((await lstat(first)).ino === (await lstat(path)).ino) continue;
    const replacement = `${path}.link`;
    await link(first, replacement);
    await rename(replacement, path);
    files += 1;
    bytes += size;
  }
  return { files, bytes };
}

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("usage: link-identical-files.ts <directory>");
  const { files, bytes } = await linkIdenticalFiles(root);
  console.log(`Linked ${files} identical files (${bytes} bytes stored once).`);
}
