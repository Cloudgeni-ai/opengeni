import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

/** The statement a `const name = () =>` lock helper builds reads this table. */
function helperTable(helper: string, name: string): string | undefined {
  const start = helper.indexOf(`const ${name} = () =>`);
  if (start < 0) return undefined;
  return /\.from\(schema\.(\w+)\)/.exec(helper.slice(start))?.[1];
}

/** Positions of each call in the `Promise.all([...])` batch at or after `from`.
 * The batch is sent on the transaction-pinned connection in array order, and
 * PostgreSQL runs pipelined statements in send order, so array order is lock
 * order. */
function batchOrder(helper: string, from: number, calls: string[]): number[] {
  const start = helper.indexOf("await Promise.all([", from);
  const batch = helper.slice(start, helper.indexOf("]);", start));
  return calls.map((call) => batch.indexOf(`${call}()`));
}

describe("session event cursor foundation", () => {
  test("places the narrow cursor in the canonical writer lock prefix", async () => {
    const source = await readFile(join(repo, "packages/db/src/session-control.ts"), "utf8");
    const helper = source.slice(
      source.indexOf("export async function lockSessionEventWriteRows"),
      source.indexOf("export async function registerSessionTurnAttemptClaim"),
    );
    const sessionLock = helper.indexOf(".from(schema.sessions)");
    expect(sessionLock).toBeGreaterThanOrEqual(0);
    expect(helperTable(helper, "lockCursors")).toBe("sessionEventCursors");
    expect(helperTable(helper, "rereadSessions")).toBe("sessions");
    expect(helperTable(helper, "lockTurns")).toBe("sessionTurns");
    expect(helperTable(helper, "lockAttempts")).toBe("sessionTurnAttempts");

    // The event writer sends its cursor lock after the session lock, then the
    // session re-read, then the turn and attempt locks.
    const cursorBatchFrom = helper.indexOf("const lockCursors = () =>");
    expect(cursorBatchFrom).toBeGreaterThan(sessionLock);
    // The open-interruption probe must follow the attempt lock: Steer and Pause
    // insert their interruption while holding the turn and attempt locks, so
    // only a probe sent after the attempt lock sees one that just committed.
    expect(helperTable(helper, "readPendingInterruption")).toBe("sessionAttemptInterruptions");
    const [cursors, reread, turns, attempts, probe] = batchOrder(helper, cursorBatchFrom, [
      "lockCursors",
      "rereadSessions",
      "lockTurns",
      "lockAttempts",
      "readPendingInterruption",
    ]);
    expect(cursors).toBeGreaterThanOrEqual(0);
    expect(reread).toBeGreaterThan(cursors!);
    expect(turns).toBeGreaterThan(reread!);
    expect(attempts).toBeGreaterThan(turns!);
    expect(probe).toBeGreaterThan(attempts!);
    // The cursor is the only sequence authority: the locked session rows carry
    // its sequence and never compare it with the retired session projection.
    expect(helper).toContain("lastSequence: cursor.lastSequence");
    expect(helper).not.toContain("session.lastSequence");

    // The read-only admission fence returns before the cursor: it locks the
    // session, then the turn, then the attempt, and never the cursor.
    const admissionStart = helper.indexOf('if (sessionLock === "share")');
    expect(admissionStart).toBeGreaterThan(sessionLock);
    expect(admissionStart).toBeLessThan(cursorBatchFrom);
    const admission = helper.slice(admissionStart, cursorBatchFrom);
    expect(admission).not.toContain("sessionEventCursors");
    expect(admission).not.toContain("lockCursors");
    const [admissionTurns, admissionAttempts, admissionProbe] = batchOrder(helper, admissionStart, [
      "lockTurns",
      "lockAttempts",
      "readPendingInterruption",
    ]);
    expect(admissionTurns).toBeGreaterThanOrEqual(0);
    expect(admissionAttempts).toBeGreaterThan(admissionTurns!);
    expect(admissionProbe).toBeGreaterThan(admissionAttempts!);
    expect(admission).toContain("cursors: []");
  });
});
