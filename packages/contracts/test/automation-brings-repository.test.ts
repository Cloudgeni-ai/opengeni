import { expect, test } from "bun:test";

import { automationBringsRepository, automationBringsRepositoryAsync } from "../src/index";

const onGitHub = {
  runMode: "new_session_per_run",
  schedule: { type: "manual" },
  agentConfig: {},
  events: { triggers: [{ sourceId: "source-github" }] },
};
const kinds = (id: string) =>
  id === "source-github" ? "github" : id === "hook" ? "webhook" : null;

test("an automation's runs have a repository: its own, or each GitHub event's", () => {
  const own = { agentConfig: { resources: [{ kind: "repository" }] } };
  expect(automationBringsRepository(own, () => null)).toBe(true);
  expect(automationBringsRepository(onGitHub, (trigger) => kinds(trigger.sourceId))).toBe(true);
  // A trigger may carry its source kind.
  expect(
    automationBringsRepository(
      { ...onGitHub, events: { triggers: [{ sourceId: "x", sourceKind: "github" }] } },
      () => null,
    ),
  ).toBe(true);
});

test("not when a schedule starts it, a chat is reused, or another source or an unknown one starts it", () => {
  const kind = (trigger: { sourceId: string }) => kinds(trigger.sourceId);
  expect(automationBringsRepository({ agentConfig: {} }, kind)).toBe(false);
  expect(automationBringsRepository({ ...onGitHub, schedule: { type: "interval" } }, kind)).toBe(
    false,
  );
  expect(automationBringsRepository({ ...onGitHub, runMode: "reusable_session" }, kind)).toBe(
    false,
  );
  expect(
    automationBringsRepository(
      { ...onGitHub, events: { triggers: [{ sourceId: "source-github" }, { sourceId: "hook" }] } },
      kind,
    ),
  ).toBe(false);
  expect(automationBringsRepository(onGitHub, () => null)).toBe(false);
});

test("not when its own file takes the folder an event's repository would open in", () => {
  const kind = (trigger: { sourceId: string }) => kinds(trigger.sourceId);
  const withFile = (mountPath: string, names?: string[], op = "in") => ({
    ...onGitHub,
    agentConfig: { resources: [{ kind: "file", mountPath }] },
    ...(names
      ? {
          events: {
            triggers: [
              {
                sourceId: "source-github",
                conditions: [
                  {
                    field: "data.repository.full_name",
                    op,
                    value: op === "in" || op === "not_in" ? names : names[0],
                  },
                ],
              },
            ],
          },
        }
      : {}),
  });
  // About any repository: a folder shaped like one's could be taken.
  expect(automationBringsRepository(withFile("repos/github.com/acme/api"), kind)).toBe(false);
  expect(automationBringsRepository(withFile("Repos/GitHub.com/Acme/API"), kind)).toBe(false);
  // Other folders take none.
  expect(automationBringsRepository(withFile("repos/github.com"), kind)).toBe(true);
  expect(automationBringsRepository(withFile("repos/github.com/acme/api/docs"), kind)).toBe(true);
  expect(automationBringsRepository(withFile("notes"), kind)).toBe(true);
  expect(automationBringsRepository(withFile("repos/gitlab.com/acme/api"), kind)).toBe(true);
  // Narrowed to named repositories: only their folders count.
  expect(
    automationBringsRepository(withFile("repos/github.com/acme/api", ["acme/api"]), kind),
  ).toBe(false);
  expect(
    automationBringsRepository(withFile("repos/github.com/acme/other", ["acme/api"]), kind),
  ).toBe(true);
  // A substring the folder's repository lacks rules it out.
  expect(
    automationBringsRepository(withFile("repos/github.com/acme/api", ["web"], "contains"), kind),
  ).toBe(true);
  // An exclusion doesn't: an event spelling the name differently (`Acme/API`)
  // still fires it, and its checkout lands in the same folder.
  for (const name of ["acme/api", "Acme/API"]) {
    for (const op of ["not_in", "not_equals"]) {
      expect(
        automationBringsRepository(withFile("repos/github.com/acme/api", [name], op), kind),
      ).toBe(false);
    }
  }
  // With an exact inclusion, the names it lists are the only spellings, so an
  // exclusion of one of them is exact.
  const both = {
    ...onGitHub,
    agentConfig: { resources: [{ kind: "file", mountPath: "repos/github.com/acme/api" }] },
    events: {
      triggers: [
        {
          sourceId: "source-github",
          conditions: [
            { field: "data.repository.full_name", op: "in", value: ["acme/api", "acme/web"] },
            { field: "data.repository.full_name", op: "not_in", value: ["acme/api"] },
          ],
        },
      ],
    },
  };
  expect(automationBringsRepository(both, kind)).toBe(true);
  // One it lists in another spelling still opens in that folder.
  expect(
    automationBringsRepository(
      {
        ...both,
        events: {
          triggers: [
            {
              sourceId: "source-github",
              conditions: [
                { field: "data.repository.full_name", op: "in", value: ["acme/api", "Acme/API"] },
                { field: "data.repository.full_name", op: "not_equals", value: "acme/api" },
              ],
            },
          ],
        },
      },
      kind,
    ),
  ).toBe(false);
  // Let through, it is.
  expect(
    automationBringsRepository(withFile("repos/github.com/acme/api", ["acme/web"], "not_in"), kind),
  ).toBe(false);
  expect(
    automationBringsRepository(withFile("repos/github.com/acme/api", ["API"], "contains"), kind),
  ).toBe(false);
});

