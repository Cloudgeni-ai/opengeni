import { afterEach, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { linkIdenticalFiles } from "./link-identical-files";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("identical files share storage and every path keeps its content", async () => {
  const root = await mkdtemp(join(tmpdir(), "opengeni-link-identical-"));
  roots.push(root);
  await Bun.write(join(root, "assets/font.woff2"), "same bytes");
  await Bun.write(join(root, "office/assets/font.woff2"), "same bytes");
  await Bun.write(join(root, "office/assets/other.js"), "other bytes");
  await Bun.write(join(root, "office/assets/private.js"), "same bytes");
  await chmod(join(root, "office/assets/private.js"), 0o600);
  await Bun.write(join(root, "empty-a"), "");
  await Bun.write(join(root, "empty-b"), "");

  expect(await linkIdenticalFiles(root)).toEqual({ files: 1, bytes: 10 });

  const inode = async (path: string) => (await lstat(join(root, path))).ino;
  expect(await inode("office/assets/font.woff2")).toBe(await inode("assets/font.woff2"));
  expect(await inode("office/assets/private.js")).not.toBe(await inode("assets/font.woff2"));
  expect(await inode("empty-a")).not.toBe(await inode("empty-b"));
  expect(await Bun.file(join(root, "office/assets/font.woff2")).text()).toBe("same bytes");
  expect(await Bun.file(join(root, "office/assets/other.js")).text()).toBe("other bytes");
  expect((await readdir(join(root, "office/assets"))).sort()).toEqual([
    "font.woff2",
    "other.js",
    "private.js",
  ]);

  expect(await linkIdenticalFiles(root)).toEqual({ files: 0, bytes: 0 });
});
