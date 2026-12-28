import { describe, expect, test } from "bun:test";
import type { TurnInitiator } from "@opengeni/contracts";
import { credentialRequestWithout } from "../src/activities/host-credential-identity";

const left: TurnInitiator = { kind: "subject", subjectId: "user:left" };
const colleague: TurnInitiator = { kind: "subject", subjectId: "user:colleague" };
const NOBODY = { kind: "service", subjectId: "person-left" };
const hop = (initiator: TurnInitiator, name: string) => ({
  kind: "human",
  sessionId: "session",
  turnId: name,
  initiator,
  context: { label: name, updateIds: ["update"] },
});

describe("a credential request without the person who left", () => {
  const request = {
    purpose: "provision",
    initiator: colleague,
    initiatorContext: {
      label: "Colleague",
      via: [hop(left, "Left"), hop(colleague, "Colleague")],
    },
  };

  test("is the same request while everyone has access", () => {
    expect(credentialRequestWithout(request, null)).toBe(request);
  });

  test("keeps a colleague in it, and the turns that led here", () => {
    const before = structuredClone(request);
    expect(credentialRequestWithout(request, "user:left")).toEqual({
      ...request,
      initiatorContext: {
        label: "Colleague",
        via: [
          {
            kind: "service",
            sessionId: "session",
            turnId: "Left",
            initiator: NOBODY,
            context: { updateIds: ["update"] },
          },
          hop(colleague, "Colleague"),
        ],
      },
    });
    expect(request).toEqual(before);
  });

  test("has nobody as initiator when they started the turn themselves", () => {
    expect(
      credentialRequestWithout(
        { initiator: left, initiatorContext: { label: "Left", occurrenceId: "occurrence" } },
        "user:left",
      ),
    ).toEqual({ initiator: NOBODY, initiatorContext: { occurrenceId: "occurrence" } });
  });
});