test("the server's form reads each source once, and only when a trigger lacks its kind", async () => {
  const read: string[] = [];
  const lookup = async (trigger: { sourceId: string }) => {
    read.push(trigger.sourceId);
    return kinds(trigger.sourceId);
  };
  const twice = {
    ...onGitHub,
    events: {
      triggers: [
        { sourceId: "source-github" },
        { sourceId: "source-github" },
        { sourceId: "y", sourceKind: "github" },
      ],
    },
  };
  expect(await automationBringsRepositoryAsync(twice, lookup)).toBe(true);
  expect(read).toEqual(["source-github"]);
});

test("the server's form reads no source when the answer is already known", async () => {
  const read: string[] = [];
  const lookup = async (trigger: { sourceId: string }) => {
    read.push(trigger.sourceId);
    return kinds(trigger.sourceId);
  };
  const own = { ...onGitHub, agentConfig: { resources: [{ kind: "repository" }] } };
  expect(await automationBringsRepositoryAsync(own, lookup)).toBe(true);
  expect(
    await automationBringsRepositoryAsync({ ...onGitHub, schedule: { type: "interval" } }, lookup),
  ).toBe(false);
  expect(
    await automationBringsRepositoryAsync({ ...onGitHub, runMode: "reusable_session" }, lookup),
  ).toBe(false);
  expect(read).toEqual([]);
});

test("runs that continue a chat have only what that chat holds", () => {
  const own = { agentConfig: { resources: [{ kind: "repository" }] } };
  const reusable = { ...own, runMode: "reusable_session" };
  // Not made yet: its first run makes the chat with the saved repository.
  expect(automationBringsRepository(reusable, () => null)).toBe(true);
  expect(automationBringsRepository({ ...reusable, agentConfig: {} }, () => null)).toBe(false);
  // Made: the chat decides, even over a saved repository the chat no longer holds.
  const made = { ...reusable, reusableSessionId: "chat-1" };
  expect(
    automationBringsRepository(
      made,
      () => null,
      () => false,
    ),
  ).toBe(false);
  expect(
    automationBringsRepository(
      made,
      () => null,
      () => true,
    ),
  ).toBe(true);
  // The page can't see the chat: the server decides.
  expect(automationBringsRepository(made, () => null)).toBe(true);
  const inChat = { ...own, runMode: "existing_session" };
  expect(
    automationBringsRepository(
      inChat,
      () => null,
      () => false,
    ),
  ).toBe(false);
  expect(automationBringsRepository(inChat, () => null)).toBe(true);
});
