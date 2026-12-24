import { describe, expect, test } from "bun:test";
import {
  renderUserMessageContentForModel,
  sessionSystemUpdateBatchHistoryItem,
  type SessionGoalSnapshot,
} from "@opengeni/contracts";
import {
  COMPACT_USER_MESSAGE_MAX_TOKENS,
  TURN_OPERATIONAL_NOTICE_PREFIX,
} from "../src/compaction/constants";
import {
  buildCompactionReplacementHistory,
  type CompactionTurnContext,
} from "../src/compaction/replacement";
import { buildRemoteV2ReplacementHistory } from "../src/compaction/remote-v2";
import { buildSummaryItem } from "../src/compaction/summary";
import { type CompactionItem } from "../src/compaction/items";

const capturedAt = "2026-08-01T10:00:00.000Z";
const goalId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const updateId = "33333333-3333-4333-8333-333333333333";
const operationId = "44444444-4444-4444-8444-444444444444";

function goal(
  state: "active" | "paused" | "completed",
  objectiveRevision: number,
): SessionGoalSnapshot {
  return {
    state,
    goalId,
    objectiveRevision,
    text: "Inspect the revised synthetic task",
    successCriteria: "Return current evidence",
    rootConstraints: ["Do not mutate external state"],
    mutationPolicy: "review_changes",
    capturedAt,
  };
}

function acceptedBatch(snapshot?: SessionGoalSnapshot): CompactionItem {
  return sessionSystemUpdateBatchHistoryItem(
    [
      {
        id: updateId,
        kind: "agent_message",
        classification: "info",
        sourceId,
        summary: "Revised read-only task",
        payload: {
          type: "agent_message",
          text: "Inspect the new task; report the already completed observations accurately.",
          operationId,
        },
        lineage: {},
        createdAt: capturedAt,
      },
    ],
    snapshot,
    { deliveredAt: capturedAt },
  );
}

const checkpoint = { type: "compaction", encrypted_content: "synthetic-checkpoint" };

