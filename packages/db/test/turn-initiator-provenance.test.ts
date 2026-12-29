import { describe, expect, test } from "bun:test";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import {
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  metadataWithTurnExecutionPolicyV1,
  ServiceTurnInitiatorContext,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import {
  clipAgentProvenanceHops,
  contextForCausalTurn,
  contextForResubmission,
  contextWithFrozenCredentialRestrictions,
  frozenCredentialRestriction,
  frozenInitiatorForCommandActor,
  frozenScheduledOccurrenceInitiator,
  goalMetadataForCaller,
  scheduledRunHasLimitedCredential,
  sentWithLimitedCredentialContext,
  UNATTRIBUTED_LEGACY_INITIATOR,
} from "../src/turn-initiator";

describe("the limit of a credential for selected workspaces", () => {
  const limited = { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true };

  test("a host application cannot set or clear it", () => {
    expect(ServiceTurnInitiatorContext.safeParse(limited).success).toBe(false);
    expect(
      ServiceTurnInitiatorContext.safeParse({ [LIMITED_CREDENTIAL_CONTEXT_KEY]: false }).success,
    ).toBe(false);
  });

  test("work that follows keeps it, even when its history is shortened", () => {
    const follow = (context: Record<string, unknown>) =>
      contextForCausalTurn(
        {},
        {
          initiator: { kind: "subject", subjectId: "user:maja" },
          context: { ...context, via: Array.from({ length: 40 }, () => ({ kind: "agent" })) },
        },
        { sessionId: "source", turnId: "source-turn" },
      );
    const once = follow(limited);
    expect(once.viaTruncated).toBe(true);
    expect(sentWithLimitedCredentialContext(once)).toBe(true);
    expect(sentWithLimitedCredentialContext(follow(once))).toBe(true);
    expect(sentWithLimitedCredentialContext(follow({}))).toBe(false);
    // Rows from before this existed, and unreadable history, stay as they were.
    for (const context of [null, undefined, {}, { via: "?" }, { via: [{ kind: "agent" }] }]) {
      expect(sentWithLimitedCredentialContext(context)).toBe(false);
    }
  });

  test("a resubmitted message follows the credential it is resubmitted with", () => {
    const human = { type: "human" as const, subjectId: "user:maja" };
    expect(contextForResubmission({ label: "Maja", ...limited }, human)).toEqual({ label: "Maja" });
    expect(
      contextForResubmission({ label: "Maja" }, { ...human, limitedCredential: true }),
    ).toEqual({ label: "Maja", ...limited });
  });

  test("a goal follows whoever last set it, and nothing else about it changes", () => {
    expect(goalMetadataForCaller({ own: 1 }, true)).toEqual({ own: 1, ...limited });
    expect(goalMetadataForCaller({ own: 1, ...limited }, false)).toEqual({ own: 1 });
    expect(goalMetadataForCaller({ own: 1, ...limited }, undefined)).toEqual({
      own: 1,
      ...limited,
    });
  });

  test("a scheduled run has it from its schedule or from who asked for the run", () => {
    const run = (createdByContext: Record<string, unknown>, limitedCredential?: true) =>
      scheduledRunHasLimitedCredential({
        task: { createdByContext },
        triggerInitiator: { kind: "subject", subjectId: "user:maja", limitedCredential },
      } as never);
    expect([run({}), run(limited), run({}, true)]).toEqual([false, true, true]);
  });
});

describe("frozen setup credential provenance", () => {
  test("public service context cannot forge or overwrite the protected restriction", () => {
    expect(
      ServiceTurnInitiatorContext.safeParse({ credentialRestriction: "developer_setup" }).success,
    ).toBe(false);
    expect(ServiceTurnInitiatorContext.safeParse({ credentialRestriction: "full" }).success).toBe(
      false,
    );
    expect(ServiceTurnInitiatorContext.safeParse({ job: "normal-host-provenance" }).success).toBe(
      true,
    );
  });

  test("private coalesced lineage preserves any restricted source, including the last sender", () => {
    const context = { updateIds: ["normal", "setup"] };
    expect(
      contextWithFrozenCredentialRestrictions(context, [
        {},
        { credentialRestriction: "developer_setup" },
      ]),
    ).toEqual({
      ...context,
      credentialRestriction: "developer_setup",
    });
    expect(contextWithFrozenCredentialRestrictions(context, [null, undefined, {}])).toBe(context);
    expect(
      contextWithFrozenCredentialRestrictions(
        { ...context, credentialRestriction: "developer_setup" },
        [{}],
      ).credentialRestriction,
    ).toBe("developer_setup");
  });

  test("malformed protected ceilings fail closed rather than downgrading", () => {
    for (const credentialRestriction of [null, undefined, false, "full"]) {
      expect(() => frozenCredentialRestriction({ credentialRestriction })).toThrow(
        "Malformed frozen credential restriction",
      );
    }
  });

  test("a causal continuation preserves setup scope outside clipped diagnostic hops", () => {
    const context = contextForCausalTurn(
      {},
      {
        initiator: { kind: "service", subjectId: "host" },
        context: {
          credentialRestriction: "developer_setup",
          via: Array.from({ length: 40 }, () => ({ kind: "agent" })),
        },
      },
      { sessionId: "source", turnId: "source-turn" },
    );
    expect(context.credentialRestriction).toBe("developer_setup");
    expect(context.viaTruncated).toBe(true);
  });

  test.each(["turn", "session", "none"] as const)(
    "exact source %s policy capture retains its ceiling",
    async (source) => {
      const settings = testSettings();
      const policy = resolveTurnExecutionPolicyV1(settings, {
        modelId: "scripted-model",
        requestedModelId: null,
        modelSource: "session",
        reasoningEffort: "high",
        reasoningSource: "session",
      });
      let selectedMetadata = false;
      const fakeDb = {
        select: (selection: Record<string, unknown>) => {
          selectedMetadata = Object.hasOwn(selection, "metadata");
          const query = {
            from: () => query,
            innerJoin: () => query,
            where: () => query,
            limit: async () => [
              {
                initiatorKind: "service",
                initiatorSubjectId: "host:setup",
                initiatorContext: { job: "source" },
                initiatingHumanSubjectId: null,
                metadata: metadataWithTurnExecutionPolicyV1(
                  {},
                  {
                    ...policy,
                    ...(source === "turn"
                      ? { credentialRestriction: "developer_setup" as const }
                      : {}),
                  },
                ),
                sessionMetadata: metadataWithTurnExecutionPolicyV1(
                  {},
                  {
                    ...policy,
                    ...(source === "session"
                      ? { credentialRestriction: "developer_setup" as const }
                      : {}),
                  },
                ),
              },
            ],
          };
          return query;
        },
      };
      const frozen = await frozenInitiatorForCommandActor(fakeDb as never, "workspace", {
        type: "agent_attempt",
        sessionId: "source",
        turnId: "source-turn",
        attemptId: "attempt",
        executionGeneration: 1,
      });
      expect(selectedMetadata).toBe(true);
      expect(frozen.context.credentialRestriction).toBe(
        source === "none" ? undefined : "developer_setup",
      );
      expect(frozen.context.job).toBe("source");
      expect(frozen.initiatingHumanSubjectId).toBeNull();
    },
  );
});

describe("accepted scheduled service provenance", () => {
  const scheduler = {
    initiator: { kind: "service" as const, subjectId: "scheduler", label: "OpenGeni scheduler" },
    context: { updateIds: ["update-1"], scheduledRunIds: ["run-1"] },
  };

  test("an unattributed legacy task keeps the scheduler, not the missing creator sentinel", () => {
    expect(
      frozenScheduledOccurrenceInitiator(
        { createdBy: UNATTRIBUTED_LEGACY_INITIATOR, createdByContext: { backfill: true } },
        scheduler,
      ),
    ).toBe(scheduler);
  });

  test("a subject-authored task does not turn its creator into the occurrence initiator", () => {
    expect(
      frozenScheduledOccurrenceInitiator(
        { createdBy: { kind: "subject", subjectId: "user:creator" }, createdByContext: {} },
        scheduler,
      ),
    ).toBe(scheduler);
  });

  test("a named service retains accepted provenance, scheduler lineage, and no human", () => {
    const createdBy = { kind: "service" as const, subjectId: "cloudgeni:drift", label: "Drift" };
    expect(
      frozenScheduledOccurrenceInitiator(
        {
          createdBy,
          createdByContext: { label: "Drift", job: "job-42", updateIds: ["not-lineage"] },
        },
        scheduler,
      ),
    ).toEqual({
      initiator: createdBy,
      context: { job: "job-42", ...scheduler.context },
      initiatingHumanSubjectId: null,
    });
  });

  test("the scheduler keeps its historical display label when none was stored", () => {
    expect(
      frozenScheduledOccurrenceInitiator(
        { createdBy: { kind: "service", subjectId: "scheduler" }, createdByContext: {} },
        scheduler,
      ),
    ).toEqual({ ...scheduler, initiatingHumanSubjectId: null });
  });
});

describe("bounded agent provenance", () => {
  test("causal continuations retain exact service identity and context without recursive chains", () => {
    const initiator = { kind: "service" as const, subjectId: "host:drift", label: "Drift" };
    const original = { occurrenceId: "run-42", nested: { region: "eu" }, label: "Drift" };
    let context = original as Record<string, unknown>;
    for (let index = 0; index < 40; index++) {
      context = contextForCausalTurn(
        { updateIds: [`update-${index}`] },
        { initiator, context },
        { sessionId: "session", turnId: `turn-${index}` },
      );
    }
    const via = context.via as Array<Record<string, unknown>>;
    expect(via).toHaveLength(32);
    expect(context.viaTruncated).toBe(true);
    expect(context.updateIds).toEqual(["update-39"]);
    expect(via[0]).toEqual({
      kind: "service",
      sessionId: "session",
      turnId: "turn-0",
      initiator,
      context: original,
    });
    expect(via.at(-1)?.turnId).toBe("turn-39");
    expect(via.every((hop) => !("via" in (hop.context as Record<string, unknown>)))).toBe(true);
    expect(original).toEqual({ occurrenceId: "run-42", nested: { region: "eu" }, label: "Drift" });
  });

  test("retains the causal root and newest hops when the middle is truncated", () => {
    const hops = Array.from({ length: 40 }, (_, index) => ({
      kind: "agent",
      sessionId: `session-${index}`,
      turnId: `turn-${index}`,
    }));

    const clipped = clipAgentProvenanceHops(hops);

    expect(clipped).toHaveLength(32);
    expect(clipped[0]).toBe(hops[0]);
    expect(clipped[1]).toBe(hops[9]);
    expect(clipped.at(-1)).toBe(hops[39]);
  });

  test("returns an untruncated chain unchanged", () => {
    const hops = [{ kind: "agent", sessionId: "root", turnId: "turn-root" }];

    expect(clipAgentProvenanceHops(hops)).toBe(hops);
  });
});
