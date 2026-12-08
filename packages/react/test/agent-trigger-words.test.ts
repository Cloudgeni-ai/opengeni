import { expect, test } from "bun:test";

import { t } from "../src/app/lib/console-text";
import {
  agentRepositoryCoverage,
  agentRepositoryStartsWords,
  agentTriggerAccess,
  agentTriggerConfirmation,
  agentTriggerDetails,
  agentTriggerGitHubShapeAnywhere,
  agentTriggerOutcomeCards,
  agentTriggerOutcomeSuggestion,
  agentTriggerRepositoriesOf,
  agentTriggerRunsAs,
  agentTriggerSentence,
  agentTriggerShapeOfSuggestion,
  agentTriggerShapeOfTask,
} from "../src/app/components/agents/agent-trigger-words";
import { agentStartsWords, agentStatus } from "../src/app/components/agents/agent-status";
import { gitHubRepositoryResource } from "../src/app/lib/session-tools";

const NOW = new Date("2026-11-26T10:00:00.000Z");
const GITHUB = { id: "source-gh", name: "Platform GitHub", kind: "github" };
const context = { agentName: "Bug fixer", now: NOW };

function task(patch: Record<string, unknown>) {
  return {
    schedule: { type: "manual" },
    events: null,
    agentConfig: { agentId: "agent-1" },
    ownerSubjectId: "user-me",
    visibility: "workspace",
    creatorLocked: false,
    ...patch,
  } as never;
}

test("a trigger reads as a sentence in the catalog's plain words, never its event names", () => {
  const labelled = agentTriggerShapeOfTask(
    task({
      events: {
        triggers: [
          {
            sourceId: "source-gh",
            eventTypes: ["issues.labeled"],
            conditions: [
              { field: "data.label", op: "equals", value: "bug" },
              { field: "data.repository.full_name", op: "equals", value: "acme/api" },
            ],
          },
        ],
      },
    }),
    [GITHUB],
  );
  expect(agentTriggerSentence(t, labelled, context)).toBe(
    "When an issue in acme/api gets the label bug",
  );
  // The raw events are only in its details.
  expect(agentTriggerDetails(labelled)).toBe("issues.labeled from Platform GitHub");

  const pr = agentTriggerShapeOfSuggestion(
    agentTriggerOutcomeSuggestion("pull_request_opens", context)!,
  );
  expect(agentTriggerSentence(t, pr, context)).toBe("When a pull request opens");
  const mention = agentTriggerShapeOfSuggestion(
    agentTriggerOutcomeSuggestion("mentioned", context)!,
  );
  expect(agentTriggerSentence(t, mention, context)).toBe(
    "When someone mentions Bug fixer on a pull request",
  );

  // Anything else takes the event catalog's description.
  const failed = agentTriggerShapeOfTask(
    task({ events: { triggers: [{ sourceId: "source-ws", eventTypes: ["turn.failed"] }] } }),
    [{ id: "source-ws", name: "This workspace", kind: "workspace" }],
  );
  const sentence = agentTriggerSentence(t, failed, {
    ...context,
    eventDescription: (_source, type) =>
      type === "turn.failed" ? "A chat stopped with an error." : undefined,
  });
  expect(sentence).toBe("When a chat stopped with an error");
  expect(sentence).not.toContain("turn.failed");
  expect(agentTriggerSentence(t, failed, context)).toBe(
    "When an event arrives from This workspace",
  );
});

test("a mention trigger says the GitHub App's handle, which GitHub neither suggests nor links", () => {
  const known = { ...context, githubMention: "@opengeni-ai" };
  // A common trigger names the agent, so the comment has to say its name too.
  const named = agentTriggerShapeOfSuggestion(agentTriggerOutcomeSuggestion("mentioned", context)!);
  expect(agentTriggerSentence(t, named, known)).toBe(
    "When someone mentions @opengeni-ai and says “Bug fixer” on a pull request",
  );
  // A ready-made agent's own trigger starts on any mention of the App.
  const any = agentTriggerShapeOfTask(
    task({
      events: {
        triggers: [
          {
            sourceId: "source-gh",
            eventTypes: ["issue_comment.created"],
            conditions: [
              { field: "data.issue.pull_request", op: "equals", value: true },
              { field: "data.comment.mentions_app", op: "equals", value: true },
              { field: "data.repository.full_name", op: "equals", value: "acme/api" },
            ],
          },
          {
            sourceId: "source-gh",
            eventTypes: ["pull_request_review_comment.created"],
            conditions: [
              { field: "data.comment.mentions_app", op: "equals", value: true },
              { field: "data.repository.full_name", op: "equals", value: "acme/api" },
            ],
          },
        ],
      },
    }),
    [GITHUB],
  );
  expect(agentTriggerSentence(t, any, known)).toBe(
    "When someone mentions @opengeni-ai on a pull request in acme/api",
  );
  // Until the handle is known (an older server), the sentence is as before.
  expect(agentTriggerSentence(t, any, { ...context, githubMention: null })).toBe(
    "When someone mentions Bug fixer on a pull request in acme/api",
  );
  const card = (handle?: string | null) =>
    agentTriggerOutcomeCards("Bug fixer", handle).find((entry) => entry.value === "mentioned")!
      .description;
  expect(card("@opengeni-ai")).toBe(
    "A comment on a pull request that mentions @opengeni-ai and says “Bug fixer”.",
  );
  expect(card()).toBe("A comment on a pull request that says “Bug fixer”.");
});

