import { describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SqliteInteractionOperationJournal } from "../src/operation-journal";
import {
  SqliteBrowserWorkingRuntimeJournal,
  assertDirectory,
  assertWorkingRuntimeReceipt,
  isAbandonedLaunchReceipt,
  sameRecordedProfile,
  type BrowserWorkingRuntimeReceipt,
} from "../src/working-runtime-journal";

const browserSessionId = "11111111-1111-4111-8111-111111111111";
const controllerGeneration = "synthetic-controller";
const authority = {
  tokenGeneration: 1,
  placementDigest: "a".repeat(64),
  controlDigest: "b".repeat(64),
  viewDigest: "c".repeat(64),
};
const launchDigest = "d".repeat(64);

describe("existing controller journal read-only inspection", () => {
  test("missing/read-only/close never create, recover or checkpoint a journal", async () => {
    const directory = await mkdtemp("/tmp/ogb-journal-readonly-");
    try {
      const missing = join(directory, "absent", "journal.sqlite");
      await expect(
        SqliteInteractionOperationJournal.open(genericOptions(missing, true)),
      ).rejects.toThrow();
      expect(await readdir(directory)).toEqual([]);
      const path = join(directory, "journal.sqlite");
      const writer = await SqliteInteractionOperationJournal.open(genericOptions(path));
      const receipt = {
        operationId: randomUUID(),
        controllerGeneration,
        state: "prepared" as const,
      };
      writer.write({ operationId: receipt.operationId, commandDigest: launchDigest, receipt });
      const before = await databaseSnapshot(path);
      const reader = await SqliteInteractionOperationJournal.open(genericOptions(path, true));
      expect(reader.readLatest()?.receipt).toEqual(receipt);
      expect(() =>
        reader.write({ operationId: "invalid", commandDigest: "invalid", receipt }),
      ).toThrow("read-only");
      expect(() => reader.loadAndRecover()).toThrow("read-only");
      expect(() => reader.withRecoveredRecords(() => false)).toThrow("read-only");
      reader.close();
      expect(await databaseSnapshot(path)).toEqual(before);
      writer.close();
      await symlink(path, join(directory, "linked.sqlite"));
      await expect(
        SqliteInteractionOperationJournal.open(
          genericOptions(join(directory, "linked.sqlite"), true),
        ),
      ).rejects.toThrow("regular file");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each(["state", "bytes", "generation"])(
    "latest %s mismatch cannot expose an older completed receipt",
    async (field) => {
      const directory = await mkdtemp("/tmp/ogb-journal-shadow-");
      const path = join(directory, "journal.sqlite");
      try {
        const journal = await SqliteInteractionOperationJournal.open(genericOptions(path));
        const receipt = {
          operationId: randomUUID(),
          controllerGeneration,
          state: "prepared" as const,
        };
        journal.write({ operationId: receipt.operationId, commandDigest: launchDigest, receipt });
        const newer = { ...receipt, operationId: randomUUID() };
        journal.write({
          operationId: newer.operationId,
          commandDigest: launchDigest,
          receipt: newer,
        });
        journal.close();
        const db = new Database(path);
        if (field === "state")
          db.query(
            "UPDATE interaction_operation_journal SET state='completed' WHERE operation_id=?",
          ).run(newer.operationId);
        if (field === "bytes")
          db.query(
            "UPDATE interaction_operation_journal SET receipt_bytes=100000 WHERE operation_id=?",
          ).run(newer.operationId);
        if (field === "generation")
          db.query(
            "UPDATE interaction_operation_journal SET controller_generation='different' WHERE operation_id=?",
          ).run(newer.operationId);
        db.close();
        const reader = await SqliteInteractionOperationJournal.open(genericOptions(path, true));
        try {
          expect(() => reader.readLatest()).toThrow();
        } finally {
          reader.close();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("durable working-runtime launch receipts", () => {
  test("a launch settled failed records its bounded cause and is never adoptable", async () => {
    const directory = await mkdtemp("/tmp/ogb-working-journal-failed-");
    const profile = join(directory, "profile");
    await mkdir(profile);
    const journal = await SqliteBrowserWorkingRuntimeJournal.open({
      sessionDirectory: directory,
      browserSessionId,
      controllerGeneration,
    });
    try {
      const launch = journal.begin({
        browserSessionId,
        controllerGeneration,
        intent: "launch",
        authority,
        launchDigest,
        restoreAuthorityDigest: "e".repeat(64),
        profile: await assertDirectory(profile),
        process: null,
        directoryLaunchAllowed: true,
      });
      const dispatched = journal.latest()!;
      expect(dispatched.state).toBe("dispatched");
      // A dispatched restore launch is abandoned only once its profile is gone.
      expect(await isAbandonedLaunchReceipt(dispatched, profile)).toBe(false);
      expect(
        await isAbandonedLaunchReceipt({ ...dispatched, restoreAuthorityDigest: null }, profile),
      ).toBe(false);
      const failed = journal.fail(launch, "Bad Code With Secrets?");
      expect(failed).toMatchObject({
        state: "failed",
        process: null,
        directoryLaunchAllowed: false,
        failureCode: "internal",
      });
      expect(journal.latest()).toEqual(failed);
      expect(await isAbandonedLaunchReceipt(failed, profile)).toBe(true);
      expect(() =>
        assertWorkingRuntimeReceipt(failed, authority, launchDigest, launch.profile),
      ).toThrow("preserved");
      // A failed launch is terminal and cannot be completed afterwards.
      expect(() => journal.complete(launch, null)).toThrow("invalid browser operation transition");
      // The next launch never inherits a previous failure cause.
      const next = journal.begin({ ...failed, intent: "launch", process: null });
      expect(next.failureCode).toBeUndefined();
      expect(journal.fail(next, "driver_failed").failureCode).toBe("driver_failed");
      await rm(profile, { recursive: true });
      expect(await isAbandonedLaunchReceipt(dispatched, profile)).toBe(true);
      expect(await isAbandonedLaunchReceipt({ ...dispatched, intent: "suspend" }, profile)).toBe(
        false,
      );
    } finally {
      journal.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("only completed suspension with exact launch authority permits recovery", async () => {
    await withJournal(async ({ journal, receipt }) => {
      const suspended = journal.suspend(receipt);
      expect(suspended.process).toEqual(receipt.process);
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).toThrow("preserved");
      const completed = journal.complete(suspended, suspended.process);
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).not.toThrow();
      for (const changed of [
        { ...completed, state: "prepared" as const },
        { ...completed, state: "outcome_unknown" as const },
        { ...completed, directoryLaunchAllowed: false },
        { ...completed, process: null },
        { ...completed, authority: { ...authority, tokenGeneration: 2 } },
        { ...completed, launchDigest: "e".repeat(64) },
        { ...completed, profile: { ...receipt.profile, inode: Number(receipt.profile.inode) + 1 } },
      ])
        expect(() =>
          assertWorkingRuntimeReceipt(changed, authority, launchDigest, receipt.profile),
        ).toThrow("preserved");
      for (const changed of [
        { ...receipt, state: "dispatched" as const },
        { ...receipt, directoryLaunchAllowed: false },
        { ...receipt, process: null },
        completed,
      ])
        expect(() => journal.suspend(changed)).toThrow("preserved");
      const retired = journal.retire(completed);
      journal.complete(retired, null);
      expect(() => journal.suspend(journal.latest()!)).toThrow("preserved");
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).toThrow("preserved");
    });
  });

  test.each(["prepared", "dispatched", "outcome_unknown"] as const)(
    "newer %s launch shadows completed authority and is never replayed",
    async (state) => {
      await withJournal(async ({ journal, receipt, profile }) => {
        const newer = journal.begin({
          ...receipt,
          authority: { ...authority, tokenGeneration: 2 },
          process: null,
        });
        if (state !== "dispatched") {
          const db = new Database(journalPath(profile));
          const row = db
            .query<{ receipt_json: string }, [string]>(
              "SELECT receipt_json FROM interaction_operation_journal WHERE operation_id=?",
            )
            .get(newer.operationId)!;
          const value = { ...JSON.parse(row.receipt_json), state };
          db.query(
            "UPDATE interaction_operation_journal SET state=?,receipt_json=?,receipt_bytes=? WHERE operation_id=?",
          ).run(
            state,
            JSON.stringify(value),
            Buffer.byteLength(JSON.stringify(value)),
            newer.operationId,
          );
          db.close();
        }
        expect(journal.latest()?.state).toBe(state);
        expect(() =>
          assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
        ).toThrow("preserved");
        expect(journal.latest()?.operationId).toBe(newer.operationId);
      });
    },
  );

  test("exact directory/token/placement/launch evidence is required; retirement closes recovery", async () => {
    await withJournal(async ({ journal, receipt, profile }) => {
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).not.toThrow();
      for (const changed of [
        { ...authority, tokenGeneration: 2 },
        { ...authority, placementDigest: "e".repeat(64) },
        { ...authority, controlDigest: "e".repeat(64) },
        { ...authority, viewDigest: "e".repeat(64) },
      ])
        expect(() =>
          assertWorkingRuntimeReceipt(journal.latest(), changed, launchDigest, receipt.profile),
        ).toThrow();
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, "e".repeat(64), receipt.profile),
      ).toThrow();
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, {
          ...receipt.profile,
          inode: Number(receipt.profile.inode) + 1,
        }),
      ).toThrow();
      expect(journal.latest()?.process?.profileDirectory === profile).toBe(true);
      journal.retire(receipt);
      expect(journal.latest()?.intent).toBe("retire");
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).toThrow();
    });
  });

  test("an interrupted recovery reinstates the exact receipt it started from, finishing a reinstatement a crash cut short", async () => {
    await withJournal(async ({ journal, receipt }) => {
      // Only an unsettled recovery of an exact recorded receipt is resumable.
      expect(journal.interruptedRecovery(receipt)).toBeNull();
      journal.begin({ ...receipt, process: null }, receipt.operationId);
      const claim = journal.latest()!;
      const recovery = journal.interruptedRecovery(claim);
      expect(recovery as unknown).toEqual({
        kind: "interrupted",
        base: receipt,
        interrupted: claim,
      });
      // A crash after the reinstatement's first write is finished next time.
      const writes = spyOn(
        SqliteBrowserWorkingRuntimeJournal.prototype as unknown as { write(r: unknown): void },
        "write",
      );
      const original = writes.getMockImplementation();
      let count = 0;
      writes.mockImplementation(function (this: unknown, value: unknown) {
        if (++count === 2) throw new Error("synthetic crash");
        return (original ?? (() => {})).call(this, value);
      });
      expect(() => journal.reinstate(recovery!)).toThrow("synthetic crash");
      writes.mockRestore();
      const partial = journal.latest()!;
      expect(partial.state).toBe("prepared");
      const reinstating = journal.interruptedRecovery(partial);
      expect(reinstating).toEqual({ kind: "reinstating", receipt: partial });
      const reinstated = journal.reinstate(reinstating!);
      expect(journal.latest()).toEqual(reinstated);
      expect(reinstated).toMatchObject({
        intent: "launch",
        state: "completed",
        process: receipt.process,
        directoryLaunchAllowed: receipt.directoryLaunchAllowed,
      });
      expect(journal.interruptedRecovery(reinstated)).toBeNull();
      // The reinstated receipt starts the next recovery under a fresh id.
      journal.begin({ ...reinstated, process: null }, reinstated.operationId);
      const next = journal.latest()!;
      expect(journal.interruptedRecovery(next) as unknown).toEqual({
        kind: "interrupted",
        base: reinstated,
        interrupted: next,
      });
    });
  });

  test("an interrupted first launch has no receipt to reinstate", async () => {
    await withJournal(async ({ journal, receipt }) => {
      journal.begin({ ...receipt, process: null });
      expect(journal.interruptedRecovery(journal.latest())).toBeNull();
    });
  });

  test("a shutdown suspension cut short is completed only for the browser its launch recorded", async () => {
    await withJournal(async ({ journal, receipt }) => {
      const suspending = journal.suspend(receipt);
      expect(journal.latest()?.state).toBe("dispatched");
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).toThrow("preserved");
      const recovery = journal.interruptedRecovery(journal.latest());
      expect(recovery).toEqual({ kind: "suspending", receipt: journal.latest()! });
      const suspended = journal.reinstate(recovery!);
      expect(suspended).toMatchObject({
        operationId: suspending.operationId,
        intent: "suspend",
        state: "completed",
        process: receipt.process,
        directoryLaunchAllowed: true,
      });
      expect(journal.latest()).toEqual(suspended);
      expect(() =>
        assertWorkingRuntimeReceipt(journal.latest(), authority, launchDigest, receipt.profile),
      ).not.toThrow();
      expect(journal.interruptedRecovery(suspended)).toBeNull();
    });
  });

  test("an unsettled suspension that does not match its launch is not recovered", async () => {
    await withJournal(async ({ journal, receipt }) => {
      journal.begin({
        ...receipt,
        intent: "suspend",
        process: { ...receipt.process!, pid: receipt.process!.pid + 1 },
      });
      expect(journal.interruptedRecovery(journal.latest())).toBeNull();
    });
  });

  test("one recovery of a completed receipt can claim dispatch; a competing or unknown claim cannot launch again", async () => {
    await withJournal(async ({ journal, receipt }) => {
      const claim = journal.begin({ ...receipt, process: null }, receipt.operationId);
      expect(claim.operationId === receipt.operationId).toBe(false);
      expect(journal.latest()?.state).toBe("dispatched");
      expect(() => journal.begin({ ...receipt, process: null }, receipt.operationId)).toThrow(
        "browser operation id is already bound to another command digest",
      );
      journal.complete(claim, receipt.process);
      expect(() => journal.begin({ ...receipt, process: null }, receipt.operationId)).toThrow(
        "browser operation id is already bound to another command digest",
      );
    });
  });

  test("an independent prepared claimant excludes a rival and unknown replay from dispatch", async () => {
    await withJournal(async ({ journal, receipt, profile }) => {
      const directory = join(profile, "..");
      const childPath = join(directory, "synthetic-claimant.ts");
      const preparedPath = join(directory, "prepared.json");
      const preparedTemporaryPath = `${preparedPath}.tmp`;
      const releasePath = join(directory, "release");
      const script = `import { existsSync, renameSync, writeFileSync } from "node:fs";
        import { SqliteInteractionOperationJournal } from ${JSON.stringify(new URL("../src/operation-journal.ts", import.meta.url).href)};
        import { SqliteBrowserWorkingRuntimeJournal } from ${JSON.stringify(new URL("../src/working-runtime-journal.ts", import.meta.url).href)};
        const writer = await SqliteBrowserWorkingRuntimeJournal.open(${JSON.stringify({
          sessionDirectory: directory,
          browserSessionId,
          controllerGeneration,
        })});
        const write = SqliteInteractionOperationJournal.prototype.write;
        SqliteInteractionOperationJournal.prototype.write = function(record) {
          write.call(this, record);
          if (record.receipt.state === "prepared") {
            writeFileSync(${JSON.stringify(preparedTemporaryPath)}, JSON.stringify(record.receipt), { mode: 0o600 });
            renameSync(${JSON.stringify(preparedTemporaryPath)}, ${JSON.stringify(preparedPath)});
            const gate = new Int32Array(new SharedArrayBuffer(4));
            const deadline = performance.now() + 10000;
            while (!existsSync(${JSON.stringify(releasePath)})) {
              if (performance.now() > deadline) throw new Error("synthetic claimant release timed out");
              Atomics.wait(gate, 0, 0, 5);
            }
          }
        };
        const claim = writer.begin({ ...${JSON.stringify(receipt)}, process: null }, ${JSON.stringify(receipt.operationId)});
        writer.close();
        console.log(JSON.stringify({ operationId: claim.operationId }));`;
      await writeFile(childPath, script, { mode: 0o600 });
      const child = Bun.spawn([process.execPath, "--no-env-file", childPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new Response(child.stdout).text();
      const stderr = new Response(child.stderr).text();
      const refuseClaim = () => {
        let rejected: unknown;
        try {
          journal.begin({ ...receipt, process: null }, receipt.operationId);
        } catch (error) {
          rejected = error;
        }
        expect(rejected).toBeInstanceOf(Error);
        expect((rejected as Error).message).toBe(
          "browser operation id is already bound to another command digest",
        );
      };
      try {
        const deadline = performance.now() + 5000;
        while (!(await Bun.file(preparedPath).exists())) {
          if (performance.now() > deadline) throw new Error("synthetic prepared commit timed out");
          await Bun.sleep(5);
        }
        const prepared = JSON.parse(
          await readFile(preparedPath, "utf8"),
        ) as BrowserWorkingRuntimeReceipt;
        expect(journal.latest()).toEqual(prepared);
        expect(prepared.state).toBe("prepared");
        expect(prepared.launchAttemptId === receipt.launchAttemptId).toBe(false);
        refuseClaim();
        expect(journal.latest()).toEqual(prepared);
        await writeFile(releasePath, "release", { mode: 0o600 });
        expect(await child.exited).toBe(0);
        expect(await stderr).toBe("");
        expect(JSON.parse(await stdout).operationId).toBe(prepared.operationId);
        const dispatched = journal.latest()!;
        expect(dispatched.state).toBe("dispatched");
        const unknown = { ...dispatched, state: "outcome_unknown" as const };
        const database = new Database(journalPath(profile));
        try {
          database
            .query(
              "UPDATE interaction_operation_journal SET state=?,receipt_json=?,receipt_bytes=? WHERE operation_id=?",
            )
            .run(
              unknown.state,
              JSON.stringify(unknown),
              Buffer.byteLength(JSON.stringify(unknown)),
              unknown.operationId,
            );
        } finally {
          database.close();
        }
        refuseClaim();
        expect(journal.latest()).toEqual(unknown);
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    });
  }, 20_000);
});

function genericOptions(path: string, readOnly = false) {
  return {
    path,
    resourceKind: "browser_session" as const,
    resourceId: browserSessionId,
    controllerGeneration,
    resourceLabel: "browser" as const,
    readOnly,
    maxRecordBytes: 1024,
    parseReceipt(value: unknown) {
      return value as { operationId: string; controllerGeneration: string; state: "prepared" };
    },
    assertReceiptAuthority(receipt: { controllerGeneration: string }) {
      if (receipt.controllerGeneration !== controllerGeneration)
        throw new Error("wrong generation");
    },
    recoverRecord: <T>(record: T) => record,
  };
}
async function databaseSnapshot(path: string) {
  const snapshot = [];
  for (const file of [path, `${path}-wal`]) {
    const value = await readFile(file),
      metadata = await stat(file);
    snapshot.push({
      digest: createHash("sha256").update(value).digest("hex"),
      mtime: metadata.mtimeMs,
    });
  }
  return snapshot;
}
function journalPath(profile: string) {
  return join(profile, "..", "working-runtime.sqlite");
}

describe("profile identity across a reboot", () => {
  const recordedBoot = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const laterBoot = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  test("a reboot that renumbers the device keeps the same directory recoverable", async () => {
    await withJournal(async ({ receipt, profile }) => {
      const recorded = {
        ...receipt,
        process: { ...receipt.process!, birth: `${recordedBoot}:123456` },
      };
      const renumbered = { ...recorded.profile, device: Number(recorded.profile.device) + 2 };
      const afterReboot = { profileDirectory: profile, bootId: laterBoot };

      expect(sameRecordedProfile(recorded, renumbered, afterReboot)).toBe(true);
      expect(() =>
        assertWorkingRuntimeReceipt(recorded, authority, launchDigest, renumbered, afterReboot),
      ).not.toThrow();

      // Still refused: the same boot, an unknown boot, a birth with no boot,
      // another inode (a copy) or another path (a move).
      for (const [candidate, identity, restart] of [
        [recorded, renumbered, { profileDirectory: profile, bootId: recordedBoot }],
        [recorded, renumbered, { profileDirectory: profile, bootId: null }],
        [recorded, renumbered, undefined],
        [receipt, renumbered, afterReboot],
        [recorded, { ...renumbered, inode: Number(renumbered.inode) + 1 }, afterReboot],
        [recorded, renumbered, { profileDirectory: `${profile}-moved`, bootId: laterBoot }],
        [{ ...recorded, process: null }, renumbered, afterReboot],
      ] as const) {
        expect(sameRecordedProfile(candidate, identity, restart)).toBe(false);
        expect(() =>
          assertWorkingRuntimeReceipt(
            candidate as BrowserWorkingRuntimeReceipt,
            authority,
            launchDigest,
            identity,
            restart,
          ),
        ).toThrow(candidate.process ? "moved, copied or restored" : "preserved");
      }
    });
  });
});

async function withJournal(
  fn: (fixture: {
    journal: SqliteBrowserWorkingRuntimeJournal;
    receipt: BrowserWorkingRuntimeReceipt;
    profile: string;
  }) => Promise<void>,
) {
  const directory = await mkdtemp("/tmp/ogb-working-journal-");
  const profile = join(directory, "profile");
  await mkdir(profile);
  const journal = await SqliteBrowserWorkingRuntimeJournal.open({
    sessionDirectory: directory,
    browserSessionId,
    controllerGeneration,
  });
  try {
    const input = journal.begin({
      browserSessionId,
      controllerGeneration,
      intent: "launch",
      authority,
      launchDigest,
      restoreAuthorityDigest: null,
      profile: await assertDirectory(profile),
      process: null,
      directoryLaunchAllowed: true,
    });
    const receipt = journal.complete(input, {
      pid: 2001,
      birth: "synthetic-birth",
      executablePath: "/synthetic/chrome",
      profileDirectory: profile,
      cdpEndpoint: "ws://127.0.0.1:12345/devtools/browser/11111111-1111-4111-8111-111111111111",
    });
    await fn({ journal, receipt, profile });
  } finally {
    journal.close();
    await rm(directory, { recursive: true, force: true });
  }
}
