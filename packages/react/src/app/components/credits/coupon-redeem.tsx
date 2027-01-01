import type { BillingCheckoutStatus } from "@opengeni/sdk";
import { notifyCreditBalanceChanged } from "../../lib/credit-balance-events";
import { ArrowUpRightIcon, Loader2Icon, TicketIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { userErrorTextWithoutReference } from "../../../ui/api-error";
import {
  openCheckoutTab,
  startCreditCheckout,
  waitForCheckoutCredits,
  type CreditCheckoutClient,
} from "../../lib/credit-checkout";
import { usePage } from "../../lib/navigation";
import { StableLabel } from "../stable-label";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "waiting"; checkoutSessionId: string; url: string }
  | { kind: "failed"; message: string };

/**
 * "Have a code?": the person types a code, Stripe Checkout opens in a
 * new tab with the code already applied (a fixed-amount code buys exactly its
 * amount, so a $100 code is $100 of credits for $0), and this page waits for
 * the credits to land before `onGranted` celebrates them. When the browser
 * blocks the tab, checkout takes over the page and organization billing
 * celebrates on return instead.
 */
type CouponRedeemProps = {
  client?: CreditCheckoutClient | undefined;
  accountId: string;
  /** Where a same-tab checkout returns (that workspace's organization billing). */
  workspaceId: string;
  onGranted: (status: BillingCheckoutStatus) => void;
  defaultOpen?: boolean | undefined;
  disabled?: boolean | undefined;
  /** "inline": just the field and Redeem, for a settings row; the label is for screen readers. */
  variant?: "stacked" | "inline" | undefined;
};

export function CouponRedeem(props: CouponRedeemProps) {
  return <CouponRedeemForm key={JSON.stringify([props.accountId, props.workspaceId])} {...props} />;
}

function CouponRedeemForm({
  client,
  accountId,
  workspaceId,
  onGranted,
  defaultOpen = false,
  disabled = false,
  variant = "stacked",
}: CouponRedeemProps) {
  const page = usePage();
  const inline = variant === "inline";
  const stayOpen = defaultOpen || inline;
  const [open, setOpen] = useState(defaultOpen || variant === "inline");
  const [code, setCode] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const previousPhase = useRef(phase.kind);
  const checkoutRequest = useRef<AbortController | null>(null);
  useEffect(() => () => checkoutRequest.current?.abort(), []);
  useEffect(() => {
    if (phase.kind === "failed" || (phase.kind === "idle" && previousPhase.current === "waiting"))
      inputRef.current?.focus();
    previousPhase.current = phase.kind;
  }, [phase.kind]);
  const onGrantedRef = useRef(onGranted);
  onGrantedRef.current = onGranted;

  useEffect(() => {
    if (phase.kind !== "waiting" || !client) return;
    const controller = new AbortController();
    void waitForCheckoutCredits(client, {
      accountId,
      checkoutSessionId: phase.checkoutSessionId,
      signal: controller.signal,
    }).then(
      (status) => {
        if (controller.signal.aborted) return;
        if (status.credit.state === "granted") {
          setPhase({ kind: "idle" });
          setCode("");
          setOpen(stayOpen);
          notifyCreditBalanceChanged(accountId);
          onGrantedRef.current(status);
        } else {
          setPhase({
            kind: "failed",
            message: "That checkout expired before it finished. Try the code again.",
          });
        }
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [accountId, client, phase, stayOpen]);

  async function redeem(): Promise<void> {
    const promotionCode = code.trim();
    if (!client || !promotionCode || disabled || checkoutRequest.current) return;
    const controller = new AbortController();
    checkoutRequest.current = controller;
    const tab = openCheckoutTab(page);
    setPhase({ kind: "starting" });
    try {
      const session = await startCreditCheckout(client, {
        accountId,
        workspaceId,
        promotionCode,
        tab,
        signal: controller.signal,
        origin: page.origin(),
        navigate: page.assign,
        navigateOpensBeside: page.opensBeside,
      });
      if (session.inNewTab)
        setPhase({
          kind: "waiting",
          checkoutSessionId: session.checkoutSessionId,
          url: session.url,
        });
    } catch (error) {
      if (!controller.signal.aborted)
        setPhase({ kind: "failed", message: userErrorTextWithoutReference(error) });
    } finally {
      if (checkoutRequest.current === controller) checkoutRequest.current = null;
    }
  }

  if (!open) {
    return (
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto min-h-8 px-0 text-og-fg-muted pointer-coarse:min-h-11"
        disabled={disabled || !client}
        onClick={() => setOpen(true)}
      >
        <TicketIcon className="size-3.5" />
        Have a code?
      </Button>
    );
  }

  if (phase.kind === "waiting") {
    return (
      <div role="status" className="grid gap-2 text-left">
        <p className="flex items-start gap-2 text-sm text-og-fg">
          <Loader2Icon className="mt-0.5 size-4 shrink-0 animate-og-tw-spin text-og-fg-muted" />
          <span>Finish in Stripe to add your credits.</span>
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" asChild>
            <a href={phase.url} target="_blank" rel="noopener noreferrer">
              Open checkout again
              <ArrowUpRightIcon className="size-3.5" />
            </a>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setPhase({ kind: "idle" })}
          >
            Use another code
          </Button>
        </div>
      </div>
    );
  }

  const busy = phase.kind === "starting";
  return (
    <form
      className="min-w-0 grid gap-2 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        void redeem();
      }}
    >
      <label htmlFor={inputId} className={inline ? "sr-only" : "text-sm font-medium text-og-fg"}>
        Promo code
      </label>
      <div className="flex gap-2">
        <Input
          id={inputId}
          ref={inputRef}
          value={code}
          disabled={busy || disabled}
          onChange={(event) => {
            setCode(event.target.value);
            if (phase.kind === "failed") setPhase({ kind: "idle" });
          }}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={64}
          className="min-w-0 flex-1 uppercase placeholder:normal-case pointer-coarse:h-11"
          placeholder="Enter your code"
          aria-invalid={phase.kind === "failed" || undefined}
          aria-describedby={`${inputId}-help`}
          autoFocus={!defaultOpen && !inline}
        />
        <Button
          type="submit"
          variant="outline"
          className="shrink-0 pointer-coarse:h-11"
          disabled={disabled || busy || !client || !code.trim()}
        >
          {busy ? <Loader2Icon className="size-4 animate-og-tw-spin" /> : null}
          <StableLabel>Redeem</StableLabel>
          <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <p
        id={`${inputId}-help`}
        hidden={inline && phase.kind !== "failed"}
        role={phase.kind === "failed" ? "alert" : undefined}
        className={`text-xs leading-[18px] ${phase.kind === "failed" ? "text-og-danger" : "text-og-fg-muted"}`}
      >
        {phase.kind === "failed" ? phase.message : "Opens Stripe to confirm your code."}
      </p>
    </form>
  );
}