test("a schedule trigger names the repository its runs open, and reads it back", () => {
  const resource = gitHubRepositoryResource(
    {
      id: 1,
      fullName: "acme/api",
      cloneUrl: "https://github.com/acme/api.git",
      defaultBranch: "main",
    } as never,
    "",
  );
  const saved = task({
    schedule: {
      type: "calendar",
      hour: 9,
      minute: 0,
      daysOfWeek: ["MONDAY"],
      timeZone: "Europe/Oslo",
    },
    agentConfig: { agentId: "agent-1", resources: [resource] },
  });
  expect(agentTriggerRepositoriesOf(saved)).toEqual(["acme/api"]);
  const sentence = agentTriggerSentence(t, agentTriggerShapeOfTask(saved, []), context);
  expect(sentence).toStartWith("Every Monday");
  expect(sentence).toEndWith(", on acme/api");
});

test("Runs as says whose access a trigger uses", () => {
  const nameOf = (subjectId: string) => (subjectId === "user-ada" ? "Ada Berg" : null);
  expect(agentTriggerRunsAs(task({ ownerSubjectId: "user-me" }), "user-me", nameOf)).toBe(
    "Runs as you",
  );
  expect(agentTriggerRunsAs(task({ ownerSubjectId: "user-ada" }), "user-me", nameOf)).toBe(
    "Runs as Ada Berg",
  );
  expect(
    agentTriggerRunsAs(
      task({ ownerSubjectId: "user-kari", createdBy: { subjectId: "user-kari", label: "Kari" } }),
      "user-me",
      nameOf,
    ),
  ).toBe("Runs as Kari");
  expect(agentTriggerRunsAs(task({ ownerSubjectId: "user-x" }), "user-me", nameOf)).toBe(
    "Runs as its owner",
  );
  expect(agentTriggerRunsAs(task({ ownerSubjectId: null }), "user-me")).toBe(
    "Runs as the workspace",
  );
});

test("only its owner switches and removes a trigger; an admin may only switch a shared one", () => {
  const member = { subjectId: "user-me", canManage: true, isAdmin: false };
  const admin = { subjectId: "user-admin", canManage: true, isAdmin: true };
  const reader = { subjectId: "user-me", canManage: false, isAdmin: false };
  const own = task({ ownerSubjectId: "user-me" });
  const someoneElses = task({ ownerSubjectId: "user-ada" });
  expect(agentTriggerAccess(own, member)).toMatchObject({ canToggle: true, canRemove: true });
  expect(agentTriggerAccess(someoneElses, member)).toMatchObject({
    canToggle: false,
    canRemove: false,
  });
  expect(agentTriggerAccess(someoneElses, member).reason).toBeTruthy();
  expect(agentTriggerAccess(someoneElses, admin)).toMatchObject({
    canToggle: true,
    canRemove: false,
  });
  expect(
    agentTriggerAccess(task({ ownerSubjectId: "user-ada", visibility: "private" }), admin),
  ).toMatchObject({ canToggle: false });
  expect(agentTriggerAccess(own, reader)).toMatchObject({ canToggle: false, canRemove: false });
  expect(
    agentTriggerAccess(task({ ownerSubjectId: "user-me", creatorLocked: true }), member),
  ).toMatchObject({ canToggle: false, canRemove: false });
});

test("Add trigger's outcomes save as GitHub triggers, and the confirmation says who and whose access", () => {
  const labelled = agentTriggerOutcomeSuggestion("issue_labelled", { ...context, label: "p1" })!;
  expect(labelled.triggers[0]).toMatchObject({
    source: { kind: "github" },
    eventTypes: ["issues.labeled"],
    conditions: [{ field: "data.label", op: "equals", value: "p1" }],
  });
  expect(agentTriggerOutcomeSuggestion("schedule", context)).toBeNull();
  const confirmation = agentTriggerConfirmation({
    agentName: "Bug fixer",
    sentence: "When a pull request opens",
    outcome: "pull_request_opens",
  });
  expect(confirmation.headline).toBe("Bug fixer starts when a pull request opens.");
  expect(confirmation.detail).toContain("Anyone who can open a pull request there can start it.");
  expect(confirmation.detail).toContain("uses your GitHub access");
});

