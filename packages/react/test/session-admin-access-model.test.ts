import { describe, expect, test } from "bun:test";
import {
  ADMIN_ACCESS_DURATIONS,
  adminAccessDurationHours,
  accessEndedEffect,
  accessEndedText,
  activeSessionAccess,
  adminAccessGrantedByText,
  endsText,
  sessionAccessConcerns,
  workspaceAccessApproval,
} from "../src/session-admin-access-model";

describe("session full access model", () => {
  test("offers the web's time limits and sends hours or no limit", () => {
    expect(ADMIN_ACCESS_DURATIONS.map((each) => each.label)).toEqual([
      "1 hour",
      "8 hours",
      "1 day",
      "No limit",
    ]);
    expect(ADMIN_ACCESS_DURATIONS.map((each) => adminAccessDurationHours(each.value))).toEqual([
      1,
      8,
      24,
      null,
    ]);
  });

  test("says when it ends", () => {
    const now = new Date(2026, 9, 25, 10, 0);
    expect(endsText(null, now)).toBe("No time limit");
    expect(endsText("not a date", now)).toBe("No time limit");
    // 24-hour in every browser and phone language.
    expect(endsText(new Date(2026, 9, 25, 13, 24).toISOString(), now)).toBe("Ends at 13:24");
    expect(endsText(new Date(2026, 9, 26, 0, 5).toISOString(), now)).toBe("Ends tomorrow at 00:05");
    expect(endsText(new Date(2026, 9, 30, 9, 0).toISOString(), now)).not.toContain("tomorrow");
  });

  test("names who the agent acts as", () => {
    const base = { active: true, expiresAt: null, canGrant: true, canRevoke: true };
    expect(adminAccessGrantedByText({ ...base, grantedBy: { name: "Ada" } } as never)).toContain(
      "what Ada can",
    );
    expect(adminAccessGrantedByText({ ...base, grantedBy: null } as never)).toContain(
      "the person who gave it access",
    );
  });

  const off = { active: false, grantedBy: null, grantedAt: null, expiresAt: null };
  const state = (values: object = {}) =>
    ({
      ...off,
      allowed: true,
      canGrant: true,
      canRevoke: false,
      workspaceAccess: off,
      ended: null,
      ...values,
    }) as never;
  const here = {
    workspaceAccess: { ...off, active: true, grantedBy: { subjectId: "u", name: "Ada" } },
  };

  test("access in the workspace never reads as access everywhere", () => {
    expect(activeSessionAccess(state())).toBeNull();
    expect(activeSessionAccess(state(here))).toMatchObject({ reach: "workspace" });
    expect(activeSessionAccess(state({ ...here, active: true }))).toMatchObject({
      reach: "everywhere",
    });
    const text = adminAccessGrantedByText(state(here));
    expect(text).toContain("in this workspace without asking, as Ada");
    expect(text).toContain("still asks before it gives anyone more access, handles a secret");
  });

  test("says when it ended, and what happens now", () => {
    const now = new Date(2026, 9, 25, 10, 0);
    const ended = (reach: string, ...at: [number, number, number, number, number]) =>
      ({ reach, endedAt: new Date(...at).toISOString() }) as never;
    expect(accessEndedText(ended("everywhere", 2026, 9, 25, 9, 39), now)).toBe(
      "Full access ended at 09:39.",
    );
    expect(accessEndedText(ended("workspace", 2026, 9, 24, 21, 39), now)).toBe(
      "Full access in this workspace ended yesterday at 21:39.",
    );
    expect(accessEndedEffect(state())).toContain("now asks you before each change");
    expect(accessEndedEffect(state(here))).toContain("still has full access in this workspace");
    // Someone who can't give it still sees that theirs ended.
    const seen = { canGrant: false, ended: ended("everywhere", 2026, 9, 25, 9, 39) };
    expect(sessionAccessConcerns(state(seen))).toBe(true);
    expect(sessionAccessConcerns(state({ canGrant: false }))).toBe(false);
  });

  test("the card's second yes: only where it covers the change and the person may give it", async () => {
    const approved: string[] = [];
    const offer = (value: never) =>
      workspaceAccessApproval(value, async ({ id }) => void approved.push(id), "the menu");
    const able = (over: object = {}) =>
      state({ workspaceAccess: { active: false, expiresAt: null, withApproval: true, ...over } });
    const covered = { id: "1", name: "x", raw: { coveredByWorkspaceAccess: true } } as never;
    const standing = offer(able())!;
    expect(standing.label).toBe("Allow, and don't ask again in this chat");
    expect(standing.offered(covered)).toBe(true);
    expect(standing.offered({ id: "2", name: "x", raw: {} } as never)).toBe(false);
    expect(standing.offered({ id: "2", name: "x" } as never)).toBe(false);
    await standing.onApprove(covered);
    expect(approved).toEqual(["1"]);
    // A server that can give the access, but not in one request with the approval.
    expect(offer(able({ withApproval: undefined }))).toBeUndefined();
    // Already on, not theirs to give, or a server without it.
    expect(offer(able({ active: true }))).toBeUndefined();
    const { workspaceAccess } = able() as { workspaceAccess: object };
    expect(offer(state({ workspaceAccess, active: true }))).toBeUndefined();
    expect(offer(state({ workspaceAccess, canGrant: false }))).toBeUndefined();
    expect(offer(state({ workspaceAccess: undefined }))).toBeUndefined();
    expect(offer(null as never)).toBeUndefined();
  });
});
