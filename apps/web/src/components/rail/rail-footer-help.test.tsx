import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { loadRailFooterMenuHarness } from "./rail-footer-menu-harness";

const { renderOpenAccountMenu, menuSequence, openSubmenu, expectNoAdjacentSeparators, teardown } =
  await loadRailFooterMenuHarness();

afterAll(teardown);

beforeEach(() => {
  document.body.replaceChildren();
});

const docs = "https://docs.example.test/";

describe("rail footer account menu", () => {
  test("is identity, Appearance, Simplified interface, Customize sidebar, Help & feedback, Desktop app, Excel add-in, then the account action", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: false,
      analytics: true,
      documentationUrl: docs,
    });
    try {
      const sequence = menuSequence();
      expectNoAdjacentSeparators(sequence);
      expect(sequence).toHaveLength(10);
      expect(sequence[1]).toBe("|");
      expect(sequence[2]).toContain("Appearance");
      expect(sequence[3]).toContain("Simplified interface");
      expect(sequence[4]).toContain("Customize sidebar");
      expect(sequence[5]).toContain("Help & feedback");
      expect(sequence[6]).toContain("Desktop app");
      expect(sequence[7]).toContain("Excel add-in");
      expect(sequence[8]).toBe("|");
      expect(sequence[9]).toContain("access");
    } finally {
      await unmount();
    }
  });

  test("keeps Settings, Personal settings and Privacy preferences out of the menu", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: true,
      analytics: true,
      documentationUrl: docs,
    });
    try {
      const text = menuSequence().join("\n");
      expect(text).not.toContain("Settings");
      expect(text).not.toContain("Personal");
      expect(text).not.toContain("preferences");
      expect(text).toContain("Sign out");
    } finally {
      await unmount();
    }
  });

  test("lists Invitations only while some are pending, with My things in the account group", async () => {
    const pendingUnmount = await renderOpenAccountMenu({
      managed: true,
      analytics: false,
      documentationUrl: docs,
      pendingInvitations: 2,
    });
    try {
      const sequence = menuSequence();
      expectNoAdjacentSeparators(sequence);
      expect(sequence[2]).toBe("Invitations2");
      expect(sequence[3]).toBe("My things");
      expect(sequence[4]).toBe("|");
    } finally {
      await pendingUnmount();
    }
    document.body.replaceChildren();
    const idleUnmount = await renderOpenAccountMenu({
      managed: true,
      analytics: false,
      documentationUrl: docs,
    });
    try {
      const sequence = menuSequence();
      expectNoAdjacentSeparators(sequence);
      expect(sequence.join("|")).not.toContain("Invitations");
      expect(sequence[2]).toBe("My things");
      expect(sequence[3]).toBe("|");
      expect(sequence[4]).toContain("Appearance");
    } finally {
      await idleUnmount();
    }
  });

  test("lists Billing and receipts after My things only for people who can see billing", async () => {
    const ownerUnmount = await renderOpenAccountMenu({
      managed: true,
      analytics: false,
      documentationUrl: docs,
      canReadBilling: true,
    });
    try {
      const sequence = menuSequence();
      expectNoAdjacentSeparators(sequence);
      expect(sequence[2]).toBe("My things");
      expect(sequence[3]).toBe("Billing and receipts");
      expect(sequence[4]).toBe("Opengeni Console");
      expect(sequence[5]).toBe("|");
    } finally {
      await ownerUnmount();
    }
    document.body.replaceChildren();
    const memberUnmount = await renderOpenAccountMenu({
      managed: true,
      analytics: false,
      documentationUrl: docs,
    });
    try {
      expect(menuSequence().join("|")).not.toContain("Billing");
    } finally {
      await memberUnmount();
    }
  });

  test("Appearance opens Light, Dark and System", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: null,
    });
    try {
      expect(await openSubmenu("Appearance")).toEqual(["Light", "Dark", "System"]);
    } finally {
      await unmount();
    }
  });

  test("Help & feedback lists Documentation and Send feedback when both apply", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: docs,
      canSendFeedback: true,
    });
    try {
      const rows = await openSubmenu("Help & feedback");
      expect(rows).toHaveLength(2);
      expect(rows[0]).toContain("Documentation");
      expect(rows[1]).toBe("Send feedback");
      const link = document.body.querySelector<HTMLAnchorElement>(`a[href="${docs}"]`);
      expect(link?.target).toBe("_blank");
      expect(link?.rel).toBe("noopener noreferrer");
    } finally {
      await unmount();
    }
  });

  test("Desktop app offers this computer's downloads, the install command and every platform", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: docs,
    });
    try {
      const rows = await openSubmenu("Desktop app");
      // The test browser reports Linux, which gets every package format.
      expect(rows).toEqual([
        "Download .deb",
        "Download .rpm",
        "Download AppImage",
        "Copy install command",
        expect.stringContaining("All downloads"),
      ]);
      const deb = Array.from(document.body.querySelectorAll<HTMLAnchorElement>("a")).find(
        (link) => link.textContent === "Download .deb",
      );
      expect(deb?.href).toEndWith("/desktop/latest/Opengeni-linux-amd64.deb");
    } finally {
      await unmount();
    }
  });

  test("Help & feedback offers Contact support as an email link when configured", async () => {
    const unmount = await renderOpenAccountMenu({
      managed: true,
      analytics: false,
      documentationUrl: docs,
      supportEmail: "support@example.test",
      canSendFeedback: true,
    });
    try {
      const rows = await openSubmenu("Help & feedback");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toContain("Documentation");
      expect(rows[1]).toBe("Contact support");
      expect(rows[2]).toBe("Send feedback");
      const link = document.body.querySelector<HTMLAnchorElement>(
        'a[href="mailto:support@example.test"]',
      );
      expect(link?.textContent).toBe("Contact support");
      expect(link?.target).toBe("");
    } finally {
      await unmount();
    }
    document.body.replaceChildren();
    const supportOnly = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: null,
      supportEmail: "support@example.test",
    });
    try {
      expect(await openSubmenu("Help & feedback")).toEqual(["Contact support"]);
    } finally {
      await supportOnly();
    }
  });

  test("Help & feedback drops the rows that don't apply, and itself when none do", async () => {
    const docsOnly = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: docs,
    });
    try {
      const rows = await openSubmenu("Help & feedback");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain("Documentation");
    } finally {
      await docsOnly();
    }
    document.body.replaceChildren();
    const nothing = await renderOpenAccountMenu({
      managed: false,
      analytics: false,
      documentationUrl: null,
    });
    try {
      const sequence = menuSequence();
      expectNoAdjacentSeparators(sequence);
      expect(sequence.join("|")).not.toContain("Help");
    } finally {
      await nothing();
    }
  });

  test("Help & feedback lists Keyboard shortcuts with its key, but not on a phone", async () => {
    const config = {
      managed: false,
      analytics: false,
      documentationUrl: docs,
      shortcutKey: "Ctrl+/",
    };
    const desktop = await renderOpenAccountMenu(config);
    try {
      const rows = await openSubmenu("Help & feedback");
      expect(rows).toHaveLength(2);
      expect(rows[1]).toBe("Keyboard shortcutsCtrl+/");
    } finally {
      await desktop();
    }
    document.body.replaceChildren();
    const original = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile",
    });
    const phone = await renderOpenAccountMenu(config);
    try {
      expect(await openSubmenu("Help & feedback")).toHaveLength(1);
    } finally {
      await phone();
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: original });
    }
  });
});
