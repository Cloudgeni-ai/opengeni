import { expect, test } from "bun:test";
import type { EventCondition } from "@opengeni/contracts";

import {
  AGENT_REPOSITORIES_LEFT_OUT_MAX,
  agentRepositoriesSharedNote,
  agentRepositorySetups,
  agentTriggerCanLeaveOut,
  agentTriggerCovers,
  agentTriggerEventsWith,
  agentTriggerIsShared,
  agentTriggerLeftOut,
  agentTriggerLeftOutAnywhere,
} from "../src/app/components/agents/agent-repository-setup";

const FIELD = "data.repository.full_name";
const REPOSITORIES = [
  { fullName: "acme/api" },
  { fullName: "acme/web" },
  { fullName: "acme/infra" },
];

type Condition = EventCondition;

function trigger(
  id: string,
  short: string,
  listens: Condition[][],
  patch: { status?: string; sourceKind?: string } = {},
) {
  return {
    // Its words for one repository: none where no GitHub event of it gets through.
    short: (fullName?: string) =>
      fullName === undefined ||
      (patch.sourceKind ?? "github") !== "github" ||
      listens.some((conditions) =>
        conditions.every((condition) => {
          if (condition.field !== FIELD) return true;
          const names = Array.isArray(condition.value) ? condition.value : [condition.value];
          const named = names.includes(fullName);
          return condition.op === "equals" || condition.op === "in" ? named : !named;
        }),
      )
        ? short
        : "",
    task: {
      id,
      status: patch.status ?? "active",
      events: {
        triggers: listens.map((conditions, index) => ({
          id: `${id}-${index}`,
          sourceId: "source-gh",
          sourceKind: patch.sourceKind ?? "github",
          eventTypes: ["pull_request.opened"],
          conditions,
          includeOwnEvents: false,
          arguments: null,
        })),
        maxRunsPerHour: 20,
        once: false,
        runPerSubject: true,
        quietSeconds: 120,
        completedAt: null,
        throttledSince: null,
      },
    },
  } as unknown as Parameters<typeof agentRepositorySetups>[1][number];
}

const DRAFT: Condition = { field: "data.pull_request.draft", op: "equals", value: false };

test("a repository is different when a shared trigger leaves it out or a trigger is its own", () => {
  const opens = trigger("opens", "pull requests", [
    [DRAFT, { field: FIELD, op: "not_in", value: ["acme/infra"] }],
  ]);
  // Both of its GitHub events have to leave a repository out.
  const mentions = trigger("mentions", "mentions", [
    [{ field: FIELD, op: "not_in", value: ["acme/web", "acme/infra"] }],
    [{ field: FIELD, op: "not_equals", value: "acme/web" }],
  ]);
  const own = trigger("labels", "labelled issues", [
    [{ field: FIELD, op: "equals", value: "acme/infra" }],
  ]);
  const slack = trigger("slack", "", [[]], { sourceKind: "slack" });
  expect(agentTriggerIsShared(opens.task)).toBe(true);
  expect(agentTriggerIsShared(own.task)).toBe(false);
  expect(agentTriggerIsShared(slack.task)).toBe(false);
  expect(agentTriggerLeftOut(opens.task)).toEqual(["acme/infra"]);
  expect(agentTriggerLeftOut(mentions.task)).toEqual(["acme/web"]);

  const setups = agentRepositorySetups(REPOSITORIES, [opens, mentions, own]);
  expect(setups.map((setup) => [setup.fullName, setup.different, setup.note])).toEqual([
    ["acme/api", false, ""],
    ["acme/web", true, "Pull requests only"],
    ["acme/infra", true, "Mentions, labelled issues"],
  ]);
  expect(setups[2]!.shared.map((entry) => [entry.trigger.task.id, entry.leftOut])).toEqual([
    ["opens", true],
    ["mentions", false],
  ]);
  expect(setups[2]!.own.map((entry) => entry.task.id)).toEqual(["labels"]);
  expect(agentRepositoriesSharedNote([opens, mentions, own])).toBe("Pull requests, mentions");

  // Left out of the only trigger that is on: nothing starts it there.
  const paused = trigger("mentions", "mentions", [[]], { status: "paused" });
  const off = agentRepositorySetups(REPOSITORIES, [opens, paused]);
  expect(off[2]!.note).toBe("Off");
  expect(agentRepositoriesSharedNote([paused])).toBe("Nothing on");
});

