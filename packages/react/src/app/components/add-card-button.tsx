import { CreditCardIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../ui/button";
import { isPermissionDenied, userErrorText } from "../../ui/api-error";
import {
  readCardStatus,
  shownCardStatusQueries,
  startCardVerification,
  useCardVerificationStatus,
  type CardContinueTarget,
  type CardVerificationClient,
} from "../lib/card-verification";
import { usePage, type PageHost } from "../lib/navigation";
import { toast } from "../lib/toast";
import { StableLabel } from "./stable-label";

// A page that opens checkout beside itself (an embed, such as the Excel pane)
// never sees it return: the card page opens in the person's browser, names no
// return page, and so ends on the console's Billing page, which confirms the
// card and says how it went. Nothing is kept that would continue a chat. The
// page watches that organization's card status instead: it reads it again at
// once when the person comes back and at a slowing pace meanwhile, until a
// shown status says the card is there or BESIDE_CHECKOUT_WAIT_MS has passed.
// While nothing shows that status (another chat is open) nothing is read, and
// the watch goes on when its prompt is shown again.
export const BESIDE_CHECKOUT_WAIT_MS = 30 * 60_000;
const BESIDE_RECHECK_FIRST_MS = 3_000;
const BESIDE_RECHECK_SLOWEST_MS = 15_000;
/** Until when each organization's checkout opened beside the page is watched. */
const besideCheckouts = new Map<string, number>();
let besideRecheck: { delay: number; timer: number } | null = null;
// The latest press that opens checkout beside the page: only its checkout opens.
let latestBesidePress: string | null = null;

/**
 * Reads an organization's shown status again, whatever its age, unless a
 * read is on its way. True once a shown status says no card is needed any
 * more, not even the organization's own; nothing is read while nothing shows it.
 */
function recheckCardStatus(accountId: string): boolean {
  let settled = false;
  for (const query of [...shownCardStatusQueries]) {
    if (query.accountId !== accountId) continue;
    const status = query.read.status;
    if (status && (status.verified || (!status.required && !status.ownCardMissing))) settled = true;
    else if (!query.reading) readCardStatus(query);
  }
  return settled;
}

function recheckBesideCheckouts(): void {
  const waiting = besideRecheck;
  if (!waiting) return;
  window.clearTimeout(waiting.timer);
  // A hidden page waits for the person to come back to it.
  const look = document.visibilityState !== "hidden";
  for (const [accountId, until] of [...besideCheckouts]) {
    if (Date.now() >= until || (look && recheckCardStatus(accountId))) {
      besideCheckouts.delete(accountId);
    }
  }
  if (besideCheckouts.size === 0) {
    besideRecheck = null;
    window.removeEventListener("focus", recheckBesideCheckouts);
    document.removeEventListener("visibilitychange", recheckBesideCheckouts);
    return;
  }
  waiting.timer = window.setTimeout(recheckBesideCheckouts, waiting.delay);
  waiting.delay = Math.min(BESIDE_RECHECK_SLOWEST_MS, waiting.delay * 1.5);
}

function awaitBesideCheckout(accountId: string): void {
  besideCheckouts.set(accountId, Date.now() + BESIDE_CHECKOUT_WAIT_MS);
  if (besideRecheck) window.clearTimeout(besideRecheck.timer);
  else {
    window.addEventListener("focus", recheckBesideCheckouts);
    document.addEventListener("visibilitychange", recheckBesideCheckouts);
  }
  besideRecheck = {
    delay: BESIDE_RECHECK_FIRST_MS,
    timer: window.setTimeout(recheckBesideCheckouts, BESIDE_RECHECK_FIRST_MS),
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
    awaitBesideCheckout(accountId);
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
  if (!client || !props.accountId || (known && !canVerify)) {
    return (
      <span className="text-sm text-og-fg-muted">Ask the organization owner to add a card.</span>
    );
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
        <Loader2Icon className="size-4 animate-og-tw-spin" aria-hidden="true" />
      ) : (
        <CreditCardIcon className="size-4" aria-hidden="true" />
      )}
      <StableLabel>Add a card</StableLabel>
    </Button>
  );
}
