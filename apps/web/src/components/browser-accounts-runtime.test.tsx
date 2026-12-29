import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  BrowserAccountsProvider,
  useBrowserAccounts,
  type BrowserAccountTransition,
} from "@opengeni/react/accounts";
import type {
  BrowserAccountsClientLike,
  ManagedAuthSessionSetProjection,
  SelectManagedAuthLoginSlotRequest,
} from "@opengeni/sdk/accounts";
import { act } from "react";
import { createRoot } from "react-dom/client";

import {
  BrowserAccountsLoadingGate,
  BrowserAccountsNativeSignInProvider,
  BrowserAccountsSignedOutPanel,
} from "./browser-accounts-runtime";
import {
  useNativeSignInContext,
  type NativeSignInContextValue,
} from "@/lib/native-sign-in-context";
import { ManagedAuthPanel } from "./managed-auth-panel";
import { SignedOutPage } from "./signed-out-page";

const SLOT_ID = "00000000-0000-4000-8000-000000000001";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function projection(selected: boolean): ManagedAuthSessionSetProjection {
  return {
    mode: "broker",
    generation: selected ? "3" : "2",
    actorEpoch: selected ? "2" : "1",
    csrfToken: "c".repeat(43),
    selectedSlotId: selected ? SLOT_ID : null,
    state: selected ? "ready" : "actor_change_required",
    slots: [
      {
        id: SLOT_ID,
        displayName: "Account Beta",
        verifiedClaim: { kind: "email", value: "beta@example.test" },
        state: "active",
      },
    ],
  };
}

function emptyBrokerProjection(): ManagedAuthSessionSetProjection {
  return {
    mode: "broker",
    generation: "1",
    actorEpoch: "1",
    csrfToken: "c".repeat(43),
    selectedSlotId: null,
    state: "ready",
    slots: [],
  };
}

function invitation(targetEmail: string) {
  return {
    organizationId: "00000000-0000-4000-8000-000000000010",
    organizationName: "Northwind Research",
    targetEmail,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    createdAt: Date.now(),
  };
}