test("leaving a repository out changes only that repository, event by event", () => {
  const mixed = trigger("mixed", "pull requests", [
    [DRAFT, { field: FIELD, op: "not_equals", value: "acme/web" }],
  ]);
  const events = agentTriggerEventsWith(mixed.task, { leaveOut: "acme/infra" });
  // Only the triggers are sent: the run policy stays as saved on the server,
  // and a run-once trigger that already ran is not armed again.
  expect(events).toEqual({
    triggers: [
      {
        sourceId: "source-gh",
        eventTypes: ["pull_request.opened"],
        // The saved exclusion stays as it is; the new one sits beside it.
        conditions: [
          DRAFT,
          { field: FIELD, op: "not_equals", value: "acme/web" },
          { field: FIELD, op: "not_in", value: ["acme/infra"] },
        ],
        includeOwnEvents: false,
      },
    ],
  });
  // Already left out: nothing changes, and the conditions are sent as saved.
  expect(
    agentTriggerEventsWith(mixed.task, { leaveOut: "acme/web" }).triggers[0]!.conditions,
  ).toEqual([DRAFT, { field: FIELD, op: "not_equals", value: "acme/web" }]);
  // Put back: the trigger covers every repository again.
  expect(
    agentTriggerEventsWith(mixed.task, { putBack: "acme/web" }).triggers[0]!.conditions,
  ).toEqual([DRAFT]);
  // Another source's events are saved as they are.
  const slack = trigger("slack", "", [[{ field: FIELD, op: "not_in", value: ["acme/api"] }]], {
    sourceKind: "slack",
  });
  expect(
    agentTriggerEventsWith(slack.task, { leaveOut: "acme/web" }).triggers[0]!.conditions,
  ).toEqual([{ field: FIELD, op: "not_in", value: ["acme/api"] }]);
  expect(agentTriggerEventsWith(slack.task, "put_back_all").triggers[0]!.conditions).toEqual([
    { field: FIELD, op: "not_in", value: ["acme/api"] },
  ]);
});

test("each event keeps its own exclusions when one repository changes", () => {
  // Opens leave out acme/infra; mentions leave out nothing.
  const both = trigger("both", "pull requests", [
    [{ field: FIELD, op: "not_in", value: ["acme/infra"] }],
    [],
  ]);
  const conditions = (change: Parameters<typeof agentTriggerEventsWith>[1]) =>
    agentTriggerEventsWith(both.task, change).triggers.map((listen) => listen.conditions);
  // Turning acme/api off adds it to both and keeps acme/infra out of opens only.
  expect(conditions({ leaveOut: "acme/api" })).toEqual([
    [{ field: FIELD, op: "not_in", value: ["acme/infra", "acme/api"] }],
    [{ field: FIELD, op: "not_in", value: ["acme/api"] }],
  ]);
  // acme/infra is left out of one event only: not "left out", yet different and resettable.
  expect(agentTriggerLeftOut(both.task)).toEqual([]);
  expect(agentTriggerLeftOutAnywhere(both.task)).toEqual(["acme/infra"]);
  const infra = agentRepositorySetups(REPOSITORIES, [both])[2]!;
  expect(infra.shared[0]!.leftOut).toBe(false);
  expect(infra.resettable).toBe(true);
  expect(agentRepositorySetups(REPOSITORIES, [both])[0]!.resettable).toBe(false);
  // Reset puts it back into the event that excluded it and leaves the other as saved.
  expect(conditions({ putBack: "acme/infra" })).toEqual([[], []]);
  expect(conditions("put_back_all")).toEqual([[], []]);
});

test("exclusion lists are changed in place, each within the size the API allows", () => {
  const names = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => `acme/${prefix}${index}`);
  // Two lists of 26: together more than one list may hold.
  const two = trigger("two", "pull requests", [
    [
      { field: FIELD, op: "not_in", value: names("a", 26) },
      { field: FIELD, op: "not_in", value: names("b", 26) },
    ],
  ]);
  const reset =
    agentTriggerEventsWith(two.task, { putBack: "acme/a0" }).triggers[0]!.conditions ?? [];
  expect(reset.map((condition) => (condition.value as string[]).length)).toEqual([25, 26]);
  expect(reset[1]).toEqual({ field: FIELD, op: "not_in", value: names("b", 26) });
  // A full list takes no more: the repository goes into a list of its own.
  const full = trigger("full", "pull requests", [
    [{ field: FIELD, op: "not_in", value: names("r", AGENT_REPOSITORIES_LEFT_OUT_MAX) }],
  ]);
  expect(agentTriggerCanLeaveOut(full.task, "acme/api")).toBe(true);
  expect(
    agentTriggerEventsWith(full.task, { leaveOut: "acme/api" }).triggers[0]!.conditions,
  ).toEqual([
    { field: FIELD, op: "not_in", value: names("r", AGENT_REPOSITORIES_LEFT_OUT_MAX) },
    { field: FIELD, op: "not_in", value: ["acme/api"] },
  ]);
  // No list has room and the event has as many conditions as it may: refused.
  const packed = trigger("packed", "pull requests", [
    Array.from({ length: 16 }, (_, index) => ({
      field: FIELD,
      op: "not_in" as const,
      value: names(`p${index}-`, AGENT_REPOSITORIES_LEFT_OUT_MAX),
    })),
  ]);
  expect(agentTriggerCanLeaveOut(packed.task, "acme/api")).toBe(false);
  // One it already leaves out changes nothing, so it fits.
  expect(agentTriggerCanLeaveOut(packed.task, "acme/p0-0")).toBe(true);
});

