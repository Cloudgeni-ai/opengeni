import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

describe("session event cursor foundation", () => {
  test("places the narrow cursor in the canonical writer lock prefix", async () => {
    const source = await readFile(join(repo, "packages/db/src/session-control.ts"), "utf8");
    const helper = source.slice(
      source.indexOf("export async function lockSessionEventWriteRows"),
      source.indexOf("export async function registerSessionTurnAttemptClaim"),
    );
    const sessionLock = helper.indexOf(".from(schema.sessions)");
    const cursorLock = helper.indexOf(".from(schema.sessionEventCursors)");
    // The event writer's turn and attempt locks follow its cursor lock.
    const turnLock = helper.indexOf(".from(schema.sessionTurns)", cursorLock);
    const attemptLock = helper.indexOf(".from(schema.sessionTurnAttempts)", turnLock);

    expect(sessionLock).toBeGreaterThanOrEqual(0);
    expect(cursorLock).toBeGreaterThan(sessionLock);
    expect(turnLock).toBeGreaterThan(cursorLock);
    expect(attemptLock).toBeGreaterThan(turnLock);
    expect(helper).toContain("cursor.lastSequence < session.lastSequence");
    expect(helper).toContain("lastSequence: cursor.lastSequence");
    expect(helper).toContain("Session event cursor is behind session projection");

    // The read-only admission fence returns before the cursor: it locks the
    // session, then the turn, then the attempt, and never the cursor.
    const admissionStart = helper.indexOf('if (sessionLock === "share")');
    expect(admissionStart).toBeGreaterThan(sessionLock);
    expect(admissionStart).toBeLessThan(cursorLock);
    const admission = helper.slice(admissionStart, cursorLock);
    expect(admission).not.toContain("sessionEventCursors");
    const admissionTurnLock = admission.indexOf(".from(schema.sessionTurns)");
    expect(admissionTurnLock).toBeGreaterThanOrEqual(0);
    expect(admission.indexOf(".from(schema.sessionTurnAttempts)")).toBeGreaterThan(
      admissionTurnLock,
    );
    expect(admission).toContain("cursors: []");
  });
});
