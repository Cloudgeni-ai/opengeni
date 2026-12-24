import { describe, expect, test } from "bun:test";
import { subscriptionPoolNoticeText } from "../src/subscription-pool-notices";

const at = (hour: number) => Date.UTC(2026, 4, 5, hour);
const pool = (workspaceIds: string[], runsOutAt: number, state: "running_out" | "dry") => ({
  state,
  runsOutAt,
  returnsAt: at(30),
  connectionIds: [],
  workspaceIds,
});
const text = (
  pools: ReturnType<typeof pool>[],
  workspaces: string[],
  accounts = ["a@example.test", "b@example.test"],
) => subscriptionPoolNoticeText({ provider: "claude", accounts, pools, workspaces });

describe("what a shortage notice says", () => {
  test("one pool", () => {
    expect(text([pool(["one"], at(15), "running_out")], ["Design"], ["a@example.test"])).toEqual({
      title: "Claude is on course to run out",
      subtitle: "a@example.test",
      body: "At the current pace, the weekly allowance of this Claude account is used up at about Tue 5 May, 15:00 UTC. Capacity next returns Wed 6 May, 06:00 UTC. To avoid a stop, add an account, move work to another model, or run less.",
      facts: [
        { label: "Runs out about", value: "Tue 5 May, 15:00 UTC" },
        { label: "Capacity returns", value: "Wed 6 May, 06:00 UTC" },
        { label: "Workspaces", value: "Design" },
      ],
    });
    expect(text([pool(["one", "two"], at(12), "dry")], ["Design", "Sales"])).toMatchObject({
      title: "Claude has run out",
      facts: [{ label: "Capacity returns" }, { label: "Workspaces", value: "Design and Sales" }],
    });
  });

  test("several pools: how many workspaces, and the first time any of them runs out", () => {
    const later = pool(["two", "three"], at(17), "running_out");
    expect(text([later, pool(["one"], at(15), "running_out")], ["Design"])).toEqual({
      title: "Claude is on course to run out in 3 workspaces",
      subtitle: "2 accounts: a@example.test, b@example.test",
      body: "These workspaces share 2 Claude accounts. At the current pace, the first one uses up its weekly allowance at about Tue 5 May, 15:00 UTC. Capacity next returns Wed 6 May, 06:00 UTC. To avoid a stop, add an account, move work to another model, or run less.",
      facts: [
        { label: "First runs out about", value: "Tue 5 May, 15:00 UTC" },
        { label: "Capacity returns", value: "Wed 6 May, 06:00 UTC" },
        { label: "Workspaces", value: "Design and 2 more" },
      ],
    });
    const empty = pool(["one"], at(12), "dry");
    expect(text([empty, later], ["Design"])).toMatchObject({
      title: "Claude has run out in 1 of 3 workspaces",
      body: "At the current pace, the next workspace runs out at about Tue 5 May, 17:00 UTC. Capacity next returns Wed 6 May, 06:00 UTC. To keep working until then, add an account or move work to another model.",
      facts: [{ label: "Next runs out about", value: "Tue 5 May, 17:00 UTC" }, {}, {}],
    });
    expect(text([empty, { ...later, state: "dry" }], [])).toMatchObject({
      title: "Claude has run out in 3 workspaces",
      facts: [{ label: "Capacity returns" }, { label: "Workspaces", value: "3" }],
    });
  });

  test("a long workspace name doesn't fill the line", () => {
    const { facts } = text([pool(["one"], at(15), "running_out")], ["x".repeat(200)]);
    expect(facts[2]!.value).toHaveLength(40);
  });
});
