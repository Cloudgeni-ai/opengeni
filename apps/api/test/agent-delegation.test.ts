import { describe, expect, test } from "bun:test";

import { ownPrivateSubject } from "@opengeni/db";
import { delegationAgentSubject } from "../src/agent-delegation";

const owner = ownPrivateSubject("owner");

describe("delegationAgentSubject", () => {
  test("an Only me calling chat delegates to its owner's agents", () => {
    expect(
      delegationAgentSubject(
        { subjectId: "service-subject" },
        { private: true, onlyMe: true, ownerSubjectId: "owner", privateSubject: owner },
      ),
    ).toBe(owner);
    expect(
      delegationAgentSubject(
        { subjectId: null },
        { private: true, ownerSubjectId: "owner", privateSubject: owner },
      ),
    ).toBe(owner);
  });

  test("an Only me chat that goes on after its owner left delegates to nobody's own agents", () => {
    expect(
      delegationAgentSubject(
        { subjectId: "service-subject" },
        { private: true, onlyMe: true, ownerSubjectId: "owner", privateSubject: null },
      ),
    ).toBeNull();
  });

  test("a shared calling chat or no caller keeps the grant's subject", () => {
    expect(
      delegationAgentSubject(
        { subjectId: "person" },
        { private: false, onlyMe: false, ownerSubjectId: "owner", privateSubject: owner },
      ),
    ).toBe(ownPrivateSubject("person"));
    expect(delegationAgentSubject({ subjectId: "person" }, null)).toBe(ownPrivateSubject("person"));
    expect(
      delegationAgentSubject(
        { subjectId: "person" },
        { private: true, ownerSubjectId: null, privateSubject: null },
      ),
    ).toBe(ownPrivateSubject("person"));
    expect(delegationAgentSubject({ subjectId: null })).toBeNull();
  });
});
