import { expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { decidableApprovals, projectPendingApprovals } from "../src/approvals";

let sequence = 0;
const event = (type: string, payload: unknown, turnId: string | null = "turn-1") =>
  ({ id: String(++sequence), sequence, type, payload, turnId }) as unknown as SessionEvent;
const ask = (type: string, id: string) =>
  event(type, { approvals: [{ id, name: "gmail__send_message" }] });
const ids = (events: SessionEvent[], status: string, archived = false) =>
  decidableApprovals(projectPendingApprovals(events), { status, archived }).map(({ id }) => id);

test("an email that waits on its own outlives turns and other pauses, in an idle chat too", () => {
  const events = [
    ask("session.approval.waiting", "email"),
    ask("session.requiresAction", "other"),
    event("turn.completed", {}),
  ];
  expect(ids(events.slice(0, 2), "requires_action")).toEqual(["other", "email"]);
  expect(ids(events, "idle")).toEqual(["email"]);
  // An archived chat refuses the decision.
  expect(ids(events, "idle", true)).toEqual([]);
  const decided = event(
    "user.approvalDecision",
    { approvalId: "email", decision: "approve" },
    null,
  );
  expect(ids([...events, decided], "idle")).toEqual([]);
  const withdrawn = event("session.approval.withdrawn", { approvalId: "email" });
  expect(ids([...events, withdrawn], "idle")).toEqual([]);
});

test("a paused turn's approval is still only decidable while its turn lives", () => {
  expect(ids([ask("session.requiresAction", "other")], "idle")).toEqual([]);
});