test("one status per agent: working, what it needs, steps left, ready, off or on call", () => {
  const on = [{ status: "active" }] as never;
  const off = [{ status: "paused" }] as never;
  expect(agentStatus({ triggers: on, working: true })?.label).toBe("Working now");
  expect(
    agentStatus({
      triggers: on,
      readiness: { ready: false, missingConnections: ["PostHog"], stepsLeft: 1 },
    })?.label,
  ).toBe("Needs PostHog");
  expect(
    agentStatus({ triggers: on, readiness: { ready: false, missingConnections: [], stepsLeft: 1 } })
      ?.label,
  ).toBe("1 step left");
  expect(
    agentStatus({
      triggers: on,
      readiness: { ready: false, missingConnections: ["GitHub", "Linear"], stepsLeft: 3 },
    })?.label,
  ).toBe("3 steps left");
  expect(
    agentStatus({ triggers: on, readiness: { ready: true, missingConnections: [], stepsLeft: 0 } })
      ?.label,
  ).toBe("Ready");
  expect(agentStatus({ triggers: off })?.label).toBe("Off");
  expect(agentStatus({ triggers: off, inSlack: true })?.label).toBe("On call");
  expect(agentStatus({ triggers: [] })?.label).toBe("On call");
  expect(agentStatus({ triggers: null })).toBeNull();
  expect(agentStartsWords(["When a pull request opens"])).toBe("When a pull request opens");
  expect(agentStartsWords(["When a pull request opens", "Every Monday"])).toBe(
    "When a pull request opens and 1 more",
  );
  expect(agentStartsWords([], { inSlack: true })).toBe("Answers when asked here or in Slack");
});

test("a ready-made agent's schedule, with no time zone yet, reads in the viewer's", () => {
  const shape = agentTriggerShapeOfSuggestion({
    name: "Every Monday morning",
    instructions: "Report.",
    schedule: { type: "calendar", hour: 9, minute: 0, daysOfWeek: ["MONDAY"] },
    triggers: [],
  } as never);
  expect(agentTriggerSentence(t, shape, context)).toStartWith("Every Monday");
});

test("each repository says which of the agent's GitHub triggers start it there", () => {
  const repositories = [
    { fullName: "acme/api" },
    { fullName: "acme/web" },
    { fullName: "acme/infra" },
  ];
  const trigger = (
    words: string,
    conditions: { field: string; op: string; value?: unknown }[],
    on = true,
  ) => ({
    words,
    on,
    shape: agentTriggerShapeOfTask(
      task({
        events: {
          triggers: [{ sourceId: "source-gh", eventTypes: ["pull_request.opened"], conditions }],
        },
      }),
      [GITHUB],
    ),
  });
  const repository = (op: string, value: unknown) => [
    { field: "data.repository.full_name", op, value },
  ];
  const coverage = agentRepositoryCoverage(repositories, [
    trigger("someone mentions it", []),
    trigger("a pull request opens", repository("in", ["acme/api", "acme/web"])),
    trigger("an issue opens", repository("not_equals", "acme/api")),
    trigger("a release is published", repository("equals", "acme/infra"), false),
  ])!;
  expect(coverage.map((row) => [row.fullName, row.startedBy])).toEqual([
    ["acme/api", ["someone mentions it", "a pull request opens"]],
    ["acme/web", ["someone mentions it", "a pull request opens", "an issue opens"]],
    // Its only narrowed trigger is switched off.
    ["acme/infra", ["someone mentions it", "an issue opens"]],
  ]);
  expect(agentRepositoryStartsWords(coverage[0]!.startedBy)).toBe(
    "Starts when someone mentions it, or a pull request opens",
  );
  // Every trigger narrowed elsewhere leaves a repository with nothing.
  const narrowed = agentRepositoryCoverage(repositories, [
    trigger("a pull request opens", repository("equals", "acme/api")),
  ])!;
  expect(agentRepositoryStartsWords(narrowed[1]!.startedBy)).toBe("Nothing starts it here");
  // No GitHub trigger: there is nothing to say about repositories.
  const scheduled = { words: "", on: true, shape: agentTriggerShapeOfTask(task({}), [GITHUB]) };
  expect(agentRepositoryCoverage(repositories, [scheduled])).toBeNull();
  expect(agentTriggerGitHubShapeAnywhere(scheduled.shape)).toBeNull();
  // The words leave out the repositories a trigger was narrowed to.
  const anywhere = agentTriggerGitHubShapeAnywhere(
    trigger("", repository("equals", "acme/api")).shape,
  )!;
  expect(agentTriggerSentence(t, anywhere, context)).toBe("When a pull request opens");
});
