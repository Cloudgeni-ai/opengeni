import { CreditCardIcon, Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../../ui/button";
import { isPermissionDenied, userErrorText } from "../../ui/api-error";
import {
  recheckCardStatuses,
  startCardVerification,
  useCardVerificationStatus,
  type CardContinueTarget,
  type CardVerificationClient,
} from "../lib/card-verification";
import { usePage, type PageHost } from "../lib/navigation";
import { toast } from "../lib/toast";

// A page that opens checkout beside itself (an embed, such as the Excel pane)
// never sees it return: the card page opens in the person's browser, names no
// return page, and so ends on the console's Billing page, which confirms the
// card and says how it went. Nothing is kept that would continue a chat. The
// page rechecks the card status instead, at once when the person comes back
// to it and at a slowing pace meanwhile, until no Add a card button asks for
// a card any more or the wait has lasted BESIDE_CHECKOUT_WAIT_MS.
export const BESIDE_CHECKOUT_WAIT_MS = 30 * 60_000;
const BESIDE_RECHECK_FIRST_MS = 3_000;
const BESIDE_RECHECK_SLOWEST_MS = 15_000;
let besideCheckout: { until: number; delay: number; timer: number } | null = null;
// The latest press that opens checkout beside the page: only its checkout opens.
let latestBesidePress: string | null = null;
// Add a card buttons on the page whose organization still asks for a card.
let askingButtons = 0;

function recheckBesideCheckout(): void {
  const waiting = besideCheckout;
  if (!waiting) return;
  window.clearTimeout(waiting.timer);
  if (askingButtons === 0 || Date.now() >= waiting.until) {
    besideCheckout = null;
    window.removeEventListener("focus", recheckBesideCheckout);
    document.removeEventListener("visibilitychange", recheckBesideCheckout);
    return;
  }
  // A hidden page waits for the person to come back to it.
  if (document.visibilityState !== "hidden") recheckCardStatuses();
  waiting.timer = window.setTimeout(recheckBesideCheckout, waiting.delay);
  waiting.delay = Math.min(BESIDE_RECHECK_SLOWEST_MS, waiting.delay * 1.5);
}

function awaitBesideCheckout(): void {
  if (besideCheckout) window.clearTimeout(besideCheckout.timer);
  else {
    window.addEventListener("focus", recheckBesideCheckout);
    document.addEventListener("visibilitychange", recheckBesideCheckout);
  }
  besideCheckout = {
    until: Date.now() + BESIDE_CHECKOUT_WAIT_MS,
    delay: BESIDE_RECHECK_FIRST_MS,
    timer: window.setTimeout(recheckBesideCheckout, BESIDE_RECHECK_FIRST_MS),
  };
}

async function openCardCheckoutBeside(
  client: CardVerificationClient,
  accountId: string,
  page: Pick<PageHost, "assign">,
): Promise<void> {
  const press = crypto.randomUUID();
  latestBesidePress = press;
  try {
    const { url } = await client.createBillingCardVerificationSession({
      accountId,
      idempotencyKey: press,
    });
    if (latestBesidePress !== press) return;
    page.assign(url);
    awaitBesideCheckout();
  } catch (error) {
    // A press a later one took over reports nothing.
    if (latestBesidePress === press) throw error;
  }
}

/** The one action for a missing card: Stripe Checkout in setup mode, no
 * charge. Only the organization's owner adds its card. */
export function AddCardButton(props: {
  client: CardVerificationClient | null | undefined;
  accountId: string | null | undefined;
  variant?: "default" | "outline";
  /** The chat that asked for the card, and how it continues once this checkout returns verified. */
  continues?: CardContinueTarget | undefined;
}) {
  const client = props.client;
  // The page as this part of the screen sees it: a chat open beside another
  // returns from checkout to its own address.
  const page = usePage();
  const [busy, setBusy] = useState(false);
  // Shared with everything else on the page that shows this organization's
  // card status. Refused for permission (a member without billing access):
  // only the owner adds the card. Any other failure is unknown: offer the
  // button; setup refuses a non-owner with a reason.
  const {
    status,
    error: unread,
    settled: known,
  } = useCardVerificationStatus(client, props.accountId);
  const canVerify = status ? status.canVerify : !isPermissionDenied(unread);
  // While this button's organization asks for a card, a checkout opened
  // beside the page keeps being looked for.
  const asks = !(status && (status.verified || !status.required));
  useEffect(() => {
    if (!asks) return;
    askingButtons += 1;
    return () => {
      askingButtons -= 1;
    };
  }, [asks]);
  if (!client || !props.accountId || (known && !canVerify)) {
    return <span className="text-sm text-fg-muted">Ask the organization owner to add a card.</span>;
  }
  const accountId = props.accountId;
  return (
    <Button
      type="button"
      size="sm"
      variant={props.variant ?? "default"}
      disabled={busy || !known}
      onClick={() => {
        setBusy(true);
        (page.opensBeside
          ? openCardCheckoutBeside(client, accountId, page).then(() => false)
          : startCardVerification(client, accountId, { continues: props.continues, page })
        ).then(
          (opening) => {
            // A later press took over, or checkout opened beside the page:
            // this button is ready again.
            if (!opening) setBusy(false);
          },
          (error: unknown) => {
            setBusy(false);
            toast.error("Couldn't add a card", { description: userErrorText(error) });
          },
        );
      }}
    >
      {busy ? (
        <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
      ) : (
        <CreditCardIcon className="size-4" aria-hidden="true" />
      )}
      Add a card
    </Button>
  );
}
