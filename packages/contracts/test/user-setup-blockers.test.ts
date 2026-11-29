import { describe, expect, test } from "bun:test";
import {
  OPENGENI_BROWSER_EXTENSION_URL,
  USER_SETUP_BLOCKERS,
  setupCardReader,
  userSetupBlocker,
  userSetupCardShownMessage,
  userSetupCardUnpostedMessage,
  userSetupUnavailableMessage,
} from "../src/index";

describe("refusals the person can fix", () => {
  test("classify by refusal code, and nothing else", () => {
    expect(userSetupBlocker("attached_browser_unavailable")).toMatchObject({
      capabilityId: "api:connected-machine",
      purpose: "chrome",
    });
    expect(userSetupBlocker("personal_machine_permission_required")).toMatchObject({
      capabilityId: "api:connected-machine",
    });
    for (const code of [
      "personal_machine_not_permitted",
      "offline_enrollment",
      "",
      null,
      undefined,
    ])
      expect(userSetupBlocker(code)).toBeNull();
    expect(new Set(USER_SETUP_BLOCKERS.map((blocker) => blocker.code)).size).toBe(
      USER_SETUP_BLOCKERS.length,
    );
  });

  test("once the card is posted, the agent points to it and does not repeat or retry", () => {
    const chrome = userSetupBlocker("attached_browser_unavailable")!;
    const withLink = userSetupCardShownMessage(chrome, {
      reader: "elsewhere",
      chatUrl: "https://app.example.test/c",
    });
    expect(withLink).toStartWith(chrome.problem);
    expect(withLink).toContain("now posted in this chat");
    expect(withLink).toContain(
      "do not describe its buttons or steps, do not use technical terms, and do not post another card",
    );
    expect(withLink).toContain("give them this link to it: https://app.example.test/c");
    expect(withLink).toContain("Do not wait for it and do not retry");
    expect(withLink).not.toContain(OPENGENI_BROWSER_EXTENSION_URL);
    const unknown = userSetupCardShownMessage(chrome);
    expect(unknown).toContain("If they are reading this chat where the card shows");
    expect(unknown).toContain("tell them to open this chat to use it");
  });

  test("a person reading the chat where the card shows gets no product name, link or jargon", () => {
    for (const blocker of USER_SETUP_BLOCKERS) {
      const text = userSetupCardShownMessage(blocker, {
        reader: "here",
        chatUrl: "https://console.example.test/workspaces/w/sessions/s",
      });
      expect(text).toContain("now posted in this chat");
      expect(text).toContain("tell them in one short, plain sentence to use it");
      expect(text).not.toContain("Opengeni");
      expect(text).not.toContain("http");
      expect(text).not.toContain("somewhere else");
    }
    const chrome = userSetupBlocker("attached_browser_unavailable")!;
    expect(chrome.problem).not.toContain("Chrome profile");
    expect(chrome.problem).not.toContain("extension");
    for (const blocker of USER_SETUP_BLOCKERS) {
      for (const text of [
        userSetupCardShownMessage(blocker),
        userSetupCardShownMessage(blocker, { reader: "elsewhere" }),
        userSetupCardUnpostedMessage(blocker, true),
        userSetupUnavailableMessage(blocker),
      ])
        expect(text).not.toContain("Opengeni");
    }
  });

  test("reads where the person is from the turn's surface", () => {
    for (const surface of ["web", "embedded", "site", "voice", "api_key"] as const)
      expect(setupCardReader(surface)).toBe("here");
    for (const surface of ["slack", "scheduled", "automation", "agent", "mcp", "system"] as const)
      expect(setupCardReader(surface)).toBe("elsewhere");
    expect(setupCardReader(null)).toBe("unknown");
    expect(setupCardReader(undefined)).toBe("unknown");
  });

  test("a turn no person entered, in a chat read in a host app, gets the host's wording", () => {
    // The person last wrote from a host app: they read the result there.
    for (const person of ["embedded", "api_key", "site"] as const) {
      for (const surface of ["scheduled", "automation", "agent", "mcp", "system"] as const)
        expect(setupCardReader(surface, person)).toBe("here");
      expect(setupCardReader(null, person)).toBe("here");
      // A Slack thread is read in Slack, whatever came before.
      expect(setupCardReader("slack", person)).toBe("elsewhere");
    }
    // The person last wrote from the console, or no person wrote: unchanged.
    for (const person of ["web", "slack", "voice", null, undefined] as const) {
      expect(setupCardReader("scheduled", person)).toBe("elsewhere");
      expect(setupCardReader("automation", person)).toBe("elsewhere");
      expect(setupCardReader(null, person)).toBe("unknown");
    }
    // The turn's own person-entered surface still decides for itself.
    expect(setupCardReader("web", "embedded")).toBe("here");
  });

  test("without a card, the agent offers the fix itself in the same reply", () => {
    const chrome = userSetupBlocker("attached_browser_unavailable")!;
    const text = userSetupCardUnpostedMessage(chrome, undefined, "https://extension.example.test");
    expect(text).toContain("Offer the fix in this reply");
    expect(text).toContain("capability_authorization_request (capabilityId api:connected-machine)");
    expect(text).toContain("(https://extension.example.test)");
    expect(text).not.toContain(OPENGENI_BROWSER_EXTENSION_URL);
    expect(text).toContain("Do not only report that it is unavailable");
    const machine = userSetupBlocker("personal_machine_permission_required")!;
    expect(
      userSetupCardUnpostedMessage(machine, true, "https://extension.example.test"),
    ).not.toContain("extension.example.test");
  });

  test("when the deployment can't offer the fix, the agent says so and posts no card", () => {
    const chrome = userSetupBlocker("attached_browser_unavailable")!;
    const text = userSetupUnavailableMessage(chrome);
    expect(text).toStartWith(chrome.problem);
    expect(text).toContain("can't fix it here");
    expect(text).toContain("do not post a setup card");
    expect(text).not.toContain("capability_authorization_request");
  });
});
