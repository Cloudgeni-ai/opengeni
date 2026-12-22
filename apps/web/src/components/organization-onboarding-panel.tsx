import {
  Building2Icon,
  CheckIcon,
  CircleAlertIcon,
  LockKeyholeIcon,
  Loader2Icon,
  LogOutIcon,
  MailIcon,
  RefreshCwIcon,
} from "lucide-react";
import type { ChatClient } from "@opengeni/sdk";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";
import type { ClientModel } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";

import {
  AuthApiError,
  changeSignupUseCase,
  completeSelfServiceOrganizationSetup,
  getSelfServiceOrganizationOnboardingStatus,
  type SelfServiceOrganizationOnboardingState,
} from "@/api";
import {
  ModelAccessOnboardingPanel,
  type IncludedOnboardingModel,
} from "@/components/model-access-onboarding";
import {
  DeveloperSetupStep,
  type OnboardingDestination,
} from "@/components/onboarding/developer-setup-step";
import { FirstAgentStep, type FirstAgentChoice } from "@/components/onboarding/first-agent-step";
import { OnboardingUseCaseStep } from "@/components/onboarding/use-case-step";
import { applyPersonaSidebar } from "@/components/onboarding/persona-sidebar";
import { Button } from "@opengeni/react/ui/button";
import { TechnicalDetails } from "@opengeni/react/ui/error-message";
import { Input } from "@opengeni/react/ui/input";
import { Label } from "@opengeni/react/ui/label";
import {
  apiErrorTechnicalFacts,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { includedDefaultModel } from "@opengeni/react/app/lib/model-access-onboarding";
import { onboardingJourney, useOnboardingStep } from "@/lib/onboarding-analytics";
import {
  storeOnboardingUseCase,
  storedOnboardingUseCase,
  type OnboardingUseCase,
} from "@opengeni/react/app/lib/onboarding-use-case";
import {
  loadModelAccessOnboarding,
  type StartingCreditsOnboarding,
} from "@/lib/onboarding-starting-credits";
import {
  clearOrganizationInvitationContinuation,
  storeOrganizationInvitationContinuation,
  type OrganizationInvitationContinuation,
} from "@/lib/organization-invitation-continuation";
import type { OrganizationInvitation } from "@opengeni/react/app/types";
import {
  clearPendingDeveloperSetup,
  rememberPendingDeveloperSetup,
} from "@/lib/pending-developer-setup";
import { rememberSignupUseCase } from "@opengeni/react/app/lib/signup-starter-set";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { personalOrganizationName } from "@/lib/personal-organization-name";

/**
 * The per-network limit on new organizations explains what to do instead
 * (try later or ask for an invitation), so show the server's sentence.
 * Every other failure becomes the usual advice.
 */
export function organizationSetupErrorText(error: unknown): string {
  if (
    error instanceof AuthApiError &&
    error.code === "organization_setup_rate_limited" &&
    error.message
  ) {
    return error.message;
  }
  return userErrorText(error);
}

export function OrganizationOnboardingPanel({
  onComplete,
  client,
  billingMode = "disabled",
  codexEnabled = false,
  supergrokEnabled = false,
  includedModel,
  startingCredits,
  modelDefaults = null,
  previewState,
  activeEmail = null,
  activeName = null,
  invitation = null,
  onUseInvitedAccount,
  onSignOut,
  onUseAnotherAccount,
  initialUseCase,
}: {
  /** Leaves onboarding; a destination opens that chat instead of the home page. */
  onComplete: (destination?: OnboardingDestination) => void;
  client?: ChatClient<OpenGeniBrowserClient>;
  billingMode?: "disabled" | "stripe";
  codexEnabled?: boolean;
  supergrokEnabled?: boolean;
  includedModel?: IncludedOnboardingModel | null;
  /**
   * Credits the organization already holds; read from the new workspace's
   * catalog and balance when not given.
   */
  startingCredits?: StartingCreditsOnboarding | null;
  /** Client-config model defaults; the included model is derived from them when not given. */
  modelDefaults?: { defaultModel: string; models: readonly ClientModel[] } | null;
  previewState?: SelfServiceOrganizationOnboardingState;
  activeEmail?: string | null;
  /** The signed-in person's name; an individual's organization is named after them. */
  activeName?: string | null;
  invitation?: OrganizationInvitationContinuation | null;
  onUseInvitedAccount?: (targetEmail: string) => void;
  /** Leaves onboarding for the signed-out page, so the person can pick another account. */
  onSignOut?: () => Promise<void> | void;
  /** Adds or selects a different browser account without signing this one out. */
  onUseAnotherAccount?: () => void;
  /**
   * Skip the "How do you want to use Opengeni?" question with this answer
   * (previews and embedders). Omitted asks it before the organization name.
   */
  initialUseCase?: OnboardingUseCase;
}) {
  const [state, setState] = useState<SelfServiceOrganizationOnboardingState | null>(
    previewState ?? null,
  );
  const [statusError, setStatusError] = useState<{ error: unknown } | null>(null);
  const [statusRequest, setStatusRequest] = useState(0);
  const [organizationName, setOrganizationName] = useState("");
  const [busy, setBusy] = useState(false);
  // Someone using Opengeni on their own ("Get help with everyday things" or
  // "Run agents in the cloud") is not asked to invent an organization: one
  // named after them is created right away. The name form shows only for the
  // developer path, or if that fails.
  const personalSetupStarted = useRef(false);
  const [personalSetupFailed, setPersonalSetupFailed] = useState(false);
  // Named automatically, so the model step says what it's called and offers
  // a way back to the first question.
  const [personalOrganization, setPersonalOrganization] = useState(false);
  const [invitations, setInvitations] = useState<OrganizationInvitation[]>([]);
  const [invitationLoading, setInvitationLoading] = useState(false);
  const [invitationError, setInvitationError] = useState<string | null>(null);
  const [invitationResolution, setInvitationResolution] = useState<
    "matched" | "wrong_account" | "unavailable" | null
  >(null);
  const [acceptingInvitationId, setAcceptingInvitationId] = useState<string | null>(null);
  const [createdSetup, setCreatedSetup] = useState<{
    organizationId: string;
    personalWorkspaceId: string;
  } | null>(null);
  const [useCase, setUseCaseState] = useState<OnboardingUseCase | null>(
    () => initialUseCase ?? (previewState ? null : storedOnboardingUseCase()),
  );
  const { simplified, setSimplified } = useSimplifiedInterface();
  // Whether this browser arrived in the simplified interface, before any answer
  // here changed it: that, not the answer, decides whether to offer the
  // developer path.
  const [arrivedSimplified] = useState(simplified);
  const setUseCase = (choice: OnboardingUseCase | null) => {
    if (!previewState) storeOnboardingUseCase(choice);
    setUseCaseState(choice);
  };
  // "For everything else" gets the simplified interface; "For engineering" the
  // full console with its guided setups. Either can be switched back from the
  // account menu. It applies at once, so the next steps already fit (one
  // credits model), and never from the preview page.
  const applyInterfaceFor = (choice: OnboardingUseCase) => {
    if (previewState) return;
    if (choice === "everyday") setSimplified(true);
    else if (simplified) setSimplified(false);
  };
  // A changed answer after the organization exists is saved on the server; the
  // app's first load after onboarding waits for it so the new chat follows it.
  const useCaseChange = useRef<Promise<unknown> | null>(null);
  const finishOnboarding = (destination?: OnboardingDestination) => {
    const pending = useCaseChange.current;
    if (!pending) {
      onComplete(destination);
      return;
    }
    void pending.finally(() => onComplete(destination));
  };
  // "Add AI agents to my product" continues past the model step to developer
  // setup.
  const [modelStepDone, setModelStepDone] = useState(false);
  // "For engineering" is asked first, optionally, what its first agent should
  // do (null until answered; a null key is Skip). The model step then opens
  // that agent's guided setup.
  const [firstAgent, setFirstAgent] = useState<{
    templateKey: FirstAgentChoice["templateKey"] | null;
  } | null>(null);
  const operationId = useRef(crypto.randomUUID());
  const invitationOperationIds = useRef(new Map<string, string>());
  // An explicit `includedModel` or `startingCredits` (previews, embedders) is
  // authoritative. The client-config candidate is only a hint until the new
  // Personal workspace's catalog confirms that model is selectable there, and
  // on a deployment that bills credits the same catalog read tells whether new
  // chats already default to a credits model the organization can pay for.
  const includedCandidate =
    includedModel !== undefined
      ? null
      : modelDefaults
        ? includedDefaultModel({ ...modelDefaults, billingMode })
        : null;
  const checkStartingCredits = billingMode === "stripe" && startingCredits === undefined;
  const liveCheckKey =
    includedCandidate || checkStartingCredits
      ? JSON.stringify({ includedCandidate, checkStartingCredits })
      : null;
  const [liveModelAccess, setLiveModelAccess] = useState<{
    key: string;
    workspaceId: string;
    includedModel: IncludedOnboardingModel | null;
    startingCredits: StartingCreditsOnboarding | null;
  } | null>(null);
  // Consent-gated onboarding journey; the model step reports itself.
  useOnboardingStep(
    state === null || state === "unavailable" || createdSetup
      ? null
      : state === "invitation_pending" || invitation
        ? "invitation"
        : useCase === null
          ? "use_case"
          : "organization_name",
    undefined,
    !previewState,
  );
  const confirmingOrganizationId = createdSetup?.organizationId ?? null;
  const confirmingWorkspaceId = createdSetup?.personalWorkspaceId ?? null;

  useEffect(() => {
    if (previewState) return;
    if (createdSetup) return;
    let active = true;
    setStatusError(null);
    void getSelfServiceOrganizationOnboardingStatus()
      .then((result) => {
        if (!active) return;
        if (result.state === "complete") {
          onComplete();
          return;
        }
        setState(result.state);
      })
      .catch((error) => {
        if (!active) return;
        setStatusError({ error });
      });
    return () => {
      active = false;
    };
  }, [createdSetup, previewState, onComplete, statusRequest]);

  useEffect(() => {
    if (!liveCheckKey || !confirmingOrganizationId || !confirmingWorkspaceId || modelStepDone)
      return;
    const unconfirmed = { includedModel: null, startingCredits: null };
    if (!client) {
      setLiveModelAccess({ key: liveCheckKey, workspaceId: confirmingWorkspaceId, ...unconfirmed });
      return;
    }
    let active = true;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const check = JSON.parse(liveCheckKey) as {
      includedCandidate: IncludedOnboardingModel | null;
      checkStartingCredits: boolean;
    };
    const refresh = () => {
      void loadModelAccessOnboarding(client, {
        organizationId: confirmingOrganizationId,
        workspaceId: confirmingWorkspaceId,
        billingMode: check.checkStartingCredits ? "stripe" : "disabled",
        includedCandidate: check.includedCandidate,
      })
        // Unverifiable is not included: fall back to the ordinary choice screen.
        .catch(() => unconfirmed)
        .then((result) => {
          if (!active) return;
          setLiveModelAccess({ key: liveCheckKey, workspaceId: confirmingWorkspaceId, ...result });
          // Monthly Free funding is asynchronous. Re-read both the catalog and
          // balance: the default model can change when maintenance issues it.
          // Never infer funds from eligibility or an unreadable balance.
          if (check.checkStartingCredits && !result.startingCredits?.balance) {
            refreshTimer = setTimeout(refresh, 15_000);
          }
        });
    };
    refresh();
    return () => {
      active = false;
      clearTimeout(refreshTimer);
    };
  }, [client, confirmingOrganizationId, confirmingWorkspaceId, liveCheckKey, modelStepDone]);

  useEffect(() => {
    if ((state !== "invitation_pending" && !invitation) || !client) return;
    let active = true;
    setInvitationLoading(true);
    setInvitationError(null);
    setInvitationResolution(null);
    void listAllOrganizationInvitations(client)
      .then((listedInvitations) => {
        if (!active) return;
        const pendingInvitations = listedInvitations.filter(
          (listedInvitation) => listedInvitation.status === "pending",
        );
        if (!invitation) {
          setInvitations(pendingInvitations);
          return;
        }
        const matchingInvitation = pendingInvitations.find(
          (listedInvitation) =>
            listedInvitation.organizationId === invitation.organizationId &&
            normalizeEmail(listedInvitation.targetEmail) === normalizeEmail(invitation.targetEmail),
        );
        const resolution = matchingInvitation
          ? "matched"
          : activeEmail && normalizeEmail(activeEmail) !== normalizeEmail(invitation.targetEmail)
            ? "wrong_account"
            : "unavailable";
        setInvitations(matchingInvitation ? [matchingInvitation] : []);
        setInvitationResolution(resolution);
        if (resolution !== "wrong_account") clearOrganizationInvitationContinuation();
      })
      .catch((error) => {
        if (!active) return;
        setInvitationError(userErrorText(error));
      })
      .finally(() => {
        if (active) setInvitationLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeEmail, client, invitation, state]);

  async function acceptInvitation(selectedInvitation: OrganizationInvitation) {
    if (!client || acceptingInvitationId) return;
    const acceptedOperationId =
      invitationOperationIds.current.get(selectedInvitation.id) ?? crypto.randomUUID();
    invitationOperationIds.current.set(selectedInvitation.id, acceptedOperationId);
    setAcceptingInvitationId(selectedInvitation.id);
    setInvitationError(null);
    try {
      await client.acceptOrganizationInvitation(selectedInvitation.id, {
        expectedRevision: selectedInvitation.revision,
        operationId: acceptedOperationId,
      });
      invitationOperationIds.current.delete(selectedInvitation.id);
      clearOrganizationInvitationContinuation();
      onboardingJourney().completed("invitation", "joined");
      onComplete();
    } catch (error) {
      setInvitationError(userErrorText(error));
    } finally {
      setAcceptingInvitationId(null);
    }
  }

  /** Creates the organization; true once it exists. */
  async function submit(name: string = organizationName): Promise<boolean> {
    const normalizedName = name.trim();
    if (!normalizedName) {
      toast.error("Enter your organization name");
      return false;
    }
    setBusy(true);
    try {
      if (!previewState) {
        const created = await completeSelfServiceOrganizationSetup({
          organizationName: normalizedName,
          operationId: operationId.current,
          ...(useCase ? { useCase } : {}),
        });
        onboardingJourney().completed("organization_name", "created");
        // Durable from here on (signup use case + pending developer setup).
        storeOnboardingUseCase(null);
        // The new-chat page leads with suggestions for the answer.
        if (useCase && activeEmail) {
          rememberSignupUseCase({
            account: activeEmail,
            organizationId: created.organizationId,
            useCase,
          });
        }
        if (useCase === "embed" && activeEmail) {
          rememberPendingDeveloperSetup({
            account: activeEmail,
            organizationId: created.organizationId,
            organizationName: normalizedName,
          });
        }
        // The answer fills the person's own sidebar once (never the workspace
        // default). A failure only means no suggestions there.
        if (client && useCase) {
          void applyPersonaSidebar(
            client,
            created.personalWorkspaceId,
            useCase,
            window.location.origin,
          ).catch(() => undefined);
        }
        setCreatedSetup({
          organizationId: created.organizationId,
          personalWorkspaceId: created.personalWorkspaceId,
        });
        return true;
      }
      setCreatedSetup({
        organizationId: "preview-organization",
        personalWorkspaceId: "preview-workspace",
      });
      return true;
    } catch (error) {
      toast.error("Couldn't set up the organization", {
        description: organizationSetupErrorText(error),
      });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const personalSetup =
    state === "required" &&
    (useCase === "everyday" || useCase === "cloud") &&
    !invitation &&
    !createdSetup &&
    !personalSetupFailed;
  useEffect(() => {
    if (!personalSetup || personalSetupStarted.current) return;
    personalSetupStarted.current = true;
    const name = personalOrganizationName(activeName, activeEmail);
    setOrganizationName(name);
    void submit(name).then((created) => {
      if (created) setPersonalOrganization(true);
      else setPersonalSetupFailed(true);
    });
    // `submit` reads only this render's values; it runs once per sign-in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personalSetup]);

  const frame = (content: ReactNode) => (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <OnboardingAccountHeader
        email={activeEmail}
        onSignOut={onSignOut}
        onUseAnotherAccount={onUseAnotherAccount}
      />
      {content}
    </div>
  );

  if (state === null && statusError) {
    return frame(
      <section className="og-page-glow flex flex-1 items-center justify-center px-4">
        <div
          role="alert"
          className="w-full max-w-sm rounded-xl border border-border bg-surface p-6"
        >
          <span className="mb-4 flex size-9 items-center justify-center rounded-md bg-status-failed/15 text-status-failed">
            <CircleAlertIcon className="size-4" />
          </span>
          <h1 className="text-base font-semibold">We couldn't load your account setup</h1>
          <p className="mt-2 text-sm leading-5 text-fg-subtle">
            Your account is signed in, but checking its organization setup failed. This is usually
            temporary. {userErrorTextWithoutReference(statusError.error)}
          </p>
          {apiErrorTechnicalFacts(statusError.error).length > 0 ? (
            <div className="mt-2">
              <TechnicalDetails facts={apiErrorTechnicalFacts(statusError.error)} />
            </div>
          ) : null}
          <Button
            type="button"
            className="mt-4 w-full"
            onClick={() => setStatusRequest((request) => request + 1)}
          >
            <RefreshCwIcon className="size-4" />
            Retry
          </Button>
        </div>
      </section>,
    );
  }

  if (state === null) {
    return frame(
      <section className="flex flex-1 items-center justify-center" role="status">
        <Loader2Icon className="size-5 animate-spin text-fg-subtle" />
        <span className="sr-only">Checking your account setup</span>
      </section>,
    );
  }

  if (state === "invitation_pending" || invitation) {
    const wrongAccount = invitationResolution === "wrong_account";
    const unavailable = invitationResolution === "unavailable";
    const focusedInvitation = invitationResolution === "matched" ? invitations[0] : null;
    return frame(
      <section className="og-page-glow flex flex-1 items-center justify-center px-4">
        <div className="w-full max-w-lg rounded-xl border border-border bg-surface p-6">
          <span className="mb-4 flex size-9 items-center justify-center rounded-md bg-brand-strong/20 text-brand">
            <MailIcon className="size-4" />
          </span>
          <h1 className="text-base font-semibold">
            {focusedInvitation
              ? `Join ${focusedInvitation.organizationName ?? "organization"}`
              : wrongAccount
                ? `This invitation is for ${invitation?.targetEmail}`
                : unavailable
                  ? "This invitation is no longer available"
                  : "Invitation pending"}
          </h1>
          <p className="mt-2 text-sm leading-5 text-fg-subtle">
            {focusedInvitation
              ? "Accept this invitation to create your own Personal workspace in the organization."
              : wrongAccount
                ? `You're signed in as ${activeEmail}. Switch accounts to join ${invitation?.organizationName}.`
                : unavailable
                  ? `The invitation to ${invitation?.organizationName} may already have been accepted, expired, or revoked.`
                  : "Choose the organization you want to join. Accepting creates your own Personal workspace there and never grants access to another person's personal content."}
          </p>
          {invitationLoading ? (
            <p className="mt-4 flex items-center gap-2 text-sm text-fg-muted">
              <Loader2Icon className="size-4 animate-spin" /> Loading invitations
            </p>
          ) : invitationError ? (
            <p role="alert" className="mt-4 text-sm text-danger">
              We couldn't update your invitations. {invitationError}
            </p>
          ) : wrongAccount ? (
            <div className="mt-4 rounded-md border border-border bg-surface-2 p-3">
              <p className="text-sm text-fg-subtle">
                Use the account for {invitation?.targetEmail}. The invitation remains available
                while you switch.
              </p>
              {onUseInvitedAccount ? (
                <Button
                  type="button"
                  size="sm"
                  className="mt-3"
                  onClick={() => {
                    if (!invitation) return;
                    storeContinuation(invitation);
                    onUseInvitedAccount(invitation.targetEmail);
                  }}
                >
                  Switch account
                </Button>
              ) : null}
            </div>
          ) : unavailable ? (
            <p className="mt-4 text-sm text-fg-muted">
              Ask the organization administrator for a new invitation if you still need access.
            </p>
          ) : invitations.length === 0 ? (
            <p className="mt-4 text-sm text-fg-muted">
              No pending invitation is available. Refresh the page or ask your administrator for a
              new invitation.
            </p>
          ) : (
            <div className="mt-4 grid gap-2">
              {invitations.map((listedInvitation) => (
                <article
                  key={listedInvitation.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {listedInvitation.organizationName ?? "Inviting organization"}
                    </p>
                    <p className="text-xs text-fg-muted">
                      {listedInvitation.targetEmail} · {listedInvitation.role}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={acceptingInvitationId !== null}
                    onClick={() => void acceptInvitation(listedInvitation)}
                  >
                    {acceptingInvitationId === listedInvitation.id ? (
                      <Loader2Icon className="size-4 animate-spin" />
                    ) : null}
                    Join organization
                  </Button>
                </article>
              ))}
            </div>
          )}
        </div>
      </section>,
    );
  }

  // Back shows the step before again (for engineering, the model step's goes
  // to its first-agent question, and that one's to the first question); the
  // organization stays, and the answers only shape the steps after them.
  if (createdSetup && useCase !== null) {
    const firstAgentStep = useCase === "cloud";
    const backToUseCase = personalOrganization
      ? () => {
          setFirstAgent(null);
          setUseCase(null);
        }
      : undefined;
    if (firstAgentStep && firstAgent === null)
      return frame(
        <FirstAgentStep
          workspaceId={createdSetup.personalWorkspaceId}
          onChoose={(templateKey) => setFirstAgent({ templateKey })}
          onSkip={() => setFirstAgent({ templateKey: null })}
          onBack={backToUseCase}
        />,
      );
    const live =
      liveModelAccess?.key === liveCheckKey &&
      liveModelAccess.workspaceId === createdSetup.personalWorkspaceId
        ? liveModelAccess
        : null;
    if (liveCheckKey && !live)
      return frame(
        <section className="flex flex-1 items-center justify-center" role="status">
          <Loader2Icon className="size-5 animate-spin text-fg-subtle" />
          <span className="sr-only">Checking your models</span>
        </section>,
      );
    const effectiveIncludedModel =
      includedModel !== undefined ? includedModel : (live?.includedModel ?? null);
    const effectiveStartingCredits =
      startingCredits !== undefined ? startingCredits : (live?.startingCredits ?? null);
    const developerSetup = useCase === "embed";
    const chosenAgent = firstAgentStep ? (firstAgent?.templateKey ?? null) : null;
    // A software engineer's chosen agent opens its guided setup once a model is set up.
    const afterModelStep = firstAgentStep
      ? () =>
          finishOnboarding({
            workspaceId: createdSetup.personalWorkspaceId,
            ...(chosenAgent ? { agentSetup: chosenAgent } : {}),
          })
      : () => finishOnboarding();
    if (developerSetup && modelStepDone)
      return frame(
        <DeveloperSetupStep
          client={client}
          organizationId={createdSetup.organizationId}
          organizationName={organizationName.trim() || undefined}
          onComplete={finishOnboarding}
        />,
      );
    return frame(
      <ModelAccessOnboardingPanel
        client={client}
        organizationId={createdSetup.organizationId}
        organizationName={organizationName.trim() || undefined}
        workspaceId={createdSetup.personalWorkspaceId}
        billingMode={billingMode}
        codexEnabled={codexEnabled}
        supergrokEnabled={supergrokEnabled}
        includedModel={effectiveIncludedModel}
        startingCredits={effectiveStartingCredits}
        continueToNextStep={developerSetup || chosenAgent !== null}
        checkoutReturnPath={
          // The same guided setup finishing onboarding opens (app-state's completion).
          chosenAgent
            ? `/workspaces/${encodeURIComponent(createdSetup.personalWorkspaceId)}/agents/setup?template=${encodeURIComponent(chosenAgent)}`
            : undefined
        }
        footer={
          personalOrganization ? (
            <div className="mt-5 grid justify-items-start gap-1 border-t border-border pt-4">
              <p className="m-0 min-w-0 text-xs leading-5 text-fg-muted">
                Your organization is called {organizationName.trim()}. You can rename it any time in
                Organization settings.
              </p>
              {/* Flush with the line above: the ghost button's padding sits outside it. */}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ml-3 text-fg-muted"
                onClick={firstAgentStep ? () => setFirstAgent(null) : backToUseCase}
              >
                Back
              </Button>
            </div>
          ) : undefined
        }
        onComplete={developerSetup ? () => setModelStepDone(true) : afterModelStep}
      />,
    );
  }

  if (state === "unavailable") {
    return frame(
      <section className="og-page-glow flex flex-1 items-center justify-center px-4">
        <div className="w-full max-w-sm rounded-xl border border-border bg-surface p-6">
          <span className="mb-4 flex size-9 items-center justify-center rounded-md bg-brand-strong/20 text-brand">
            <LockKeyholeIcon className="size-4" />
          </span>
          <h1 className="text-base font-semibold">Organization access unavailable</h1>
          <p className="mt-2 text-sm leading-5 text-fg-subtle">
            Your previous organization access is no longer active. Ask an organization administrator
            for a new invitation before continuing.
          </p>
        </div>
      </section>,
    );
  }

  if (useCase === null) {
    return frame(
      <OnboardingUseCaseStep
        offerEmbed={!arrivedSimplified}
        onChoose={(choice) => {
          if (!previewState) onboardingJourney().completed("use_case", choice);
          applyInterfaceFor(choice);
          // Back from the model step: the organization exists, so the new
          // answer becomes the person's current one on the server (the
          // new-chat suggestions follow it on every device), and the developer
          // path skips its name and resumes after a reload like one that
          // started there. Nothing goes to this tab's pre-organization
          // storage, which would otherwise outlive a sign-out.
          if (createdSetup && !previewState) {
            const organizationId = createdSetup.organizationId;
            useCaseChange.current = changeSignupUseCase({ organizationId, useCase: choice }).catch(
              () => {
                // Only the new-chat suggestions depend on it; the browser copy
                // below still covers this device.
              },
            );
            if (activeEmail) {
              rememberSignupUseCase({ account: activeEmail, organizationId, useCase: choice });
              if (choice === "embed") {
                rememberPendingDeveloperSetup({
                  account: activeEmail,
                  organizationId,
                  organizationName: organizationName.trim(),
                });
              } else {
                clearPendingDeveloperSetup();
              }
            }
            setUseCaseState(choice);
            return;
          }
          setUseCase(choice);
        }}
      />,
    );
  }

  if (personalSetup) {
    return frame(
      <section className="flex flex-1 items-center justify-center gap-2" role="status">
        <Loader2Icon className="size-5 animate-spin text-fg-subtle" />
        <span className="text-sm text-fg-muted">Setting up your workspace…</span>
      </section>,
    );
  }

  return frame(
    <section className="og-page-glow flex flex-1 items-center justify-center px-4">
      <form
        className="w-full max-w-sm rounded-xl border border-border bg-surface p-6"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="mb-4 flex items-center gap-3">
          <span className="flex size-9 items-center justify-center rounded-md bg-brand-strong/20 text-brand">
            <Building2Icon className="size-4" />
          </span>
          <div>
            <h1 className="text-base font-semibold">Create your organization</h1>
            <p className="text-sm text-fg-subtle">
              {useCase === "embed"
                ? "This is the company or team you work with."
                : "Your own name works. You can rename it later."}
            </p>
          </div>
        </div>
        <Label htmlFor="organization-onboarding-name">Organization name</Label>
        <Input
          id="organization-onboarding-name"
          value={organizationName}
          onChange={(event) => setOrganizationName(event.target.value)}
          autoComplete="organization"
          className="mt-2"
          autoFocus
        />
        <p className="mt-2 text-xs leading-4 text-fg-muted">
          You can create shared workspaces later from Organization settings.
        </p>
        <Button type="submit" className="mt-4 w-full" disabled={busy}>
          {busy ? (
            <Loader2Icon className="size-4 animate-spin" />
          ) : (
            <CheckIcon className="size-4" />
          )}
          Create organization
        </Button>
        {initialUseCase === undefined ? (
          <Button
            type="button"
            variant="ghost"
            className="mt-2 w-full text-fg-muted"
            disabled={busy}
            onClick={() => setUseCase(null)}
          >
            Back
          </Button>
        ) : null}
      </form>
    </section>,
  );
}

/**
 * The developer setup step again after a reload, a closed tab or another
 * device: the person chose "Add AI agents to my product" and has not picked
 * an option or skipped yet. It reuses a live setup key (its token was shown
 * once) and offers to replace it rather than minting another.
 */
export function ResumedDeveloperSetup({
  client,
  organizationId,
  organizationName,
  activeEmail,
  onSignOut,
  onComplete,
}: {
  client: ComponentProps<typeof DeveloperSetupStep>["client"];
  organizationId: string;
  organizationName?: string | undefined;
  activeEmail: string | null;
  onSignOut?: (() => Promise<void> | void) | undefined;
  onComplete: (destination?: OnboardingDestination) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <OnboardingAccountHeader email={activeEmail} onSignOut={onSignOut} />
      <DeveloperSetupStep
        client={client}
        organizationId={organizationId}
        organizationName={organizationName}
        onComplete={onComplete}
      />
    </div>
  );
}

/** Who is signed in during onboarding, with a way out to another account. */
export function OnboardingAccountHeader({
  email,
  onSignOut,
  onUseAnotherAccount,
}: {
  email: string | null;
  onSignOut?: (() => Promise<void> | void) | undefined;
  onUseAnotherAccount?: (() => void) | undefined;
}) {
  const [signingOut, setSigningOut] = useState(false);
  if (!email && !onSignOut && !onUseAnotherAccount) return null;
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 px-4 pt-3 text-xs text-fg-muted">
      {email ? (
        <span className="min-w-0 truncate">
          Signed in as <span className="font-medium text-fg">{email}</span>
        </span>
      ) : null}
      {onUseAnotherAccount ? (
        <Button type="button" variant="ghost" size="sm" onClick={onUseAnotherAccount}>
          Use another account
        </Button>
      ) : null}
      {onSignOut ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            void Promise.resolve()
              .then(onSignOut)
              .catch((error) =>
                toast.error("Couldn't sign out", {
                  description: userErrorText(error),
                }),
              )
              .finally(() => setSigningOut(false));
          }}
        >
          {signingOut ? (
            <Loader2Icon className="size-3.5 animate-spin" />
          ) : (
            <LogOutIcon className="size-3.5" />
          )}
          {onUseAnotherAccount ? "Sign out" : "Sign out or use another account"}
        </Button>
      ) : null}
    </header>
  );
}

async function listAllOrganizationInvitations(
  client: ChatClient<OpenGeniBrowserClient>,
): Promise<OrganizationInvitation[]> {
  const invitations: OrganizationInvitation[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await client.listOrganizationInvitations({
      ...(cursor === undefined ? {} : { cursor }),
      limit: 100,
    });
    invitations.push(...result.invitations);
    const nextCursor = result.nextCursor ?? undefined;
    if (nextCursor !== undefined && seenCursors.has(nextCursor)) {
      throw new Error("Organization invitation pagination did not advance");
    }
    if (nextCursor !== undefined) seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor !== undefined);
  return invitations;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function storeContinuation(invitation: OrganizationInvitationContinuation): void {
  storeOrganizationInvitationContinuation({
    organizationId: invitation.organizationId,
    organizationName: invitation.organizationName,
    targetEmail: invitation.targetEmail,
    expiresAt: invitation.expiresAt,
  });
}