async function flush(): Promise<void> {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("signed-out browser account recovery", () => {
  test("offers broker-safe account creation without replacing isolated sign-in", async () => {
    const current = emptyBrokerProjection();
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async () => current,
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "2", actorEpoch: "2", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <BrowserAccountsProvider
            client={client}
            broadcastChannelName={null}
            onActorTransition={async () => undefined}
          >
            <BrowserAccountsSignedOutPanel
              presentation="embedded"
              emptySetRegistrationPanel={<div data-registration="true">Sign up and resend</div>}
            />
          </BrowserAccountsProvider>,
        ),
      );
      await flush();

      expect(container.textContent).toContain("Continue with email");
      expect(container.querySelector("h1")).toBeNull();
      expect(container.querySelector("h2")?.textContent).toBe("Sign in to Opengeni");
      expect(container.querySelector(".max-w-sm")).toBeNull();
      expect(container.textContent).toContain("Create an account");
      expect(container.querySelector('[data-registration="true"]')).toBeNull();
      const createAccount = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Create an account",
      );
      expect(createAccount).not.toBeUndefined();
      await act(async () => createAccount!.click());
      expect(container.querySelector('[data-registration="true"]')).not.toBeNull();
      expect(container.textContent).toContain("Back to sign in");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("a ?mode=signup link opens account creation on an empty account set", async () => {
    const current = emptyBrokerProjection();
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async () => current,
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "2", actorEpoch: "2", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <BrowserAccountsProvider
            client={client}
            broadcastChannelName={null}
            onActorTransition={async () => undefined}
          >
            <BrowserAccountsSignedOutPanel
              presentation="embedded"
              search="?mode=signup&utm_source=opengeni.ai&utm_medium=website&utm_campaign=hero"
              emptySetRegistrationPanel={<div data-registration="true">Sign up and resend</div>}
            />
          </BrowserAccountsProvider>,
        ),
      );
      await flush();

      expect(container.querySelector('[data-registration="true"]')).not.toBeNull();
      expect(container.textContent).toContain("Back to sign in");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("the page beside the broker panel keeps its pitch while registration opens and closes", async () => {
    let current = emptyBrokerProjection();
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async () => current,
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "2", actorEpoch: "2", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const heading = () => container.querySelector("h1")?.textContent ?? "";
    const button = (name: string) =>
      Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === name,
      );
    const page = (search: string) => (
      <BrowserAccountsProvider
        client={client}
        broadcastChannelName={null}
        onActorTransition={async () => undefined}
      >
        <SignedOutPage>
          <BrowserAccountsSignedOutPanel
            presentation="embedded"
            search={search}
            emptySetRegistrationPanel={
              <ManagedAuthPanel
                initialMode="signup"
                allowedModes={["signup"]}
                presentation="embedded"
                onSubmit={async () => undefined}
              />
            }
          />
        </SignedOutPage>
      </BrowserAccountsProvider>
    );
    try {
      await act(async () => root.render(page("?mode=signup")));
      await flush();
      expect(container.querySelector("#managed-auth-name")).not.toBeNull();
      expect(heading()).toContain("Always-on agents for your engineering team.");
      expect(container.querySelectorAll("li")).toHaveLength(3);

      // Only the form changes: the pitch beside it is the same on Sign in.
      await act(async () => button("Back to sign in")!.click());
      expect(container.querySelector("#managed-auth-name")).toBeNull();
      expect(heading()).toContain("Always-on agents for your engineering team.");
      expect(container.querySelectorAll("li")).toHaveLength(3);

      await act(async () => button("Create an account")!.click());
      expect(heading()).toContain("Always-on agents for your engineering team.");

      // With an account already in the set there is no registration; the pitch is the same.
      await act(async () => root.unmount());
      current = projection(false);
      const again = createRoot(container);
      try {
        await act(async () => again.render(page("?mode=signup")));
        await flush();
        expect(button("Create an account")).toBeUndefined();
        expect(heading()).toContain("Always-on agents for your engineering team.");
      } finally {
        await act(async () => again.unmount());
      }
    } finally {
      container.remove();
    }
  });

  test("requires an explicit slot choice after add leaves the sole slot unselected", async () => {
    let current = projection(false);
    const selections: SelectManagedAuthLoginSlotRequest[] = [];
    const transitions: BrowserAccountTransition[] = [];
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async (request) => {
        selections.push(request);
        current = projection(true);
        return current;
      },
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "4", actorEpoch: "3", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <BrowserAccountsProvider
            client={client}
            broadcastChannelName={null}
            onActorTransition={async (transition) => {
              transitions.push(transition);
            }}
          >
            <BrowserAccountsSignedOutPanel />
          </BrowserAccountsProvider>,
        ),
      );
      await flush();

      expect(container.textContent).toContain("Choose an account");
      expect(container.textContent).toContain("beta@example.test");
      const select = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Continue as Account Beta"]',
      );
      expect(select).not.toBeNull();
      await act(async () => select!.click());
      await flush();

      expect(selections).toHaveLength(1);
      expect(selections[0]?.slotId).toBe(SLOT_ID);
      expect(selections[0]?.expectedGeneration).toBe("2");
      expect(transitions.length).toBeGreaterThanOrEqual(1);
      const selectionTransition = transitions.at(-1);
      expect(selectionTransition?.from).toBeNull();
      expect(selectionTransition?.to?.selectedSlotId).toBe(SLOT_ID);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("offers only the invited account until the invitation context is dismissed", async () => {
    const current = projection(false);
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async () => current,
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "4", actorEpoch: "3", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <BrowserAccountsProvider
            client={client}
            broadcastChannelName={null}
            onActorTransition={async () => undefined}
          >
            <BrowserAccountsSignedOutPanel invitation={invitation("invited@example.test")} />
          </BrowserAccountsProvider>,
        ),
      );
      await flush();

      expect(container.textContent).toContain("Continue your invitation");
      expect(container.textContent).toContain("Sign in as invited@example.test");
      expect(container.textContent).not.toContain("beta@example.test");

      await act(async () =>
        Array.from(container.querySelectorAll("button"))
          .find((button) => button.textContent?.trim() === "Continue without this invitation")!
          .click(),
      );
      expect(container.textContent).toContain("Choose an account");
      expect(container.textContent).toContain("beta@example.test");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("hides the prior tenant surface while an accepted actor change settles", async () => {
    let current = projection(false);
    let releaseSelection!: () => void;
    const selectionSettled = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    const client: BrowserAccountsClientLike = {
      getSessionSet: async () => current,
      reconcileSessionSetAuthority: async () => current,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async () => {
        throw new Error("not used");
      },
      completeEmailPasswordTransaction: async () => {
        throw new Error("not used");
      },
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async () => {
        current = projection(true);
        return current;
      },
      logoutLoginSlot: async () => current,
      logoutSessionSet: async () => ({ generation: "4", actorEpoch: "3", state: "logged_out" }),
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <BrowserAccountsProvider
            client={client}
            broadcastChannelName={null}
            onActorTransition={async (transition) => {
              if (transition.to?.selectedSlotId) {
                await selectionSettled;
              }
            }}
          >
            <BrowserAccountsSignedOutPanel />
            <BrowserAccountsLoadingGate>
              <div data-tenant-surface="true">Prior tenant surface</div>
            </BrowserAccountsLoadingGate>
          </BrowserAccountsProvider>,
        ),
      );
      await flush();

      expect(container.querySelector('[data-tenant-surface="true"]')).not.toBeNull();
      const select = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Continue as Account Beta"]',
      );
      expect(select).not.toBeNull();
      await act(async () => select!.click());
      await flush();

      expect(container.querySelector('[data-tenant-surface="true"]')).toBeNull();
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      // The shared loading indicator is portaled outside the gated tenant tree.
      expect(
        document.body.querySelector('[data-page-loading][role="status"][aria-label="Loading"]'),
      ).not.toBeNull();

      await act(async () => releaseSelection());
      await flush();
      expect(container.querySelector('[data-tenant-surface="true"]')).not.toBeNull();
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(document.body.querySelector("[data-page-loading]")).toBeNull();
    } finally {
      releaseSelection();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  /** The approval page on a browser holding Beta, with the sign-in window under the test's control. */
  async function approvalPage(slots: ManagedAuthSessionSetProjection["slots"]) {
    const added = "00000000-0000-4000-8000-000000000002";
    const transactionId = "00000000-0000-4000-8000-0000000000aa";
    let current: ManagedAuthSessionSetProjection = { ...projection(true), slots };
    let answerAfterMs = 0;
    const read = async () => {
      if (answerAfterMs) await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
      return current;
    };
    const begun: string[] = [];
    const chosen: string[] = [];
    const unused = async () => {
      throw new Error("not used");
    };
    const client: BrowserAccountsClientLike = {
      getSessionSet: read,
      reconcileSessionSetAuthority: read,
      bootstrapSessionSet: async () => current,
      beginLoginTransaction: async (request) => {
        begun.push(request.kind);
        return {
          id: transactionId,
          kind: request.kind,
          state: "pending",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          returnIntent: null,
        } as never;
      },
      completeEmailPasswordTransaction: unused,
      cancelLoginTransaction: async () => current,
      selectLoginSlot: async (request) => {
        chosen.push(request.slotId);
        current = { ...current, selectedSlotId: request.slotId, generation: "9", actorEpoch: "9" };
        return current;
      },
      logoutLoginSlot: unused,
      logoutSessionSet: unused,
      resolveDeepLink: async () => ({ kind: "unavailable" }),
    };
    let noticeFromAnotherTab: () => Promise<unknown> = unused;
    function NoticeFromAnotherTab() {
      noticeFromAnotherTab = useBrowserAccounts().invalidateActor;
      return null;
    }
    function Page() {
      const { email, switchAccount } = useNativeSignInContext()!;
      return <button onClick={switchAccount}>Not {email}</button>;
    }
    const popup = {
      closed: false,
      close() {},
      focus() {},
      postMessage() {},
      location: { replace() {} },
    };
    const open = spyOn(window, "open").mockImplementation(() => popup as unknown as Window);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <BrowserAccountsProvider
          client={client}
          broadcastChannelName={null}
          onActorTransition={async () => undefined}
        >
          <NoticeFromAnotherTab />
          <BrowserAccountsLoadingGate>
            <BrowserAccountsNativeSignInProvider
              value={{
                client: {} as NativeSignInContextValue["client"],
                email: "beta@example.test",
              }}
            >
              <Page />
            </BrowserAccountsNativeSignInProvider>
          </BrowserAccountsLoadingGate>
        </BrowserAccountsProvider>,
      ),
    );
    await flush();
    return {
      container,
      begun,
      chosen,
      open,
      added,
      async click(text: string) {
        const button = [...container.querySelectorAll("button")].find((candidate) =>
          candidate.textContent?.includes(text),
        );
        await act(async () => button!.click());
        await flush();
      },
      async finish(type: "complete" | "cancel", notice?: "before" | "after") {
        if (notice === "after") answerAfterMs = 5;
        if (type === "complete") {
          current = {
            ...current,
            generation: "4",
            slots: [
              ...slots.filter((slot) => slot.id !== added),
              {
                id: added,
                displayName: "Account Gamma",
                verifiedClaim: { kind: "email", value: "gamma@example.test" },
                state: "active",
              },
            ],
          };
        }
        const event = new MessageEvent("message", {
          data: { type: `opengeni-account-auth-${type}`, transactionId },
          origin: window.location.origin,
        });
        Object.defineProperty(event, "source", { value: popup });
        await act(async () => {
          if (notice === "before") void noticeFromAnotherTab();
          window.dispatchEvent(event);
          if (notice === "after") {
            // The page is reading the accounts, first to finish the sign-in and then to choose.
            await new Promise((resolve) => setTimeout(resolve, 7));
            void noticeFromAnotherTab();
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        });
        await flush();
        await flush();
      },
      async close() {
        await act(async () => root.unmount());
        container.remove();
        open.mockRestore();
      },
    };
  }

  test("an approval page changes to the account added in the window, without signing out", async () => {
    const page = await approvalPage(projection(true).slots);
    try {
      await page.click("Not beta@example.test");
      expect(page.open).toHaveBeenCalledTimes(1);
      expect(page.begun).toEqual(["add"]);
      expect(page.container.textContent).toBe("Not beta@example.test");
      await page.finish("complete");
      expect(page.chosen).toEqual([page.added]);
    } finally {
      await page.close();
    }
  });

  test("the added account is used when another tab's notice arrives before the window's", async () => {
    const page = await approvalPage(projection(true).slots);
    try {
      await page.click("Not beta@example.test");
      await page.finish("complete", "before");
      expect(page.chosen).toEqual([page.added]);
    } finally {
      await page.close();
    }
  });

  test("the added account is used when another tab's notice arrives while it is chosen", async () => {
    const page = await approvalPage(projection(true).slots);
    try {
      await page.click("Not beta@example.test");
      await page.finish("complete", "after");
      expect(page.chosen).toEqual([page.added]);
      expect(page.container.textContent).toBe("Not beta@example.test");
    } finally {
      await page.close();
    }
  });

  test("closing the window keeps the approval page on the same account", async () => {
    const page = await approvalPage(projection(true).slots);
    try {
      await page.click("Not beta@example.test");
      await page.finish("cancel");
      expect(page.chosen).toEqual([]);
      expect(page.container.textContent).toBe("Not beta@example.test");
    } finally {
      await page.close();
    }
  });

  test("an approval page lists the other accounts this browser already holds", async () => {
    const other = {
      ...projection(true).slots[0]!,
      id: "00000000-0000-4000-8000-000000000002",
      displayName: "Account Gamma",
    };
    const page = await approvalPage([...projection(true).slots, other]);
    try {
      await page.click("Not beta@example.test");
      expect(page.open).not.toHaveBeenCalled();
      expect(page.container.textContent).toContain("Account Gamma");
      expect(page.container.textContent).not.toContain("Account Beta");
      await page.click("Back");
      expect(page.container.textContent).toBe("Not beta@example.test");
      await page.click("Not beta@example.test");
      await page.click("Account Gamma");
      expect(page.chosen).toEqual([other.id]);
      expect(page.container.textContent).toBe("Not beta@example.test");
    } finally {
      await page.close();
    }
  });

  test("an account that has to sign in again is used once it has", async () => {
    const other = {
      ...projection(true).slots[0]!,
      id: "00000000-0000-4000-8000-000000000002",
      displayName: "Account Gamma",
      state: "reauth_required" as const,
    };
    const page = await approvalPage([...projection(true).slots, other]);
    try {
      await page.click("Not beta@example.test");
      await page.click("Account Gamma");
      expect(page.begun).toEqual(["reauth"]);
      await page.finish("complete");
      expect(page.chosen).toEqual([other.id]);
    } finally {
      await page.close();
    }
  });
});
