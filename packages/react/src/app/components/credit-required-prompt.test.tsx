import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createContext, useContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BillingPlanBalance } from "@opengeni/sdk";
import { PurchasePresentationProvider } from "../lib/purchase-presentation";
import { translateLikeAPageTranslator } from "../../../test/translate-like-a-page-translator";

type TestBillingSummary = {
  mode: "stripe" | "disabled";
  balance: { balanceMicros: number; plan?: BillingPlanBalance | undefined };
};

const getBilling = mock(
  async (_options?: { accountId?: string | undefined }): Promise<TestBillingSummary> => ({
    mode: "stripe",
    balance: { balanceMicros: 0 },
  }),
);
const createBillingCheckout = mock(async () => ({ url: "https://checkout.test" }));
const client = { getBilling, createBillingCheckout };
// What the page did, in order: the draft saved, then the checkout opened.
const pageSteps: string[] = [];

mock.module("../lib/navigation", () => ({
  usePage: () => ({
    origin: () => window.location.origin,
    href: () => window.location.href,
    assign: (url: string) => void pageSteps.push(`assign ${url}`),
  }),
  Link: ({
    children,
    to,
    params,
    search,
  }: {
    children: ReactNode;
    to: string;
    params: { workspaceId: string };
    search: { section: string; workspace?: string | undefined };
  }) => (
    <a
      href={`${to.replace("$workspaceId", params.workspaceId)}?section=${search.section}${
        search.workspace ? `&workspace=${search.workspace}` : ""
      }`}
    >
      {children}
    </a>
  ),
}));

// Complete: bun shares module mocks across the test files of one process.
const MockAppContext = createContext<unknown>(null);
// A stable Provider value; tests swap its client.
const providedContext: { client: unknown } = { client };
mock.module("../app-context", () => ({
  AppContext: MockAppContext,
  useAppContext: () => useContext(MockAppContext) ?? { client },
  useOptionalAppContext: () => useContext(MockAppContext),
}));

mock.module("../../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children, className }: { children: ReactNode; className?: string }) => (
    <p data-description className={className}>
      {children}
    </p>
  ),
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const { CreditRequiredPrompt, CreditRequiredPromptView, EmptyCreditsNotice } =
  await import("./credit-required-prompt");
const { CardRequiredDialog } = await import("./add-card-dialog");

