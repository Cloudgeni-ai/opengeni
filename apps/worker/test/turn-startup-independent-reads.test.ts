import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { settledInOrder } from "../src/activities/agent-turn/early-reads";

// Execute the actual production stage with controlled I/O, rather than a
// second implementation of its concurrency and error ordering.
const source = readFileSync(
  new URL("../src/activities/agent-turn/run.ts", import.meta.url),
  "utf8",
);
const start = source.indexOf("const [capabilitySettings, learning, attachment] =");
const end = source.indexOf("if (!turnAuthority)", start);
if (start < 0 || end < 0) throw new Error("Missing independent startup reads");
const stage = new Function(
  "ports",
  `
  const { freezeAgentLearningPolicy, getTurnAuthorityProjection, settledInOrder } = ports;
  const settingsWithTurnInferenceResidency =
    ports.settingsWithTurnInferenceResidency ?? (async ({ settings }) => settings);
  const getSlackPrivateSessionOwnerSubjectId =
    ports.getSlackPrivateSessionOwnerSubjectId ?? (async () => null);
  const claimedCapabilitySettings = "claimed settings";
  const observability = {}, db = {}, input = {}, learningActor = {}, turnExecutionPolicy = {}, turn = {};
  const measureTurnStartupPhase = (_observability, _phase, run) => run();
  return (async () => { ${source.slice(start, end)} return { capabilitySettings, learning, turnAuthority, slackPrivateOwnerSubjectId }; })();
`,
) as (ports: {
  settledInOrder: typeof settledInOrder;
  settingsWithTurnInferenceResidency?: () => Promise<unknown>;
  freezeAgentLearningPolicy: () => Promise<unknown>;
  getTurnAuthorityProjection: () => Promise<unknown>;
  getSlackPrivateSessionOwnerSubjectId?: () => Promise<string | null>;
}) => Promise<unknown>;
const run = (ports: Omit<Parameters<typeof stage>[0], "settledInOrder">) =>
  stage({ settledInOrder, ...ports });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("authority failure waits for the parallel policy write to settle", async () => {
  let finish!: (value: unknown) => void;
  let settled = false;
  const error = new Error("authority failed");
  const result = run({
    freezeAgentLearningPolicy: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    getTurnAuthorityProjection: async () => {
      throw error;
    },
  }).catch((reason) => {
    settled = true;
    return reason;
  });
  await flush();
  expect(settled).toBe(false);
  finish({ subjectId: "owner" });
  expect(await result).toBe(error);
});

test("the old policy-error precedence and successful values are preserved", async () => {
  const policyError = new Error("policy failed");
  await expect(
    run({
      freezeAgentLearningPolicy: async () => {
        throw policyError;
      },
      getTurnAuthorityProjection: async () => {
        throw new Error("authority failed");
      },
    }),
  ).rejects.toBe(policyError);
  const learning = { subjectId: "owner" };
  const attachmentAuthority = { authorityEpoch: 3 };
  expect(
    await run({
      freezeAgentLearningPolicy: async () => learning,
      getTurnAuthorityProjection: async () => ({
        authority: attachmentAuthority,
        privateSubject: "person",
      }),
    }),
  ).toEqual({
    capabilitySettings: "claimed settings",
    learning,
    turnAuthority: { authority: attachmentAuthority, privateSubject: "person" },
    slackPrivateOwnerSubjectId: null,
  });
});

test("the private Slack owner is read alongside the session authority", async () => {
  const learning = { defaultScope: "workspace", subjectId: null };
  const attachmentAuthority = { authorityEpoch: 3 };
  expect(
    await run({
      freezeAgentLearningPolicy: async () => learning,
      getTurnAuthorityProjection: async () => ({
        authority: attachmentAuthority,
        privateSubject: "person",
      }),
      getSlackPrivateSessionOwnerSubjectId: async () => "owner",
    }),
  ).toEqual({
    capabilitySettings: "claimed settings",
    learning,
    turnAuthority: { authority: attachmentAuthority, privateSubject: "person" },
    slackPrivateOwnerSubjectId: "owner",
  });
  const error = new Error("slack ownership failed");
  await expect(
    run({
      freezeAgentLearningPolicy: async () => learning,
      getTurnAuthorityProjection: async () => ({
        authority: attachmentAuthority,
        privateSubject: "person",
      }),
      getSlackPrivateSessionOwnerSubjectId: async () => {
        throw error;
      },
    }),
  ).rejects.toBe(error);
});

test("a workspace that refuses the model is reported first, once the other reads have settled", async () => {
  const refused = new Error("inference residency");
  let finish!: (value: unknown) => void;
  let settled = false;
  const result = run({
    settingsWithTurnInferenceResidency: async () => {
      throw refused;
    },
    freezeAgentLearningPolicy: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    getTurnAuthorityProjection: async () => {
      throw new Error("authority failed");
    },
  }).catch((reason) => {
    settled = true;
    return reason;
  });
  await flush();
  expect(settled).toBe(false);
  finish({ subjectId: "owner" });
  expect(await result).toBe(refused);
});

test("the turn's file owner follows a private Slack session before the learning destination", () => {
  expect(source).toContain(
    "privateFileOwnerSubjectId: agentPrivateFileOwnerSubjectId(\n            learning,\n            slackPrivateOwnerSubjectId,\n          ),",
  );
});
