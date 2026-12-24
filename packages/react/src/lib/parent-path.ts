/** Parent dir of a workspace-relative POSIX path ("" for a root entry). */
export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "" : path.slice(0, i);
}
