import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  directoryIdentityOf,
  isDirectoryIdentity,
  type DirectoryIdentity,
} from "../src/directory-identity";
import {
  SqliteBrowserWorkingRuntimeJournal,
  assertDirectory,
  sameRecordedProfile,
} from "../src/working-runtime-journal";

const created: string[] = [];

afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "browserd-identity-"));
  created.push(directory);
  return directory;
}

/** Records a launch on `profile` and reads its receipt back. */
async function recordLaunch(sessionDirectory: string, profile: DirectoryIdentity) {
  const options = {
    sessionDirectory,
    browserSessionId: randomUUID(),
    controllerGeneration: "synthetic-controller",
  };
  const journal = await SqliteBrowserWorkingRuntimeJournal.open(options);
  try {
    const launch = journal.begin({
      browserSessionId: options.browserSessionId,
      controllerGeneration: options.controllerGeneration,
      intent: "launch",
      authority: {
        tokenGeneration: 1,
        placementDigest: "a".repeat(64),
        controlDigest: "b".repeat(64),
        viewDigest: "c".repeat(64),
      },
      launchDigest: "d".repeat(64),
      restoreAuthorityDigest: null,
      profile,
      process: null,
      directoryLaunchAllowed: true,
    });
    journal.complete(launch, null);
  } finally {
    journal.close();
  }
  const reader = await SqliteBrowserWorkingRuntimeJournal.open(options, true);
  try {
    return reader.latest()!;
  } finally {
    reader.close();
  }
}

describe("directory identity", () => {
  test("a file system number JavaScript can't hold exactly keeps every digit", async () => {
    // An NTFS file id: record 154321, whose slot was reused 41 times.
    const profile = directoryIdentityOf({ dev: 2_882_400_001n, ino: (41n << 48n) + 154_321n });
    const neighbour = directoryIdentityOf({ dev: 2_882_400_001n, ino: (41n << 48n) + 154_322n });
    expect(profile).toEqual({ device: 2_882_400_001, inode: "11540474045291217" });

    const receipt = await recordLaunch(await temporaryDirectory(), profile);
    expect(receipt).toMatchObject({ state: "completed", profile });
    expect(sameRecordedProfile(receipt, profile)).toBe(true);
    expect(sameRecordedProfile(receipt, neighbour)).toBe(false);
  });

  test("a launch on any real directory is recorded and recognized", async () => {
    // On an ordinary Windows disk most of these have a number above 2^53.
    for (let index = 0; index < 5; index++) {
      const session = await temporaryDirectory();
      const path = join(session, "profile");
      await mkdir(path);
      const receipt = await recordLaunch(session, await assertDirectory(path));
      expect(sameRecordedProfile(receipt, await assertDirectory(path))).toBe(true);
      expect(sameRecordedProfile(receipt, await assertDirectory(session))).toBe(false);
    }
  }, 60_000);

  test("only the exact form an identity is written in is read back", () => {
    for (const inode of [
      0,
      12,
      Number.MAX_SAFE_INTEGER,
      "9007199254740992",
      "18446744073709551615",
    ])
      expect(isDirectoryIdentity({ device: 1, inode })).toBe(true);
    for (const inode of [
      2 ** 53,
      1.5,
      "12",
      "9007199254740991",
      "011540474045291217",
      "1e20",
      null,
    ])
      expect(isDirectoryIdentity({ device: 1, inode })).toBe(false);
  });
});
