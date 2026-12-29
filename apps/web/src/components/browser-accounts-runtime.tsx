import {
  BrowserAccountsProvider,
  useBrowserAccountTransitionBlocker,
  useBrowserAccounts,
  type BrowserAccountTransition,
} from "@opengeni/react/accounts";
import type { ChatClient } from "@opengeni/sdk";
import type { ClientModel } from "@opengeni/sdk";
import { createBrowserAccountsClient } from "@opengeni/sdk/accounts";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { Loader2Icon, UserRoundPlusIcon } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";

import {
  apiBaseUrl,
  managedActorMutationBusySnapshot,
  subscribeManagedActorInvalidation,
  subscribeManagedActorMutationBusy,
} from "@/api";
import { Button } from "@opengeni/react/ui/button";
import { LoadingPanel, ProblemPanel } from "@opengeni/react/app/components/common";
import type { OnboardingDestination } from "@/components/onboarding/developer-setup-step";
import { OrganizationOnboardingPanel } from "@/components/organization-onboarding-panel";
import { useBrowserAccountPopup } from "@/components/use-browser-account-popup";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { managedAuthModeFromSearch } from "@/lib/managed-auth-url";
import { NativeSignInProvider, type NativeSignInContextValue } from "@/lib/native-sign-in-context";
import { recordingOwnerForSignOut } from "@/lib/sign-out-recordings";
import { prepareRecordingsForSignOut } from "@opengeni/react/meetings-recorder";
import {
  browserAccountBridgeBlockersSnapshot,
  installBrowserAccountBridgeOperations,
  subscribeBrowserAccountBridgeBlockers,
} from "@opengeni/react/app/lib/browser-account-bridge";
import {
  clearOrganizationInvitationContinuation,
  type OrganizationInvitationContinuation,
} from "@/lib/organization-invitation-continuation";

export type BrowserAccountsRuntimeProps = {
  bootstrapLegacySession: boolean;
  onActorTransition: (transition: BrowserAccountTransition) => Promise<void>;
  mutationBusy: boolean;
  children?: ReactNode;
};

export function BrowserAccountsRuntime({
  bootstrapLegacySession,
  onActorTransition,
  mutationBusy,
  children,
}: BrowserAccountsRuntimeProps) {
  const client = useMemo(() => createBrowserAccountsClient({ baseUrl: apiBaseUrl }), []);
  return (
    <BrowserAccountsProvider
      client={client}
      bootstrapLegacySession={bootstrapLegacySession}
      onActorTransition={onActorTransition}
    >
      <RootMutationBlocker busy={mutationBusy} />
      <ExternalActorInvalidation />
      <BrowserAccountBridge />
      {children}
    </BrowserAccountsProvider>
  );
}

function BrowserAccountBridge() {
  const accounts = useBrowserAccounts();
  const registerTransitionBlocker = accounts.registerTransitionBlocker;
  const resolveDeepLink = accounts.resolveDeepLink;
  const selectSlot = accounts.selectSlot;
  const blockers = useSyncExternalStore(
    subscribeBrowserAccountBridgeBlockers,
    browserAccountBridgeBlockersSnapshot,
    browserAccountBridgeBlockersSnapshot,
  );
  useEffect(() => {
    const unregister = blockers.map(({ id, inspect }) => registerTransitionBlocker(id, inspect));
    return () => {
      for (const release of unregister) release();
    };
  }, [blockers, registerTransitionBlocker]);
  useEffect(
    () =>
      installBrowserAccountBridgeOperations({
        resolveDeepLink,
        selectSlot,
      }),
    [resolveDeepLink, selectSlot],
  );
  return null;
}

function RootMutationBlocker({ busy }: { busy: boolean }) {
  const transportMutationBusy = useSyncExternalStore(
    subscribeManagedActorMutationBusy,
    managedActorMutationBusySnapshot,
    managedActorMutationBusySnapshot,
  );
  useBrowserAccountTransitionBlocker("root-mutation", () =>
    busy || transportMutationBusy
      ? {
          id: "root-mutation",
          label: "An account-scoped operation is still running",
          detail: "Wait for it to finish before changing accounts.",
        }
      : null,
  );
  return null;
}