for (const mode of ["portable", "remote_v2"] as const) {
  const rebuild = (
    items: CompactionItem[],
    retainedItemTokens?: (item: CompactionItem) => number,
    turns?: CompactionTurnContext,
  ): CompactionItem[] =>
    mode === "portable"
      ? buildCompactionReplacementHistory(
          items,
          "Synthetic checkpoint",
          retainedItemTokens,
          undefined,
          undefined,
          turns,
        )
      : buildRemoteV2ReplacementHistory(items, checkpoint, retainedItemTokens, undefined, turns);

  describe(`${mode} system-input retention`, () => {
    test("retains machine input within the shared budget, newest first", () => {
      const updates = [1, 2, 3].map((index): CompactionItem => ({
        type: "message",
        role: "system",
        content: `Agent update ${index}`,
      }));
      // Each update is charged 9k, so only the newest two fit the shared 20k.
      const replacement = rebuild(updates, () => 9_000);
      expect(replacement.slice(0, -1)).toEqual(updates.slice(1));
    });

    test("goal continuations never crowd out the request a goal names", () => {
      // An unattended request's automatic goal names "this session's first
      // message" instead of copying it, so that message must survive
      // compaction however many continuations followed it.
      const request: CompactionItem = {
        type: "message",
        role: "user",
        content: "Fix the failing parser tests and commit.",
      };
      const continuation = (index: number): CompactionItem =>
        sessionSystemUpdateBatchHistoryItem(
          [
            {
              id: `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`,
              kind: "goal_continuation",
              classification: "info",
              sourceId,
              summary: `Continue the goal (${index})`,
              payload: { type: "goal_continuation" },
              lineage: {},
              createdAt: capturedAt,
            },
          ] as Parameters<typeof sessionSystemUpdateBatchHistoryItem>[0],
          goal("active", 1),
          { deliveredAt: capturedAt },
        );
      const continuations = Array.from({ length: 30 }, (_, index) => continuation(index + 1));
      // Each continuation is charged 9k: without the transient rule only the
      // newest two would fit the shared 20k and the request would be dropped.
      const replacement = rebuild([request, ...continuations], (item) =>
        item === request ? 50 : 9_000,
      );
      expect(replacement[0]).toEqual(request);
      expect(replacement.slice(0, -1)).toHaveLength(2);
    });

    test("keeps operational notices only for the turn running the compaction", () => {
      const notice = (text: string): CompactionItem => ({
        type: "message",
        role: "system",
        content: `${TURN_OPERATIONAL_NOTICE_PREFIX}This status applies to its own turn.\n\n${text}`,
      });
      const earlierNotice = notice("Connector A was unavailable.");
      const earlierRequest: CompactionItem = { type: "message", role: "user", content: "Task A" };
      const currentNotice = notice("Connector B is unavailable.");
      const currentRequest: CompactionItem = { type: "message", role: "user", content: "Task B" };
      const items = [earlierNotice, earlierRequest, currentNotice, currentRequest];
      const turnA = "00000000-0000-4000-8000-00000000000a";
      const turnB = "00000000-0000-4000-8000-00000000000b";
      const replacement = rebuild(items, undefined, {
        itemTurnIds: [turnA, turnA, turnB, turnB],
        activeTurnId: turnB,
      });
      expect(replacement.slice(0, -1)).toEqual([earlierRequest, currentNotice, currentRequest]);

      // Without turn ids only a notice that is the newest input stays verbatim.
      expect(rebuild(items).slice(0, -1)).toEqual([earlierRequest, currentRequest]);
      expect(rebuild([earlierRequest, earlierNotice]).slice(0, -1)).toEqual([
        earlierRequest,
        earlierNotice,
      ]);
    });

    test("one retained copy of an unchanged operational notice leaves room for the request", () => {
      const activeTurnId = "00000000-0000-4000-8000-00000000000b";
      const notice: CompactionItem = {
        type: "message",
        role: "system",
        content: `${TURN_OPERATIONAL_NOTICE_PREFIX}Connector A is unavailable.`,
      };
      const changed: CompactionItem = {
        ...notice,
        content: `${TURN_OPERATIONAL_NOTICE_PREFIX}Connector B is unavailable.`,
      };
      const request: CompactionItem = { type: "message", role: "user", content: "Task" };
      const duplicate = () => ({ ...notice });
      const items = [request, ...Array.from({ length: 32 }, duplicate), changed, duplicate()];
      const original = structuredClone(items);
      const replacement = rebuild(items, (item) => (item === request ? 50 : 600), {
        itemTurnIds: items.map(() => activeTurnId),
        activeTurnId,
      });
      expect(replacement.slice(0, -1)).toEqual([request, notice, changed, notice]);
      expect(items).toEqual(original);
    });

    for (const state of ["active", "paused", "completed"] as const) {
      test(`retains the exact ${state} accepted goal and agent-message batch after older user intent`, () => {
        const historicalUser: CompactionItem = {
          type: "message",
          role: "user",
          content: renderUserMessageContentForModel(
            "Earlier task",
            [],
            undefined,
            goal("active", 2),
          ),
        };
        const current = acceptedBatch(goal(state, 5));
        const original = [historicalUser, current];
        const before = structuredClone(original);

        const replacement = rebuild(original);

        expect(replacement.slice(0, -1)).toEqual(original);
        expect(replacement[1]).toEqual(current);
        expect(replacement[1]?.role).toBe("system");
        expect(replacement[1]?.content).toContain(`objective revision 5; status ${state}`);
        expect(replacement[1]?.content).toContain("Do not mutate external state");
        expect(replacement[1]?.content).toContain(updateId);
        expect(replacement[1]?.content).toContain(operationId);
        expect(original).toEqual(before);
      });
    }

    test("keeps an agent-message turn without a standing goal and preserves its role", () => {
      const current = acceptedBatch({ state: "none", capturedAt });
      const replacement = rebuild([current]);
      expect(replacement.slice(0, -1)).toEqual([current]);
      expect(replacement[0]?.role).toBe("system");
    });

    test("shares the existing retention budget and prioritizes the newest system input", () => {
      const budget = COMPACT_USER_MESSAGE_MAX_TOKENS;
      const older: CompactionItem = { type: "message", role: "user", content: "Old task" };
      const newest: CompactionItem = { type: "message", role: "system", content: "New task" };
      const replacement = rebuild([older, newest], (item) => (item === older ? budget : 10));
      expect(replacement.slice(0, -1)).toEqual([newest]);
    });

    test("repeated compaction retains each message once without tool replay or old summaries", () => {
      const current = acceptedBatch(goal("active", 5));
      const original: CompactionItem[] = [
        buildSummaryItem("Earlier checkpoint"),
        current,
        { type: "function_call", callId: "synthetic-call", name: "inspect", arguments: "{}" },
        { type: "function_call_result", callId: "synthetic-call", output: "Completed evidence" },
        { type: "message", role: "assistant", content: "The observation completed" },
      ];
      const before = structuredClone(original);
      const first = rebuild(original);
      const second = rebuild(first);
      expect(first.slice(0, -1)).toEqual([current]);
      expect(second.slice(0, -1)).toEqual([current]);
      expect(second.filter((item) => item.role === "system")).toHaveLength(1);
      expect(original).toEqual(before);
    });
  });
}