test("a repository left out of one of two events that read the same is still different", () => {
  // Opens and closes are both "pull requests"; only opens leave acme/api out.
  const same = trigger("same", "pull requests", [
    [{ field: FIELD, op: "not_in", value: ["acme/api"] }],
    [],
  ]);
  const [api, web] = agentRepositorySetups(REPOSITORIES, [same]);
  expect(same.short("acme/api")).toBe(same.short());
  expect([api!.different, api!.resettable, api!.note]).toEqual([true, true, "Some events off"]);
  expect([web!.different, web!.resettable, web!.note]).toEqual([false, false, ""]);
});

test("a trigger narrowed by any repository condition is a repository's own, where the server would fire it", () => {
  const acme = trigger("acme", "pull requests", [
    [{ field: FIELD, op: "contains", value: "ACME/" }],
  ]);
  expect(agentTriggerIsShared(acme.task)).toBe(false);
  expect(agentTriggerCovers(acme.task, "acme/api")).toBe(true);
  expect(agentTriggerCovers(acme.task, "other/web")).toBe(false);
  const setups = agentRepositorySetups(
    [{ fullName: "acme/api" }, { fullName: "other/web" }],
    [acme],
  );
  expect(setups.map((setup) => setup.own.length)).toEqual([1, 0]);
  expect(setups.map((setup) => setup.different)).toEqual([true, false]);
});

test("saved values are matched exactly and untouched ones are kept as they are", () => {
  // The server compares values as saved: "acme/api " (a trailing space) leaves
  // nothing out, so acme/api still starts the agent.
  const spaced = trigger("spaced", "pull requests", [
    [{ field: FIELD, op: "not_in", value: ["acme/api ", "acme/infra"] }],
  ]);
  expect(agentTriggerCovers(spaced.task, "acme/api")).toBe(true);
  expect(agentTriggerLeftOut(spaced.task)).toEqual(["acme/api ", "acme/infra"]);
  const [api] = agentRepositorySetups(REPOSITORIES, [spaced]);
  expect(api!.different).toBe(false);
  const conditions = (change: Parameters<typeof agentTriggerEventsWith>[1]) =>
    agentTriggerEventsWith(spaced.task, change).triggers[0]!.conditions;

  // Leaving another repository out keeps the saved value, so acme/api still fires.
  expect(conditions({ leaveOut: "acme/web" })).toEqual([
    { field: FIELD, op: "not_in", value: ["acme/api ", "acme/infra", "acme/web"] },
  ]);
  // Leaving acme/api itself out adds it: the spaced value never excluded it.
  expect(conditions({ leaveOut: "acme/api" })).toEqual([
    { field: FIELD, op: "not_in", value: ["acme/api ", "acme/infra", "acme/api"] },
  ]);
  // Putting a repository back removes only its exact value.
  expect(conditions({ putBack: "acme/infra" })).toEqual([
    { field: FIELD, op: "not_in", value: ["acme/api "] },
  ]);
  expect(conditions({ putBack: "acme/api" })).toEqual([
    { field: FIELD, op: "not_in", value: ["acme/api ", "acme/infra"] },
  ]);

  // A single excluded repository (`not_equals`) is dropped when it is put back.
  const single = trigger("single", "pull requests", [
    [{ field: FIELD, op: "not_equals", value: "acme/api" }],
  ]);
  expect(
    agentTriggerEventsWith(single.task, { putBack: "acme/api" }).triggers[0]!.conditions,
  ).toEqual([]);
  expect(
    agentTriggerEventsWith(single.task, { leaveOut: "acme/web" }).triggers[0]!.conditions,
  ).toEqual([
    { field: FIELD, op: "not_equals", value: "acme/api" },
    { field: FIELD, op: "not_in", value: ["acme/web"] },
  ]);
});
