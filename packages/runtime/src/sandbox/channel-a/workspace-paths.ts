import {
  connectedMachinePathWithinRoot,
  isConnectedMachineAbsolutePath,
  isWindowsConnectedMachinePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import { ChannelANotFoundError, ChannelAValidationError } from "./errors";

// Detect the provider's native-readFile workspace-escape rejection — a symlink
// whose target resolves outside the sandbox root. Modal phrases it "Sandbox path
// failed remote validation: workspace escape: <target>"; we match loosely so a
// wording tweak still classifies it. The caller must preserve the rejection;
// it must never fall back to a path that follows the escaping link.
export function isWorkspaceEscapeError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const lower = msg.toLowerCase();
  return (
    lower.includes("workspace escape") ||
    lower.includes("escapes the workspace") ||
    lower.includes("outside workspace") ||
    (lower.includes("remote validation") && lower.includes("escape"))
  );
}

/** Classify only provider errors that carry an explicit path-miss fact. Generic
 * 404s and "not found" text are unsafe here because they can describe the box or
 * session disappearing rather than the requested file. */
export function isDefinitePathNotFoundError(error: unknown): boolean {
  if (error instanceof ChannelANotFoundError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown; osNotFound?: unknown };
  return (
    candidate.osNotFound === true ||
    candidate.code === "ENOENT" ||
    candidate.errno === "ENOENT" ||
    candidate.errno === -2
  );
}

/** Batch writes accept only plain relative segments: no absolute paths, dot
 * segments, backslashes, or control characters. */
export function strictWorkspaceRelativePath(path: string, kind: "directory" | "file"): string {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 4_096 ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(path) ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new ChannelAValidationError(`${kind} path must be a plain relative path: ${path}`);
  }
  return path;
}

function normalizeRelPath(p: string): string {
  const path = p ?? "";
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") start += 1;
  while (end > start && path[end - 1] === "/") end -= 1;
  return path.slice(start, end);
}

export function assertSafeRelPathOrRoot(p: string, workspaceRoot = ""): string {
  const portable = isWindowsConnectedMachinePath(workspaceRoot) ? p.replaceAll("\\", "/") : p;
  const segments = portable.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new ChannelAValidationError(`path traversal is not allowed: ${p}`);
  }
  if (!isConnectedMachineAbsolutePath(portable)) return normalizeRelPath(portable);

  if (!workspaceRoot || !connectedMachinePathWithinRoot(workspaceRoot, portable)) {
    throw new ChannelAValidationError(`absolute path is outside the workspace root: ${p}`);
  }
  return resolveConnectedMachinePath(workspaceRoot, portable);
}

// Relative paths remain supported for compatibility. An absolute path is valid
// only when the service has an absolute workspace root and the path stays under
// that root; the exact path is then forwarded to the selected target unchanged.
export function assertSafeRelPath(p: string, workspaceRoot = ""): string {
  const norm = assertSafeRelPathOrRoot(p, workspaceRoot);
  if (norm === "") throw new ChannelAValidationError("path is required");
  return norm;
}

export function assertPortableWorkspaceFilePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 4_096 ||
    value !== value.trim() ||
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new ChannelAValidationError("workspace import destination path is invalid");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length < 1 ||
        segment === "." ||
        segment === ".." ||
        /[<>:"|?*]/u.test(segment) ||
        /[ .]$/u.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment),
    )
  ) {
    throw new ChannelAValidationError("workspace import destination path is invalid");
  }
  return value;
}

export function assertSafePruneDirectoryName(name: string): string {
  if (name.length > 255 || !/^[A-Za-z0-9._@+-]+$/.test(name) || name === "." || name === "..") {
    throw new ChannelAValidationError(`invalid directory prune name: ${JSON.stringify(name)}`);
  }
  return name;
}

export function basename(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : "";
}

export function dirnameAbs(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx > 0 ? p.slice(0, idx) : "";
}

export function dirnameRel(p: string, root: string): string {
  const idx = p.lastIndexOf("/");
  if (idx <= 0) return root;
  return p.slice(0, idx);
}

export function stripDotSlash(rawPath: string, root: string, workspaceRoot = ""): string {
  const windows = isWindowsConnectedMachinePath(workspaceRoot);
  let p = windows ? rawPath.replaceAll("\\", "/") : rawPath;
  p = p.startsWith("./") ? p.slice(2) : p;
  if (isConnectedMachineAbsolutePath(p)) {
    const containmentRoot = isConnectedMachineAbsolutePath(root) ? root : workspaceRoot;
    if (!containmentRoot || !connectedMachinePathWithinRoot(containmentRoot, p)) {
      throw new ChannelAValidationError(
        `listed path is outside the ${isConnectedMachineAbsolutePath(root) ? "requested" : "workspace"} root: ${p}`,
      );
    }
    const absolute = resolveConnectedMachinePath(containmentRoot, p);
    if (isConnectedMachineAbsolutePath(root)) return absolute;
    const relative = relativeConnectedMachinePath(workspaceRoot, absolute);
    if (relative === null) {
      throw new ChannelAValidationError(`listed path is outside the workspace root: ${p}`);
    }
    p = relative;
  }

  if (isConnectedMachineAbsolutePath(root)) {
    const canonicalWorkspaceRoot = workspaceRoot || root;
    const rootRelative = relativeConnectedMachinePath(canonicalWorkspaceRoot, root) ?? "";
    if (rootRelative && (p === rootRelative || p.startsWith(`${rootRelative}/`))) {
      return resolveConnectedMachinePath(canonicalWorkspaceRoot, p);
    }
    return resolveConnectedMachinePath(root, p);
  }

  // find run with workdir=root and findRoot="." gives paths relative to root,
  // but if root is non-empty the relPath should still be workspace-relative.
  if (root && !p.startsWith(`${root}/`) && p !== root) {
    return root ? `${root}/${p}` : p;
  }
  return p;
}