beforeAll(() => {
  try {
    GlobalRegistrator.register();
  } catch {
    // Another web test in this process already installed Happy DOM.
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  providedContext.client = client;
  document.body.replaceChildren();
  getBilling.mockClear();
  getBilling.mockImplementation(async () => ({
    mode: "stripe" as const,
    balance: { balanceMicros: 0 },
  }));
  createBillingCheckout.mockClear();
});

// Something outside React, such as a page translator, can replace a button's
// bare label text. React then inserted the spinner before the detached text
// and the page crashed with insertBefore NotFoundError. These tests simulate
// that change; each label sits in its own element so the icon swap still works.
describe("translated credit and card buttons", () => {
  type PromptClient = Parameters<typeof CreditRequiredPromptView>[0]["client"];
  const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

  async function mount(element: ReactNode) {
    pageSteps.length = 0;
    const errors: unknown[] = [];
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container, {
      onUncaughtError: (error) => errors.push(error),
      onCaughtError: (error) => errors.push(error),
    });
    await act(async () => root!.render(element));
    await settle();
    const button = (name: string) =>
      [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === name)!;
    return {
      container,
      errors,
      button,
      expectButton(name: string, busy: boolean) {
        expect(errors).toEqual([]);
        const found = button(name);
        expect(found).toBeDefined();
        expect(found.disabled).toBe(busy);
        expect(found.querySelectorAll("svg")).toHaveLength(1);
        expect(found.firstElementChild!.classList.contains("animate-og-tw-spin")).toBe(busy);
        return found;
      },
    };
  }

  /** Each call waits for the test to answer it. */
  function answered() {
    const calls: { resolve: (value: { url: string }) => void; reject: (e: Error) => void }[] = [];
    return {
      calls,
      request: () =>
        new Promise<{ url: string }>((resolve, reject) => calls.push({ resolve, reject })),
    };
  }

  /** Fails once, so the icon comes back, then goes on to checkout. */
  async function pressTwice(
    view: Awaited<ReturnType<typeof mount>>,
    name: string,
    calls: ReturnType<typeof answered>["calls"],
  ) {
    translateLikeAPageTranslator(view.expectButton(name, false));
    await act(async () => view.button(name).click());
    view.expectButton(name, true);
    await act(async () => calls[0]!.reject(new Error("Unavailable")));
    view.expectButton(name, false);
    await act(async () => view.button(name).click());
    view.expectButton(name, true);
    expect(pageSteps).toEqual([]);
    await act(async () => calls[1]!.resolve({ url: "https://checkout.test" }));
    view.expectButton(name, true);
    expect(pageSteps).toEqual(["assign https://checkout.test"]);
  }

  const cardClient = (request: () => Promise<{ url: string }>) =>
    ({
      ...client,
      getBillingCardVerification: async () => ({
        accountId: "account-a",
        card: null,
        required: true,
        verified: false,
        canVerify: true,
      }),
      createBillingCardVerificationSession: request,
    }) as unknown as PromptClient;

  test("Add a card in the empty-credits notice", async () => {
    const { calls, request } = answered();
    providedContext.client = cardClient(request);
    const view = await mount(
      <MockAppContext.Provider value={providedContext}>
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
        />
      </MockAppContext.Provider>,
    );
    await pressTwice(view, "Add a card", calls);
  });

  test("Add a card in the credit prompt", async () => {
    const { calls, request } = answered();
    const view = await mount(
      <CreditRequiredPromptView
        client={cardClient(request)}
        open
        workspaceId="workspace-a"
        accountId="account-a"
        canBuyCredits
        onOpenChange={() => undefined}
      />,
    );
    await pressTwice(view, "Add a card", calls);
  });

  test("Add a card in the card prompt", async () => {
    const { calls, request } = answered();
    const view = await mount(
      <CardRequiredDialog
        client={cardClient(request)}
        accountId="account-a"
        onClose={() => undefined}
      />,
    );
    await pressTwice(view, "Add a card", calls);
  });

  for (const [purpose, name] of [
    ["required", "Add credits"],
    ["topup", "Continue to Stripe"],
  ] as const) {
    test(`${name} in the credit prompt`, async () => {
      const { calls, request } = answered();
      const view = await mount(
        <CreditRequiredPromptView
          client={{ ...client, createBillingCheckout: request } as unknown as PromptClient}
          purpose={purpose}
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      );
      await pressTwice(view, name, calls);
    });
  }

  test("the provider account link becomes View upgrade options once plans load", async () => {
    const plan: BillingPlanBalance = {
      key: "free",
      label: "Free",
      status: "active",
      creditGrantedMicros: 0,
      creditRemainingMicros: 0,
      periodResetAt: null,
      seatsUsed: 1,
      seatLimit: 5,
      cancelAtPeriodEnd: false,
    };
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0, plan } });
    let loaded!: (catalog: unknown) => void;
    const view = await mount(
      <CreditRequiredPromptView
        client={
          {
            ...client,
            getBillingSubscriptionPlans: () => new Promise((resolve) => (loaded = resolve)),
          } as unknown as PromptClient
        }
        open
        workspaceId="workspace-a"
        accountId="account-a"
        canBuyCredits
        onOpenChange={() => undefined}
      />,
    );
    const link = () => view.container.querySelector("a")!;
    expect(link().textContent).toBe("Use your own provider account");
    translateLikeAPageTranslator(link());
    await act(async () =>
      loaded({
        accountId: "account-a",
        revision: 1,
        plan,
        plans: [
          {
            key: "pro",
            label: "Pro",
            monthlyPriceMicros: 20_000_000,
            monthlyCreditMicros: 200_000_000,
            seatLimit: 10,
            freeCredit: false,
            stripePriceId: "price_pro",
            selfService: true,
          },
        ],
      }),
    );
    expect(view.errors).toEqual([]);
    // The translator's text goes with the old label, so the new one stands alone.
    expect(link().textContent).toBe("View upgrade options");
    expect(link().querySelectorAll("svg")).toHaveLength(1);
  });
});

