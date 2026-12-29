import type { FsTreeNode } from "@opengeni/contracts";

export function sniffBinary(bytes: Buffer): boolean {
  const n = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

export function findTypeToNode(t: string): FsTreeNode["type"] {
  if (t === "d") return "dir";
  if (t === "f") return "file";
  if (t === "l") return "symlink";
  return "other";
}

export function safeInt(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

export function safeOctal(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseInt(s, 8);
  return Number.isFinite(n) ? n : null;
}

export function mtimeToMs(s: string | undefined): number | null {
  if (s === undefined) return null;
  const f = Number.parseFloat(s);
  return Number.isFinite(f) ? Math.round(f * 1000) : null;
}

export function sortTree(node: FsTreeNode): void {
  if (!node.children) return;
  node.children.sort((a, b) => {
    if (a.type === "dir" && b.type !== "dir") return -1;
    if (a.type !== "dir" && b.type === "dir") return 1;
    return a.name.localeCompare(b.name);
  });
  for (const child of node.children) sortTree(child);
}

export function isImagePath(p: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|ico|svg|tiff?)$/i.test(p);
}
