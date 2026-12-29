import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";

/** The longest profile path Chrome is given as it is. Measured on Windows:
 * 200 characters start, 230 don't. */
const MAX_DIRECT_PROFILE_PATH = 200;
/** What a session adds to the controller root to reach its profile. */
const PROFILE_SUFFIX = "/sessions/00000000-0000-0000-0000-000000000000/profile".length;

/** Where a controller keeps its files on Windows: `root` itself, or the same
 * folder reached through a short link when Chrome could not use a profile
 * folder that deep.
 *
 * With a profile path close to the 260-character limit, Chrome on Windows
 * exits with code 0 or 21, or never writes DevToolsActivePort. A controller
 * root in an app-private data folder is that long. Chrome opens the same
 * profile normally through a short directory junction, which needs no special
 * rights.
 *
 * The link is kept under `%USERPROFILE%\.config\opengeni`, not in the
 * application data folder: Windows gives a packaged app a private copy of new
 * files there, so a Chrome running outside the package would not see the link.
 *
 * It leads to the root's parent, so the root itself stays an ordinary folder.
 * It is named after the root and kept, since the same root is opened again. */
export async function shortControllerRoot(
  root: string,
  userProfile: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform !== "win32" || root.length + PROFILE_SUFFIX <= MAX_DIRECT_PROFILE_PATH) return root;
  if (!userProfile || !win32.isAbsolute(userProfile)) return root;
  const parent = dirname(root);
  const name = createHash("sha256").update(parent.toLowerCase()).digest("hex").slice(0, 16);
  const link = join(userProfile, ".config", "opengeni", "b", name);
  const short = join(link, basename(root));
  if (short.length >= root.length) return root;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const target = await realpath(parent);
  // Read before the check below, so a link another controller makes meanwhile
  // is never taken for an old one and removed.
  const existing = await lstat(link).catch(() => null);
  if (await leadsTo(link, target)) return short;
  await mkdir(dirname(link), { recursive: true });
  // Removes only a link that leads somewhere else, never a folder.
  if (existing && !existing.isSymbolicLink())
    throw new Error("the short controller path is taken by a folder");
  if (existing) await rm(link, { force: true });
  // Another controller may make the same link first; then it is used as it is.
  const failure = await symlink(target, link, "junction").then(
    () => null,
    (error: unknown) => error,
  );
  if (await leadsTo(link, target)) return short;
  throw failure ?? new Error("the short controller path does not lead to the controller's folder");
}

/** Whether `link` is a link to `target`, a path already resolved. */
async function leadsTo(link: string, target: string): Promise<boolean> {
  const metadata = await lstat(link).catch(() => null);
  if (!metadata?.isSymbolicLink()) return false;
  return (await realpath(link).catch(() => null)) === target;
}