describe("credit required prompt", () => {
  test("iOS presentation keeps an empty-balance explanation but no card, top-up or promo actions", async () => {
    const getBillingCardVerification = mock(async () => ({
      required: true,
      verified: false,
      canVerify: true,
    }));
    const custom = { ...client, getBillingCardVerification } as unknown as Parameters<
      typeof CreditRequiredPromptView
    >[0]["client"];
    providedContext.client = custom;
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <PurchasePresentationProvider showPurchasePrompts={false}>
          <MockAppContext.Provider value={providedContext}>
            <EmptyCreditsNotice
              workspaceId="workspace-a"
              accountId="account-a"
              canBuyCredits
              canReadBilling
            />
            <CreditRequiredPromptView
              client={custom}
              open
              workspaceId="workspace-a"
              accountId="account-a"
              canBuyCredits
              onOpenChange={() => {}}
            />
          </MockAppContext.Provider>
        </PurchasePresentationProvider>,
      ),
    );
    expect(container.textContent).toContain("No credits left");
    expect(container.textContent).toContain("Couldn’t start the request");
    expect(container.textContent).toContain("Use your own provider account");
    expect(container.textContent).not.toMatch(/add a card|add credits|have a code|stripe/i);
    expect(getBillingCardVerification).not.toHaveBeenCalled();
    expect(createBillingCheckout).not.toHaveBeenCalled();
  });

  test("a Free organization without a verified card is offered Add a card for its Free credit", async () => {
    const plan: BillingPlanBalance = {
      key: "free",
      label: "Free",
      status: "active",
      creditGrantedMicros: 0,
      creditRemainingMicros: 0,
      periodResetAt: null,
      seatsUsed: 1,
      seatLimit: 5,
      cancelAtPeriodEnd: false,
    };
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0, plan } });
    const card = { required: true, verified: false, canVerify: true };
    const getBillingCardVerification = mock(async () => ({
      accountId: "account-a",
      card: null,
      ...card,
    }));
    const custom = {
      ...client,
      getBillingSubscriptionPlans: async () => ({ plan, plans: [] }),
      getBillingCardVerification,
    } as unknown as Parameters<typeof CreditRequiredPromptView>[0]["client"];
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = async () =>
      act(async () =>
        root!.render(
          <CreditRequiredPromptView
            client={custom}
            open
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits
            onOpenChange={() => {}}
          />,
        ),
      );
    await render();
    expect(getBillingCardVerification).toHaveBeenCalledWith({ accountId: "account-a" });
    expect(container.textContent).toContain("Add a card so this organization can get Free credit.");
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain(
      "Add a card",
    );
    // Verified (or not gated): no card offer.
    await act(async () => root!.unmount());
    card.verified = true;
    root = createRoot(container);
    await render();
    expect(container.textContent).not.toContain("Add a card");
  });

  test("a new organization not yet enrolled in Free is offered Add a card too", async () => {
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0 } });
    const getBillingCardVerification = mock(async () => ({
      accountId: "account-a",
      card: null,
      required: true,
      verified: false,
      canVerify: true,
    }));
    const custom = { ...client, getBillingCardVerification } as unknown as Parameters<
      typeof CreditRequiredPromptView
    >[0]["client"];
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <CreditRequiredPromptView
          client={custom}
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => {}}
        />,
      ),
    );
    expect(container.textContent).toContain("Add a card so this organization can get Free credit.");
  });

  test("the empty-credits notice offers Add a card to an unverified Free owner", async () => {
    const card = { required: true, verified: false, canVerify: true };
    const getBillingCardVerification = mock(async () => ({
      accountId: "account-a",
      card: null,
      ...card,
    }));
    providedContext.client = { ...client, getBillingCardVerification };
    const container = document.createElement("div");
    document.body.append(container);
    const render = async () => {
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <MockAppContext.Provider value={providedContext}>
            <EmptyCreditsNotice
              workspaceId="workspace-a"
              accountId="account-a"
              canBuyCredits
              canReadBilling
            />
          </MockAppContext.Provider>,
        ),
      );
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    };
    await render();
    expect(getBillingCardVerification).toHaveBeenCalledWith({ accountId: "account-a" });
    expect(container.textContent).toContain("Add a card for Free credit");
    expect(container.textContent).not.toContain("Add credits");
    expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain(
      "Add a card",
    );
    // Someone who can't add the card (not the owner) keeps the credit notice.
    await act(async () => root!.unmount());
    card.canVerify = false;
    await render();
    expect(container.textContent).toContain("Add credits to start chatting");
    expect(container.textContent).not.toContain("Add a card");
    providedContext.client = client;
  });

  test("an enrolled Free account offers plans while a disabled catalog preserves the legacy action", async () => {
    const plan: BillingPlanBalance = {
      key: "free",
      label: "Free",
      status: "active",
      creditGrantedMicros: 10_000_000,
      creditRemainingMicros: 0,
      periodResetAt: null,
      seatsUsed: 1,
      seatLimit: 5,
      cancelAtPeriodEnd: false,
    };
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0, plan } });
    const getBillingSubscriptionPlans = mock(async () => ({
      accountId: "account-a",
      revision: 1,
      plan,
      plans: [
        {
          key: "pro",
          label: "Pro",
          monthlyPriceMicros: 20_000_000,
          monthlyCreditMicros: 200_000_000,
          seatLimit: 10,
          freeCredit: false,
          stripePriceId: "price_pro",
          selfService: true,
        },
      ],
    }));
    const custom = { ...client, getBillingSubscriptionPlans } as unknown as Parameters<
      typeof CreditRequiredPromptView
    >[0]["client"];
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = async (open: boolean) =>
      act(async () =>
        root!.render(
          <CreditRequiredPromptView
            client={custom}
            open={open}
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits
            onOpenChange={() => undefined}
          />,
        ),
      );
    await render(true);
    expect(container.textContent).toContain("View upgrade options");
    expect(container.textContent).toContain("Add credits");
    expect(
      container.querySelector('a[href="/workspaces/workspace-a/organization?section=billing"]'),
    ).not.toBeNull();
    await render(false);
    getBillingSubscriptionPlans.mockImplementation(async () => {
      throw Object.assign(new Error("disabled"), { status: 404 });
    });
    await render(true);
    expect(container.textContent).not.toContain("View upgrade options");
    expect(container.textContent).toContain("Use your own provider account");
  });

  test("own-key and API refusals offer their one fix, never another model or own key", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = async (
      refusalCode:
        | "byok_upgrade_required"
        | "subscription_upgrade_required"
        | "byok_paid_credit_required"
        | "api_credits_required",
      billingClient: object = client,
    ) =>
      act(async () =>
        root!.render(
          <CreditRequiredPromptView
            client={billingClient as never}
            open
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits
            refusalCode={refusalCode}
            onOpenChange={() => undefined}
          />,
        ),
      );
    await render("byok_upgrade_required");
    expect(container.querySelector("h2")!.textContent).toBe("Upgrade to Pro to use your own key");
    expect([...container.querySelectorAll("a, button")].map((node) => node.textContent)).toEqual([
      "Upgrade to Pro",
    ]);
    await render("subscription_upgrade_required");
    expect(container.querySelector("h2")!.textContent).toBe(
      "Upgrade to Pro to use your own subscription",
    );
    expect([...container.querySelectorAll("a, button")].map((node) => node.textContent)).toEqual([
      "Upgrade to Pro",
    ]);
    await render("byok_paid_credit_required");
    expect(container.querySelector("h2")!.textContent).toBe("Add credits to use your own key");
    expect(container.textContent).not.toContain("Use your own provider account");
    expect(container.textContent).not.toContain("choose another model");
    // Without checkout here, Billing is still the one fix, not a dead end.
    await render("api_credits_required", {
      getBilling: mock(async () => ({ mode: "disabled" as const })),
      createBillingCheckout,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector("h2")!.textContent).toBe(
      "API usage uses credits, not your plan credit",
    );
    expect([...container.querySelectorAll("a, button")].map((node) => node.textContent)).toEqual([
      "Add credits",
    ]);
    // The (visually hidden) description matches what is on screen.
    expect(container.textContent).toContain("Add credits on Billing.");
    expect(container.textContent).not.toContain("Stripe Checkout");
  });

  test("an own-key refusal offers no coupon, and a member is told who can fix it once", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = async (
      refusalCode: "byok_paid_credit_required" | "api_credits_required",
      canBuyCredits = true,
    ) => {
      await act(async () =>
        root!.render(
          <CreditRequiredPromptView
            client={client as never}
            open
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits={canBuyCredits}
            refusalCode={refusalCode}
            onOpenChange={() => undefined}
          />,
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    // Add credits beside an own-key refusal opens the top-up with no coupon either.
    await act(async () =>
      root!.render(
        <CreditRequiredPromptView
          client={client as never}
          purpose="topup"
          refusalCode="byok_paid_credit_required"
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Add Opengeni credits");
    expect(container.textContent).not.toContain("coupon");
    expect(container.textContent).not.toContain("Have a code?");
    // A coupon's credit can't pay the own-key fee: checkout is the one fix.
    await render("byok_paid_credit_required");
    expect(container.textContent).toContain("Choose an amount and pay in Stripe Checkout.");
    expect(container.textContent).not.toContain("Have a code?");
    // A coupon's unscoped credit does pay for API use.
    await render("api_credits_required");
    expect(container.textContent).toContain("Have a code?");
    await render("byok_paid_credit_required", false);
    expect(container.textContent!.split("Ask an organization owner to add credits.").length).toBe(
      2,
    );
    // Shown once, and visibly: the description is the dialog's only body text.
    const description = container.querySelector<HTMLElement>("[data-description]")!;
    expect(description.textContent).toBe("Ask an organization owner to add credits.");
    expect(description.className ?? "").not.toContain("sr-only");
    expect(container.querySelectorAll("a, button")).toHaveLength(0);
  });

  test("the notice follows selected-model funding rather than the total credit balance", async () => {
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 100_000_000 } });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = async (creditFunding: "unavailable" | "promotional" | "general") =>
      act(async () =>
        root!.render(
          <EmptyCreditsNotice
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits
            canReadBilling
            creditFunding={creditFunding}
          />,
        ),
      );
    await render("unavailable");
    // Credit is left, only not for this model: say that, never "you don't have any".
    expect(container.textContent).toContain("This model can't use the Opengeni credits you have");
    expect(container.textContent).not.toContain("you don't have any");
    await render("promotional");
    expect(container.textContent).toBe("");
    await render("general");
    expect(container.textContent).toBe("");
  });

  test("usable free credits do not show a warning when general charges made the total negative", async () => {
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: -1_000_000 } });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
          creditFunding="promotional"
        />,
      ),
    );
    expect(container.textContent).toBe("");
  });
  test("create-session dialog names buy credits and connect a model", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <CreditRequiredPrompt
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(container.textContent).toContain("Add Opengeni credits to continue");
    expect(container.textContent).toContain("Add credits");
    expect(container.textContent).toContain("Use your own provider account");
    expect(
      container.querySelector(
        'a[href="/workspaces/workspace-a/organization?section=models&workspace=workspace-a"]',
      ),
    ).not.toBeNull();
  });

  test("workspace top-up accepts a $10 gift package and returns to the page it started on", async () => {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      "https://app.example.test/workspaces/workspace-a/sessions?draft=1#composer",
    );
    createBillingCheckout.mockImplementationOnce(async () => {
      throw new Error("checkout test");
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <CreditRequiredPromptView
          client={client as never}
          purpose="topup"
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      ),
    );
    expect(container.textContent).toContain("Add Opengeni credits");
    expect(container.textContent).toContain("Have a code?");
    expect(container.textContent).not.toContain("Use your own provider account");
    const preset = container.querySelector<HTMLSelectElement>("#credit-preset")!;
    await act(async () => {
      preset.value = "10.00";
      preset.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const checkout = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Continue to Stripe",
    )!;
    await act(async () => checkout.click());
    expect(createBillingCheckout).toHaveBeenCalledWith({
      amountUsd: 10,
      accountId: "account-a",
      successUrl:
        "https://app.example.test/workspaces/workspace-a/sessions?draft=1&checkoutReturn=success&checkoutAccount=account-a&checkoutSession={CHECKOUT_SESSION_ID}",
      cancelUrl:
        "https://app.example.test/workspaces/workspace-a/sessions?draft=1&checkoutReturn=cancelled&checkoutAccount=account-a",
    });
  });

  test("the draft is saved before the page leaves for checkout, and a failed save doesn't block it", async () => {
    for (const saves of [true, false]) {
      pageSteps.length = 0;
      const beforeLeave = mock(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        pageSteps.push("draft saved");
        if (!saves) throw new Error("conflict");
      });
      const container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
      await act(async () =>
        root!.render(
          <CreditRequiredPromptView
            client={client as never}
            purpose="topup"
            open
            workspaceId="workspace-a"
            accountId="account-a"
            canBuyCredits
            onOpenChange={() => undefined}
            beforeLeave={beforeLeave}
          />,
        ),
      );
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      await act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "Continue to Stripe")!
          .click(),
      );
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 20)));
      expect(beforeLeave).toHaveBeenCalledTimes(1);
      expect(pageSteps).toEqual(["draft saved", "assign https://checkout.test"]);
      await act(async () => root!.unmount());
      root = undefined;
      container.remove();
    }
  });

  test("empty-credits notice appears only when the organization balance is empty", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain("Add credits to start chatting");
    expect(container.textContent).toContain("you don't have any right now");
    // Without an in-page prompt, Add credits opens billing.
    expect(
      [...container.querySelectorAll("a")].some(
        (node) =>
          node.textContent?.includes("Add credits") &&
          node.getAttribute("href") === "/workspaces/workspace-a/organization?section=billing",
      ),
    ).toBeTrue();
    expect(container.textContent).toContain("Use your own provider account");
    expect(
      container.querySelector(
        'a[href="/workspaces/workspace-a/organization?section=models&workspace=workspace-a"]',
      ),
    ).not.toBeNull();
    const connect = [...container.querySelectorAll("a")].find((node) =>
      node.textContent?.includes("Use your own provider account"),
    );
    expect(connect?.closest(".min-w-0")).not.toBeNull();

    await act(async () => root!.unmount());
    getBilling.mockResolvedValueOnce({
      mode: "stripe",
      balance: { balanceMicros: 1 },
    });
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).not.toContain("Add credits to start chatting");
  });

  test("negative balance uses honest funding copy without claiming this is the first chat", async () => {
    getBilling.mockImplementation(async () => ({
      mode: "stripe",
      balance: { balanceMicros: -2_000_000 },
    }));
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain("you don't have any right now");
    expect(container.textContent).not.toContain("first chat");
  });

  test("Add credits opens the page's own prompt when one is given", async () => {
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0 } });
    const onAddCredits = mock(() => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
          creditFunding="unavailable"
          onAddCredits={onAddCredits}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    const add = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Add credits",
    );
    expect(add).toBeDefined();
    expect(
      container.querySelector('a[href="/workspaces/workspace-a/organization?section=billing"]'),
    ).toBeNull();
    await act(async () => add!.click());
    expect(onAddCredits).toHaveBeenCalledTimes(1);
  });

  test("without billing permission it says who can add credits", async () => {
    getBilling.mockResolvedValue({ mode: "stripe", balance: { balanceMicros: 0 } });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits={false}
          canReadBilling
          creditFunding="unavailable"
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain("No credits left");
    expect(container.textContent).toContain("Ask an organization owner");
    expect(container.textContent).not.toContain("Add credits");
  });

  test("disabled billing never shows an empty-credits notice", async () => {
    getBilling.mockResolvedValue({ mode: "disabled", balance: { balanceMicros: 0 } });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toBe("");
  });

  test("empty-credits notice does not probe billing without read permission", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          canReadBilling={false}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(getBilling).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Add credits to start chatting");
  });

  test("hides purchase actions when billing is disabled", async () => {
    getBilling.mockResolvedValue({ mode: "disabled", balance: { balanceMicros: 0 } });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <CreditRequiredPrompt
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(
      [...container.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Add credits",
      ),
    ).toBeFalse();
  });

  test("rejects checkout amounts with sub-cent precision", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <CreditRequiredPromptView
          client={client as never}
          open
          workspaceId="workspace-a"
          accountId="account-a"
          canBuyCredits
          onOpenChange={() => undefined}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    const preset = container.querySelector<HTMLSelectElement>("#credit-preset")!;
    await act(async () => {
      preset.value = "custom";
      preset.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom credit amount in USD"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "5.001",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const buy = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Add credits",
    )!;
    expect(buy.disabled).toBeTrue();
    expect(createBillingCheckout).not.toHaveBeenCalled();
  });

  test("clears an empty notice while a new account balance is loading", async () => {
    let resolveSecond!: (value: TestBillingSummary) => void;
    getBilling.mockImplementation(async (options?: { accountId?: string | undefined }) => {
      const accountId = options?.accountId;
      if (accountId === "account-a") {
        return { mode: "stripe" as const, balance: { balanceMicros: 0 } };
      }
      return await new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (accountId: string) =>
      root!.render(
        <EmptyCreditsNotice
          workspaceId="workspace-a"
          accountId={accountId}
          canBuyCredits
          canReadBilling
        />,
      );
    await act(async () => render("account-a"));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.textContent).toContain("Add credits to start chatting");
    await act(async () => render("account-b"));
    expect(container.textContent).not.toContain("Add credits to start chatting");
    await act(async () => resolveSecond({ mode: "stripe", balance: { balanceMicros: 1 } }));
  });
});
