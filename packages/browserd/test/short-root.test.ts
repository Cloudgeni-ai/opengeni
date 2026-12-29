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
  return { root: join(scope, "state"), local: join(base, "l"), scope };
}

const shorten = (root: string, local: string | undefined) =>
  shortControllerRoot(root, local, "win32");

/** The one link made under `local`. */
async function onlyLink(local: string) {
  const folder = join(local, "Opengeni", "b");
  const names = await readdir(folder);
  expect(names).toHaveLength(1);
  return join(folder, names[0]!);
}

describe("short controller root on Windows", () => {
  test("a long root is reached through a short link, and the root itself is no link", async () => {
    const { root, local, scope } = await fixture();
    const short = await shorten(root, local);
    expect(short.length).toBeLessThan(root.length);
    await mkdir(short);
    expect((await lstat(short)).isSymbolicLink()).toBe(false);
    await writeFile(join(short, "kept"), "same folder");
    expect(await readFile(join(root, "kept"), "utf8")).toBe("same folder");
    expect(await realpath(await onlyLink(local))).toBe(await realpath(scope));

    // The next controller for the same root reuses the link.
    expect(await shorten(root, local)).toBe(short);
    await onlyLink(local);
  });

  test("two roots never share a link", async () => {
    const { root, local, scope } = await fixture();
    const other = join(`${scope.slice(0, -1)}b`, "state");
    expect(await shorten(root, local)).not.toBe(await shorten(other, local));
  });

  test("a link that leads elsewhere, or nowhere, is replaced without touching its target", async () => {
    const { root, local, scope } = await fixture();
    const short = await shorten(root, local);
    const link = await onlyLink(local);
    const elsewhere = join(local, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "kept"), "kept");
    await unlink(link);
    await symlink(elsewhere, link, "junction");
    expect(await shorten(root, local)).toBe(short);
    expect(await realpath(link)).toBe(await realpath(scope));
    expect(await readFile(join(elsewhere, "kept"), "utf8")).toBe("kept");

    await unlink(link);
    await symlink(join(local, "gone"), link, "junction");
    expect(await shorten(root, local)).toBe(short);
    expect(await realpath(link)).toBe(await realpath(scope));
  });

  test("a folder in the link's place is never removed", async () => {
    const { root, local } = await fixture();
    await shorten(root, local);
    const link = await onlyLink(local);
    await unlink(link);
    await mkdir(link);
    await writeFile(join(link, "kept"), "kept");
    await expect(shorten(root, local)).rejects.toThrow("taken by a folder");
    expect(await readFile(join(link, "kept"), "utf8")).toBe("kept");
  });

  test("a root that is already short, another platform and a missing data folder change nothing", async () => {
    const { root, local } = await fixture();
    expect(await shorten(join(local, "s", "state"), local)).toBe(join(local, "s", "state"));
    expect(await shortControllerRoot(root, local, "linux")).toBe(root);
    expect(await shorten(root, undefined)).toBe(root);
    expect(await shorten(root, "relative")).toBe(root);
    await expect(lstat(local)).rejects.toThrow("ENOENT");
  });
});
