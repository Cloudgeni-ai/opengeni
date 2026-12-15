import { describe, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESTORE_SCRIPT_FAILURE_MESSAGES } from "../src/sandbox/workspace-archive";
import { archiveRestoreScript } from "../src/sandbox/workspace-restore-script";

// The in-box restore program compute sandboxes run to replace /workspace with a
// verified portable tar.
describe("archive restore", () => {
  test("archive restore replaces a non-root workspace without writing its parent", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "opengeni-restore-"));
    const readonlyParent = join(temporary, "readonly-parent");
    const workspace = join(readonlyParent, "workspace");
    const source = join(temporary, "source");
    const archive = join(temporary, "workspace.tar");
    const staging = join(workspace, ".opengeni-restore-test");
    const backup = join(workspace, ".opengeni-old-test");
    const runningAsRoot = process.getuid?.() === 0;
    const targetUid = runningAsRoot ? 65_534 : process.getuid?.();
    const targetGid = runningAsRoot ? 65_534 : process.getgid?.();

    try {
      await mkdir(workspace, { recursive: true });
      await mkdir(source, { recursive: true });
      await writeFile(join(workspace, "old.txt"), "old");
      await writeFile(join(source, "new.txt"), "new");
      const packed = spawnSync("tar", ["-cf", archive, "-C", source, "."], {
        encoding: "utf8",
      });
      expect(packed.status).toBe(0);

      if (runningAsRoot) {
        await chown(workspace, targetUid!, targetGid!);
      }
      await chmod(temporary, 0o555);
      await chmod(readonlyParent, 0o555);
      await chmod(workspace, 0o755);
      await chmod(archive, 0o444);

      const options: SpawnSyncOptions = { encoding: "utf8" };
      if (runningAsRoot) {
        options.uid = targetUid;
        options.gid = targetGid;
      }
      const restored = spawnSync(
        "python3",
        ["-c", archiveRestoreScript(), archive, workspace, staging, backup, "-1", "-1", ""],
        options,
      );

      expect(restored.status, restored.stderr?.toString()).toBe(0);
      expect(await readFile(join(workspace, "new.txt"), "utf8")).toBe("new");
      await expect(readFile(join(workspace, "old.txt"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(staging, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(backup, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await chmod(temporary, 0o755).catch(() => undefined);
      await chmod(readonlyParent, 0o755).catch(() => undefined);
      await chmod(workspace, 0o755).catch(() => undefined);
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

// Overlayfs (a container root filesystem, such as an image-baked /workspace)
// returns EXDEV when renaming a directory from a lower image layer (#8548).
// The harness makes os.replace behave that way for chosen entry names.
const OVERLAY_RESTORE_HARNESS = String.raw`
import errno, os, shutil
lower = set(filter(None, os.environ.get("LOWER_LAYER", "").split(",")))
failing = set(filter(None, os.environ.get("FAIL_RENAME", "").split(",")))
stuck = os.environ.get("FAIL_REMOVE_ONCE", "")
real_replace = os.replace
real_rmtree = shutil.rmtree
def replace(src, dst):
    name = os.path.basename(src)
    if name in lower and os.path.isdir(src):
        raise OSError(errno.EXDEV, os.strerror(errno.EXDEV), src, dst)
    if name in failing:
        raise OSError(errno.EIO, os.strerror(errno.EIO), src, dst)
    return real_replace(src, dst)
def rmtree(path, *args, **kwargs):
    global stuck
    if stuck and os.path.basename(path) == stuck:
        stuck = ""
        for entry in sorted(os.listdir(path)):
            target = os.path.join(path, entry)
            if os.path.isfile(target) and not os.path.islink(target):
                os.unlink(target)
                break
        raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), path)
    return real_rmtree(path, *args, **kwargs)
os.replace = replace
shutil.rmtree = rmtree
exec(compile(os.environ["RESTORE_SCRIPT"], "<string>", "exec"))
`;

describe("archive restore over overlayfs image layers", () => {
  test("every message the script raises is one the failure log may show", () => {
    const raised = [
      ...archiveRestoreScript().matchAll(/raise \w+\((?:errno\.\w+, )?"([^"]*)"/gu),
    ].map((match) => match[1]!.replace(/: $/u, ""));
    expect(raised.length).toBeGreaterThan(10);
    for (const message of raised) expect(RESTORE_SCRIPT_FAILURE_MESSAGES).toContain(message);
  });

  async function restoreWith(env: Record<string, string>) {
    const temporary = await mkdtemp(join(tmpdir(), "opengeni-restore-exdev-"));
    const workspace = join(temporary, "workspace");
    const source = join(temporary, "source");
    const archive = join(temporary, "workspace.tar");
    await mkdir(join(workspace, ".config", "xfce4"), { recursive: true });
    await writeFile(join(workspace, ".config", "xfce4", "helpers.rc"), "baked");
    await writeFile(join(workspace, ".config", "a.txt"), "a");
    await symlink("xfce4/helpers.rc", join(workspace, ".config", "link"));
    await writeFile(join(workspace, "old.txt"), "old");
    await mkdir(join(source, "project"), { recursive: true });
    await writeFile(join(source, "project", "main.py"), "print('new')");
    await writeFile(join(source, "z.txt"), "z");
    const packed = spawnSync("tar", ["-cf", archive, "-C", source, "."], { encoding: "utf8" });
    expect(packed.status).toBe(0);
    const result = spawnSync(
      "python3",
      [
        "-c",
        OVERLAY_RESTORE_HARNESS,
        archive,
        workspace,
        join(workspace, ".opengeni-restore-test"),
        join(workspace, ".opengeni-old-test"),
        "-1",
        "-1",
        "",
      ],
      { encoding: "utf8", env: { ...process.env, RESTORE_SCRIPT: archiveRestoreScript(), ...env } },
    );
    return { temporary, workspace, status: result.status, stderr: result.stderr };
  }

  async function expectOriginalWorkspace(workspace: string) {
    expect((await readdir(workspace)).filter((name) => !name.startsWith(".opengeni-"))).toEqual(
      expect.arrayContaining([".config", "old.txt"]),
    );
    expect(await readFile(join(workspace, ".config", "xfce4", "helpers.rc"), "utf8")).toBe("baked");
    expect(await readFile(join(workspace, ".config", "a.txt"), "utf8")).toBe("a");
    expect(await readlink(join(workspace, ".config", "link"))).toBe("xfce4/helpers.rc");
    expect(await readFile(join(workspace, "old.txt"), "utf8")).toBe("old");
    await expect(readFile(join(workspace, "z.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  }

  test("a directory that cannot be renamed is copied and removed", async () => {
    const run = await restoreWith({ LOWER_LAYER: ".config" });
    try {
      expect(run.status, run.stderr).toBe(0);
      expect((await readdir(run.workspace)).sort()).toEqual(["project", "z.txt"]);
      expect(await readFile(join(run.workspace, "project", "main.py"), "utf8")).toBe(
        "print('new')",
      );
    } finally {
      await rm(run.temporary, { recursive: true, force: true });
    }
  });

  test("a failed swap puts a copied directory back", async () => {
    const run = await restoreWith({ LOWER_LAYER: ".config", FAIL_RENAME: "z.txt" });
    try {
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(`[Errno ${5}]`);
      await expectOriginalWorkspace(run.workspace);
      expect(await readdir(join(run.workspace, ".opengeni-old-test"))).toEqual([]);
    } finally {
      await rm(run.temporary, { recursive: true, force: true });
    }
  });

  test("a copy whose source cannot be fully removed is rolled back whole", async () => {
    const run = await restoreWith({ LOWER_LAYER: ".config", FAIL_REMOVE_ONCE: ".config" });
    try {
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("could not remove the source of a copied entry");
      await expectOriginalWorkspace(run.workspace);
    } finally {
      await rm(run.temporary, { recursive: true, force: true });
    }
  });
});