function ExternalActorInvalidation() {
  const accounts = useBrowserAccounts();
  const invalidateActor = accounts.invalidateActor;
  useEffect(
    () =>
      subscribeManagedActorInvalidation(() => {
        void invalidateActor().catch(() => undefined);
      }),
    [invalidateActor],
  );
  return null;
}

export function BrowserAccountsSignedOutPanel(props: {
  presentation?: "card" | "embedded";
  emptySetRegistrationPanel?: ReactNode;
  invitation?: OrganizationInvitationContinuation | null;
  /** The page query string; `?mode=signup` opens account creation when it is offered. */
  search?: string;
  /** Changing from the account in use on a page that stays open: only the others are listed. */
  change?: {
    authenticate: (kind: "add" | "reauth", slotId?: string) => void;
    onBack: () => void;
  };
}) {
  const Heading = props.presentation === "embedded" ? "h2" : "h1";
  const accounts = useBrowserAccounts();
  const popup = useBrowserAccountPopup();
  const [registrationOpen, setRegistrationOpen] = useState(
    () => props.search !== undefined && managedAuthModeFromSearch(props.search) === "signup",
  );
  const [invitationDismissed, setInvitationDismissed] = useState(false);
  const busy = accounts.phase === "committing" || accounts.phase === "loading";
  const selectedSlotId = accounts.projection?.selectedSlotId;
  const slots = (accounts.projection?.slots ?? []).filter(
    (slot) => !props.change || slot.id !== selectedSlotId,
  );
  const invitation = invitationDismissed ? null : (props.invitation ?? null);
  const invitedSlot = invitation
    ? (slots.find(
        (slot) =>
          normalizeEmail(slot.verifiedClaim.value) === normalizeEmail(invitation.targetEmail),
      ) ?? null)
    : null;
  const visibleSlots = invitation ? (invitedSlot ? [invitedSlot] : []) : slots;

  function authenticate(kind: "add" | "reauth", slotId?: string) {
    if (props.change) {
      props.change.authenticate(kind, slotId);
      return;
    }
    popup.open(() => (kind === "add" ? accounts.beginAdd() : accounts.beginReauth(slotId!)), {
      onError: (error) =>
        toast.error("Couldn't start account authentication", {
          description: userErrorText(error),
        }),
    });
  }

  function select(slotId: string) {
    void accounts.selectSlot(slotId).catch((error) => {
      toast.error("Couldn't select that account", { description: userErrorText(error) });
    });
  }

  function dismissInvitation() {
    clearOrganizationInvitationContinuation();
    setInvitationDismissed(true);
  }

  return (
    <section
      className={
        props.presentation === "embedded"
          ? "w-full"
          : "og-page-glow flex flex-1 items-center justify-center px-4"
      }
    >
      <div
        className={
          props.presentation === "embedded"
            ? "w-full"
            : "w-full max-w-sm rounded-xl border border-border bg-surface p-6 forced-colors:border-[CanvasText]"
        }
      >
        <div className="mb-4 flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-brand-strong/20 text-brand forced-colors:border forced-colors:border-[CanvasText]">
            <UserRoundPlusIcon className="size-5" />
          </span>
          <div>
            <Heading className="text-base font-semibold">
              {invitation
                ? "Continue your invitation"
                : slots.length > 0
                  ? "Choose an account"
                  : "Sign in to Opengeni"}
            </Heading>
            {props.change ? null : (
              <p className="mt-1 text-sm text-fg-subtle">
                {invitation
                  ? `Use the account for ${invitation.targetEmail} to continue joining ${invitation.organizationName}.`
                  : slots.length > 0
                    ? "No browser account is active. Choose one explicitly before Opengeni loads account data."
                    : "Authentication opens in an isolated window so an existing account is never replaced implicitly."}
              </p>
            )}
          </div>
        </div>
        {accounts.phase === "recoverable_error" ? (
          <p role="alert" className="mb-3 text-sm text-status-failed">
            The account request did not finish. Try again.
          </p>
        ) : null}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {visibleSlots.map((slot) =>
            slot.state === "active" ? (
              <Button
                key={slot.id}
                type="button"
                variant="secondary"
                className="min-h-11 h-auto w-full justify-start py-2 text-left"
                disabled={busy}
                aria-label={`Continue as ${slot.displayName}`}
                onClick={() => select(slot.id)}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{slot.displayName}</span>
                  <span className="block truncate text-xs font-normal text-fg-subtle">
                    {slot.verifiedClaim.value}
                  </span>
                </span>
              </Button>
            ) : (
              <Button
                key={slot.id}
                type="button"
                variant="secondary"
                className="min-h-11 h-auto w-full justify-start py-2 text-left"
                disabled={busy}
                aria-label={`Re-authenticate ${slot.displayName}`}
                onClick={() => authenticate("reauth", slot.id)}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{slot.displayName}</span>
                  <span className="block truncate text-xs font-normal text-fg-subtle">
                    Re-authentication required
                  </span>
                </span>
              </Button>
            ),
          )}
          {!invitation || !invitedSlot ? (
            <Button
              type="button"
              className="min-h-11 w-full"
              variant={!invitation && slots.length > 0 ? "outline" : "default"}
              disabled={busy}
              onClick={() => authenticate("add")}
            >
              {busy ? (
                <Loader2Icon className="size-4 animate-spin motion-reduce:animate-none" />
              ) : null}
              {invitation
                ? `Sign in as ${invitation.targetEmail}`
                : slots.length > 0
                  ? "Use another account"
                  : "Continue with email"}
            </Button>
          ) : null}
          {invitation ? (
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={busy}
              onClick={dismissInvitation}
            >
              Continue without this invitation
            </Button>
          ) : null}
          {props.change ? (
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={busy}
              onClick={props.change.onBack}
            >
              Back
            </Button>
          ) : null}
          {!invitation && slots.length === 0 && props.emptySetRegistrationPanel ? (
            <div className="mt-2 border-t border-border pt-4">
              {registrationOpen ? (
                <>
                  {props.emptySetRegistrationPanel}
                  <Button
                    type="button"
                    variant="ghost"
                    className="mt-2 w-full"
                    disabled={busy}
                    onClick={() => setRegistrationOpen(false)}
                  >
                    Back to sign in
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full"
                  disabled={busy}
                  onClick={() => setRegistrationOpen(true)}
                >
                  Create an account
                </Button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/**
 * The approval pages where the browser can hold several accounts: change to another one instead of
 * signing out. Adding an account doesn't select it, so the page does once the window is done.
 */
export function BrowserAccountsNativeSignInProvider({
  value,
  children,
}: {
  value: Omit<NativeSignInContextValue, "switchAccount">;
  children: ReactNode;
}) {
  const accounts = useBrowserAccounts();
  const { projection, refresh, selectSlot } = accounts;
  const popup = useBrowserAccountPopup();
  // The account in use when the list was opened; choosing another one closes the list.
  const [choosingFrom, setChoosingFrom] = useState<string | null>(null);

  function authenticate(kind: "add" | "reauth", slotId?: string) {
    const usableBefore = new Set(
      projection?.slots.filter((slot) => slot.state === "active").map((slot) => slot.id),
    );
    popup.open(() => (kind === "add" ? accounts.beginAdd() : accounts.beginReauth(slotId!)), {
      onSettled: () =>
        void switchToAdded(usableBefore).catch((error) =>
          toast.error("Couldn't switch accounts", { description: userErrorText(error) }),
        ),
    });
  }

  // Reading the accounts hides this page for a moment, so nothing here may rely on its state.
  async function switchToAdded(usableBefore: ReadonlySet<string>) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const latest = await refresh();
      const added = latest?.slots.find(
        (slot) => slot.state === "active" && !usableBefore.has(slot.id),
      );
      if (latest && (!added || added.id === latest.selectedSlotId)) return;
      if (added && (await selectSlot(added.id))) return;
      // Another tab's notice took over; let it finish.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  function switchAccount() {
    const selected = projection?.selectedSlotId ?? null;
    if (projection?.slots.some((slot) => slot.id !== selected)) setChoosingFrom(selected);
    else authenticate("add");
  }

  if (choosingFrom && choosingFrom === projection?.selectedSlotId) {
    return (
      <BrowserAccountsSignedOutPanel
        change={{ authenticate, onBack: () => setChoosingFrom(null) }}
      />
    );
  }
  return (
    <NativeSignInProvider value={{ ...value, switchAccount }}>{children}</NativeSignInProvider>
  );
}

export function BrowserAccountsOrganizationOnboardingPanel(props: {
  client: ChatClient<OpenGeniBrowserClient>;
  billingMode?: "disabled" | "stripe";
  codexEnabled?: boolean;
  supergrokEnabled?: boolean;
  modelDefaults?: { defaultModel: string; models: readonly ClientModel[] } | null;
  activeEmail: string | null;
  activeName?: string | null;
  invitation: OrganizationInvitationContinuation | null;
  onComplete: (destination?: OnboardingDestination) => void;
}) {
  const accounts = useBrowserAccounts();
  const popup = useBrowserAccountPopup();

  function authenticate(kind: "add" | "reauth", slotId?: string) {
    popup.open(() => (kind === "add" ? accounts.beginAdd() : accounts.beginReauth(slotId!)), {
      onError: (error) =>
        toast.error("Couldn't start account authentication", {
          description: userErrorText(error),
        }),
    });
  }

  function useInvitedAccount(targetEmail: string) {
    const targetSlot = accounts.projection?.slots.find(
      (slot) => normalizeEmail(slot.verifiedClaim.value) === normalizeEmail(targetEmail),
    );
    if (!targetSlot) {
      authenticate("add");
      return;
    }
    if (targetSlot.state === "reauth_required") {
      authenticate("reauth", targetSlot.id);
      return;
    }
    void accounts
      .selectSlot(targetSlot.id)
      .catch((error) =>
        toast.error("Couldn't switch accounts", { description: userErrorText(error) }),
      );
  }

  async function signOutSelectedAccount(): Promise<void> {
    const projection = accounts.projection;
    const selectedSlotId = projection?.selectedSlotId;
    if (!selectedSlotId) return;
    const replacement =
      projection.slots.find((slot) => slot.id !== selectedSlotId && slot.state === "active")?.id ??
      null;
    if (
      !(await prepareRecordingsForSignOut(recordingOwnerForSignOut(projection, selectedSlotId)))
    ) {
      return;
    }
    await accounts.logoutSlot(selectedSlotId, replacement);
  }

  return (
    <OrganizationOnboardingPanel
      client={props.client}
      billingMode={props.billingMode}
      codexEnabled={props.codexEnabled}
      supergrokEnabled={props.supergrokEnabled}
      modelDefaults={props.modelDefaults ?? null}
      activeEmail={props.activeEmail}
      activeName={props.activeName ?? null}
      invitation={props.invitation}
      onUseInvitedAccount={useInvitedAccount}
      onUseAnotherAccount={() => authenticate("add")}
      onSignOut={signOutSelectedAccount}
      onComplete={props.onComplete}
    />
  );
}

export function BrowserAccountsLoadingGate({ children }: { children?: ReactNode }) {
  const accounts = useBrowserAccounts();
  if (accounts.phase === "recoverable_error") {
    return (
      <ProblemPanel
        title="Browser accounts unavailable"
        description="Opengeni couldn't verify the active browser account. No tenant data was shown."
        action={
          <Button
            type="button"
            variant="outline"
            onClick={() => void accounts.refresh().catch(() => undefined)}
          >
            Try again
          </Button>
        }
      />
    );
  }
  if (accounts.phase === "loading" || accounts.projection === null) {
    return <LoadingPanel />;
  }
  return children;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}
