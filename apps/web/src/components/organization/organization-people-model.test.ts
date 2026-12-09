import { describe, expect, test } from "bun:test";
import {
  memberEmail,
  memberEmailDetail,
  memberName,
  organizationRoleOptions,
} from "./organization-people-model";

describe("an account without an email address", () => {
  const passkeyOnly = { name: "Ada", email: "0b7f6c1e@passkey.invalid" };

  test("is shown by name, and its placeholder address never appears", () => {
    expect(memberEmail(passkeyOnly)).toBeNull();
    expect(memberEmailDetail(passkeyOnly, "Ada")).toBeUndefined();
    expect(memberName(passkeyOnly)).toBe("Ada");
    expect(memberName({ name: null, email: passkeyOnly.email })).toBe("Unnamed person");
  });

  test("leaves real addresses as they were", () => {
    const person = { name: "Grace", email: "grace@example.test" };
    expect(memberEmail(person)).toBe("grace@example.test");
    expect(memberEmailDetail(person, "Grace")).toBe("grace@example.test");
    expect(memberEmailDetail(person, "grace@example.test")).toBeUndefined();
    expect(memberName({ name: null, email: person.email })).toBe("grace@example.test");
  });
});

describe("organization role choices", () => {
  test("an admin can pick Admin for a member, and is told they can't undo it", () => {
    const [member, admin, owner] = organizationRoleOptions(["admin", "member"], "admin");
    expect(member?.disabledReason).toBeUndefined();
    expect(admin?.disabledReason).toBeUndefined();
    expect(admin?.escalation).toContain("Only an owner can change this back.");
    expect(owner?.disabledReason).toBe("Only owners can make someone an owner.");
  });

  test("an owner gets no such note", () => {
    const [, admin] = organizationRoleOptions(["owner", "admin", "member"], "owner");
    expect(admin?.escalation).toBe(
      "They'll be able to manage people, workspaces, models and integrations.",
    );
  });
});
