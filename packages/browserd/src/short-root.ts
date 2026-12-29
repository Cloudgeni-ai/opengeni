import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";

/** Where a controller keeps its files on Windows: the same folder as `root`,
 * reached through a short link when that makes the path shorter.
 *
 * Chrome on Windows can't use a profile folder whose own path is close to the
 * 260-character limit: with 230 characters or more it exits with code 0 or 21,
 * or never writes DevToolsActivePort. A controller root in an app-private data
 * folder is that long before the profile's own part is added. Chrome opens the
 * same profile normally through a short directory junction, which needs no
 * special rights.
 *
 * The junction leads to the root's parent, so the root itself stays an
 * ordinary folder. It is named after the root and kept, since the same root
 * is opened again. */
export async function shortControllerRoot(
  root: string,
  localAppData: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform !== "win32" || !localAppData || !win32.isAbsolute(localAppData)) return root;
  const target = dirname(root);
  const name = createHash("sha256").update(target.toLowerCase()).digest("hex").slice(0, 16);
  const link = join(localAppData, "Opengeni", "b", name);
  const short = join(link, basename(root));
  if (short.length >= root.length) return root;
  await mkdir(target, { recursive: true, mode: 0o700 });
  if (await leadsTo(link, target)) return short;
  await mkdir(dirname(link), { recursive: true });
  // Removes only a link that leads somewhere else, never a folder.
  const existing = await lstat(link).catch(() => null);
  if (existing && !existing.isSymbolicLink())
    throw new Error("the short controller path is taken by a folder");
  if (existing) await rm(link);
  await symlink(target, link, "junction");
  if (!(await leadsTo(link, target)))
    throw new Error("the short controller path does not lead to the controller's folder");
  return short;
}

async function leadsTo(link: string, target: string): Promise<boolean> {
  const metadata = await lstat(link).catch(() => null);
  if (!metadata?.isSymbolicLink()) return false;
  const [found, wanted] = await Promise.all([realpath(link).catch(() => null), realpath(target)]);
  return found === wanted;
}
