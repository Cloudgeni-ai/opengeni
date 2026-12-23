import { describe, expect, test } from "bun:test";
import {
  machineAccessNeededMessage,
  machineTurnedOffMessage,
} from "@opengeni/contracts/machine-access";
import { PersonalMachineAuthorityNotLiveError } from "@opengeni/db";
import { personalMachineRefusal } from "../src/sandbox/fleet";

/** A refusal shaped like the driver's, under Drizzle's query wrapper. */
function databaseRefusal(statement: string, code: string, message: string, detail?: string): Error {
  const driver = Object.assign(new Error(message), {
    name: "PostgresError",
    code,
    severity: "ERROR",
    ...(detail ? { detail } : {}),
    routine: "exec_stmt_raise",
    where: `PL/pgSQL function ${statement}(uuid,uuid,uuid,uuid,uuid,integer,uuid,boolean) line 40 at RAISE`,
  });
  return new Error(`Failed query: select ${statement}($1::uuid, $2::uuid) as authorized`, {
    cause: driver,
  });
}

describe("an agent's move onto a personal machine its turn may no longer use", () => {
  test.each([
    ["42501", "personal machine authority is no longer live"],
    ["OG002", "matching personal-resource grant required"],
  ])(
    "a pre-use or grant-carry refusal (%s %s) says machine access is needed, never a database error",
    (code, message) => {
      const refusal = personalMachineRefusal(
        databaseRefusal("assert_session_attempt_personal_machine", code, message),
        "Studio Mac",
      );
      expect(refusal?.code).toBe("machine_access_required");
      expect(refusal?.reason).toStartWith(machineAccessNeededMessage("Studio Mac"));
      expect(refusal?.reason).not.toContain("database");
      expect(refusal?.reason).not.toContain(message);
    },
  );

  test("an approval that was not live after the move says the same, naming the machine when known", () => {
    const named = personalMachineRefusal(new PersonalMachineAuthorityNotLiveError(), "Studio Mac");
    expect(named?.code).toBe("machine_access_required");
    expect(named?.reason).toStartWith(
      "Machine access needed: this chat isn’t allowed to use “Studio Mac” right now.",
    );
    expect(personalMachineRefusal(new PersonalMachineAuthorityNotLiveError())?.reason).toStartWith(
      machineAccessNeededMessage(),
    );
  });

  test("run_on's one statement that admits and then checks still names the pre-use refusal", () => {
    const combined = databaseRefusal(
      "authorize_session_attempt_personal_machine($1) and assert_session_attempt_personal_machine",
      "42501",
      "personal machine authority is no longer live",
    );
    expect(personalMachineRefusal(combined, "Studio Mac")?.code).toBe("machine_access_required");
  });

  test("admission refusals keep their own codes", () => {
    expect(
      personalMachineRefusal(
        databaseRefusal(
          "authorize_session_attempt_personal_machine",
          "42501",
          "personal machine use requires explicit grant",
        ),
        "Studio Mac",
      )?.code,
    ).toBe("personal_machine_permission_required");
    expect(
      personalMachineRefusal(
        databaseRefusal(
          "authorize_session_attempt_personal_machine",
          "42501",
          "only the personal machine owner may use it",
        ),
      )?.code,
    ).toBe("personal_machine_not_permitted");
  });

  test("a machine turned off in this workspace says that, and who can change it", () => {
    const off = "turned_off_in_workspace";
    const running = personalMachineRefusal(
      databaseRefusal(
        "assert_session_attempt_personal_machine",
        "42501",
        "personal machine authority is no longer live",
        off,
      ),
      "Studio Mac",
    );
    expect(running?.code).toBe("machine_access_required");
    expect(running?.reason).toStartWith(machineTurnedOffMessage("Studio Mac"));
    expect(running?.reason).toContain(
      "Only its owner can turn it on again or allow it for this chat. If allowing it changes nothing, they can update the app or turn the machine on.",
    );

    const moving = databaseRefusal(
      "authorize_session_attempt_personal_machine",
      "42501",
      "personal machine use requires explicit grant",
      off,
    );
    const admission = personalMachineRefusal(moving, "Studio Mac");
    // The same code, so its setup card still asks the owner.
    expect(admission?.code).toBe("personal_machine_permission_required");
    expect(admission?.reason).toStartWith(machineTurnedOffMessage("Studio Mac"));
    expect(admission?.reason).toContain("capability_authorization_request");
  });

  test.each([undefined, "not_allowed"])(
    "without that cause (%s) both refusals read as before",
    (detail) => {
      const text = (step: "assert" | "authorize", message: string) =>
        personalMachineRefusal(
          databaseRefusal(`${step}_session_attempt_personal_machine`, "42501", message, detail),
          "Studio Mac",
        )?.reason;
      expect(text("assert", "personal machine authority is no longer live")).toStartWith(
        machineAccessNeededMessage("Studio Mac"),
      );
      expect(text("authorize", "personal machine use requires explicit grant")).toStartWith(
        "This is a personal (Only me) machine, and its owner has not turned it on for agents in this workspace. ",
      );
    },
  );

  test("any other failure stays an error", () => {
    expect(
      personalMachineRefusal(
        databaseRefusal(
          "assert_session_attempt_personal_machine",
          "23505",
          "duplicate key value violates unique constraint",
        ),
      ),
    ).toBeNull();
    expect(personalMachineRefusal(new Error("connection reset"))).toBeNull();
  });
});
