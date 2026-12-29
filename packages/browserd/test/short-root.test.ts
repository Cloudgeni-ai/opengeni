import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortControllerRoot } from "../src/short-root";

const created: string[] = [];

afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "bsr-")));
  created.push(base);
  const scope = join(base, "app-private-data".repeat(4), "browserd", "scopes", "a".repeat(64));
  await mkdir(scope, { recursive: true });
  return { root: join(scope, "state"), profile: join(base, "l"), scope };
}

const shorten = (root: string, profile: string | undefined) =>
  shortControllerRoot(root, profile, "win32");

/** The one link made under `profile`. */
async function onlyLink(profile: string) {
  const folder = join(profile, ".config", "opengeni", "b");
  const names = await readdir(folder);
  expect(names).toHaveLength(1);
  return join(folder, names[0]!);
}

describe("short controller root on Windows", () => {
  test("a long root is reached through a short link, and the root itself is no link", async () => {
    const { root, profile, scope } = await fixture();
    const short = await shorten(root, profile);
    expect(short.length).toBeLessThan(root.length);
    await mkdir(short);
    expect((await lstat(short)).isSymbolicLink()).toBe(false);
    await writeFile(join(short, "kept"), "same folder");
    expect(await readFile(join(root, "kept"), "utf8")).toBe("same folder");
    expect(await realpath(await onlyLink(profile))).toBe(await realpath(scope));

    // The next controller for the same root reuses the link.
    expect(await shorten(root, profile)).toBe(short);
    await onlyLink(profile);
  });

  test("controllers that start at the same time all get the short path", async () => {
    const { root, profile } = await fixture();
    const paths = await Promise.all(Array.from({ length: 8 }, () => shorten(root, profile)));
    expect(new Set(paths).size).toBe(1);
    expect(paths[0]!.length).toBeLessThan(root.length);
    await onlyLink(profile);
  });

  test("the link is used only when Chrome could not use the profile path itself", async () => {
    const { profile } = await fixture();
    // "/sessions/<id>/profile" adds 54 characters.
    const fits = join(profile, "s".repeat(146 - profile.length - 7), "state");
    expect(fits).toHaveLength(146);
    expect(await shorten(fits, profile)).toBe(fits);
    const tooLong = join(profile, "s".repeat(147 - profile.length - 7), "state");
    expect((await shorten(tooLong, profile)).length).toBeLessThan(tooLong.length);
  });

  test("two roots never share a link", async () => {
    const { root, profile, scope } = await fixture();
    const other = join(`${scope.slice(0, -1)}b`, "state");
    expect(await shorten(root, profile)).not.toBe(await shorten(other, profile));
  });

  test("a link that leads elsewhere, or nowhere, is replaced without touching its target", async () => {
    const { root, profile, scope } = await fixture();
    const short = await shorten(root, profile);
    const link = await onlyLink(profile);
    const elsewhere = join(profile, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "kept"), "kept");
    await unlink(link);
    await symlink(elsewhere, link, "junction");
    expect(await shorten(root, profile)).toBe(short);
    expect(await realpath(link)).toBe(await realpath(scope));
    expect(await readFile(join(elsewhere, "kept"), "utf8")).toBe("kept");

    await unlink(link);
    await symlink(join(profile, "gone"), link, "junction");
    expect(await shorten(root, profile)).toBe(short);
    expect(await realpath(link)).toBe(await realpath(scope));
  });

  test("a folder in the link's place is never removed", async () => {
    const { root, profile } = await fixture();
    await shorten(root, profile);
    const link = await onlyLink(profile);
    await unlink(link);
    await mkdir(link);
    await writeFile(join(link, "kept"), "kept");
    await expect(shorten(root, profile)).rejects.toThrow("taken by a folder");
    expect(await readFile(join(link, "kept"), "utf8")).toBe("kept");
  });

  test("a root that is already short, another platform and a missing data folder change nothing", async () => {
    const { root, profile } = await fixture();
    expect(await shorten(join(profile, "s", "state"), profile)).toBe(join(profile, "s", "state"));
    expect(await shortControllerRoot(root, profile, "linux")).toBe(root);
    expect(await shorten(root, undefined)).toBe(root);
    expect(await shorten(root, "relative")).toBe(root);
    await expect(lstat(profile)).rejects.toThrow("ENOENT");
  });
});
