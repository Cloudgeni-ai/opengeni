import { describe, expect, test } from "bun:test";
import { approvalBody, approvalTitle, approvedAbout } from "../src/decision-cards/approval-titles";

const none = { to: null, subject: null, eventTitle: null };

describe("an approval's line in the person's stack", () => {
  test("whom it reaches and what it is about", () => {
    const say = (to: string, subject = "Offer") =>
      approvalTitle("Send email", { ...none, to, subject });
    expect(say("Kari Berg <kari@example.test>")).toBe("Send email to Kari Berg: Offer");
    expect(say("kari@example.test")).toBe("Send email to kari@example.test: Offer");
    expect(say('"Berg, Kari" <kari@example.test>, b@example.test')).toBe(
      "Send email to Berg, Kari and 1 other: Offer",
    );
    expect(say("a@example.test, b@example.test; c@example.test")).toBe(
      "Send email to a@example.test and 2 others: Offer",
    );
    // A name that would pass for another address.
    expect(say('"boss@example.test" <x@example.test>')).toBe("Send email to x@example.test: Offer");
    expect(say("kari@example.test", "")).toBe("Send email to kari@example.test");
    expect(say("")).toBe("Send email: Offer");
    expect(approvalTitle("Create event", { ...none, eventTitle: "Site meeting" })).toBe(
      "Create event: Site meeting",
    );
    expect(approvalTitle("Reply to a message", { ...none, to: "a@b.test", subject: "Offer" })).toBe(
      "Reply to a message: Offer",
    );
  });

  test("only the action's name where its review names neither", () => {
    expect(approvalTitle("Merge pull request", undefined)).toBe("Merge pull request");
    expect(approvalTitle("Merge pull request", none)).toBe("Merge pull request");
  });

  test("under it, how the first message to a new chat starts", () => {
    const under = (call: unknown) =>
      approvalBody("Opengeni", { ...none, appAction: JSON.stringify(call) });
    const start = (initialMessage: string) =>
      under({ id: "createSession", body: { initialMessage } });
    expect(start("Read the notes.\n\nThen sort them.")).toBe("Read the notes. Then sort them.");
    const long = start("review ".repeat(100));
    expect(long).toMatch(/ review…$/);
    expect(long.length).toBeLessThanOrEqual(101);
    expect(start("Read https://anna:hunter2@example.com/feed")).not.toContain("hunter2");
    // Anything else keeps the app's name.
    expect(start(" ")).toBe("Opengeni");
    expect(under({ id: "updateSession", body: { initialMessage: "Read" } })).toBe("Opengeni");
    expect(approvalBody("Gmail", { ...none, appAction: null })).toBe("Gmail");
    expect(approvalBody("Gmail", undefined)).toBe("Gmail");
  });

  test("one short line, whatever the email holds", () => {
    const title = approvalTitle("Send email", {
      ...none,
      to: `${"K".repeat(500)} <kari@example.test>`,
      subject: `Offer\r\n\u202efor${"x".repeat(500)}`,
    });
    expect(title.length).toBeLessThan(200);
    expect(title).toMatch(/^Send email to K{59}…: Offer forx+…$/u);
  });

  test("the person's own version, where they changed it", () => {
    const about = { ...none, to: "a@example.test", subject: "Offer" };
    expect(approvedAbout(about, null)).toEqual(about);
    expect(
      approvedAbout(about, {
        to: ["Kari <k@example.test>", "b@example.test"],
        subject: [{ text: "New offer" }],
      }),
    ).toEqual({ ...none, to: "Kari <k@example.test>, b@example.test", subject: "New offer" });
  });
});
