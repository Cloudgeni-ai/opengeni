import { useBrowserAccounts } from "@opengeni/react/accounts";
import { isPasskeyOnlyAccountEmail } from "@opengeni/contracts/managed-sign-in-methods";
import type { ManagedSocialProvider } from "@/components/managed-social-auth-buttons";
import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { apiBaseUrl } from "@/api";
import { clearAccountDeletionReturn } from "@/lib/account-deletion-api";
import {
  browserSupportsPasskeys,
  createPasskey,
  openInBrowser,
  passkeyAlreadyRegistered,
  passkeyPromptDismissed,
  passkeyPromptUnavailable,
  passkeysNeedBrowser,
} from "@/lib/passkeys";
import {
  SIGN_IN_METHOD_ORIGIN_MESSAGE,
  signInMethodsHaveSameOrigin,
} from "@/lib/sign-in-method-origin";
import { ProblemPanel } from "@opengeni/react/app/components/common";
import { PersonalSettingsShell } from "@/components/settings/personal-settings-shell";
import { AccountDeletionSection } from "@/components/settings/account-deletion";
import {
  SecurityPageBody,
  SecurityPageHeader,
  SignInMethodsPlaceholder,
  SignInMethodsView,
  providerLabel,
} from "@/components/sign-in-methods";
import { Button } from "@opengeni/react/ui/button";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Notice } from "@opengeni/react/ui/notice";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { SettingRowSkeleton } from "@opengeni/react/ui/setting-row";
import { useBrowserAccountPopup } from "@/components/use-browser-account-popup";
import { usePersonalSecurityContext } from "@/lib/personal-security-context";
import {
  clearSignInChangeFeedback,
  readSignInChangeFeedback,
  retainSignInChangeFeedback,
  signInCallbackError,
  securityReauthenticationPath,
} from "@/lib/sign-in-feedback";
import {
  createSignInMethodsApi,
  type PreparedSignInCommand,
  type SignInChangeResult,
  type SignInCommand,
  type SignInMethods,
} from "@/lib/sign-in-methods-api";
import { signInMethodFailure } from "@/lib/sign-in-method-failure";

/** What a successful change did, in the person's words. */
function changeDescription(command: PreparedSignInCommand): string {
  switch (command.path) {
    case "password":
      return "Your password was saved.";
    case "passkey":
      return "Passkey added. You can now sign in with it.";
    case "passkey/remove":
      return "Passkey removed. It can no longer sign in to your account.";
    default:
      return `${providerLabel((command.body as { provider: ManagedSocialProvider }).provider)} was disconnected from sign-in.`;
  }
}

/** An account created with only a passkey has no email address to show. */
function shownEmail(email: string): string {
  return isPasskeyOnlyAccountEmail(email) ? "Passkey account" : email;
}

export function PersonalSecurityRoute() {
  const context = usePersonalSecurityContext();
  if (!context || context.clientConfig.auth.mode !== "managedSession") {
    return (
      <ProblemPanel
        title="Sign-in methods unavailable"
        description="Personal sign-in methods are managed by Opengeni only on deployments with managed browser sign-in."
      />
    );
  }
  if (!signInMethodsHaveSameOrigin(apiBaseUrl, window.location.href)) {
    return (
      <PersonalSettingsShell email={shownEmail(context.authSession.user.email)}>
        <SecurityPageHeader />
        <SecurityPageBody>
          <Notice tone="failed">
            <p>Account security configuration required</p>
            <p>{SIGN_IN_METHOD_ORIGIN_MESSAGE}</p>
          </Notice>
        </SecurityPageBody>
      </PersonalSettingsShell>
    );
  }
  const mode = context.clientConfig.managedAuthSessionSetMode ?? "dual";
  return mode === "legacy" ? (
    <LegacySecurity key={`${context.authSession.user.id}:${context.accessKeyVersion}`} />
  ) : (
    <BrokerSecurity key={`${context.authSession.user.id}:${context.accessKeyVersion}`} />
  );
}

function LegacySecurity() {
  const context = usePersonalSecurityContext()!;
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return (
    <SecurityController
      mode="legacy"
      userId={context.authSession!.user.id}
      email={context.authSession!.user.email}
      onReauthenticate={() => {
        const returnPath = securityReauthenticationPath(window.location.search);
        // Sign out through the root's established principal transition before
        // presenting login. Never replace a managed cookie behind its back.
        void context
          .handleManagedSignOut()
          .then(() => {
            // Signing out takes this page down. Still here, the person chose to
            // stay signed in until their recordings are uploaded.
            if (shown.current) clearAccountDeletionReturn();
            else window.location.assign(returnPath);
          })
          .catch(() =>
            toast.error("Couldn't sign out", {
              description: "Try again, then sign in to continue.",
            }),
          );
      }}
    />
  );
}
function BrokerSecurity() {
  const context = usePersonalSecurityContext()!;
  const accounts = useBrowserAccounts();
  const popup = useBrowserAccountPopup();
  const [reauthError, setReauthError] = useState<string | null>(null);
  return (
    <SecurityController
      mode={context.clientConfig.managedAuthSessionSetMode ?? "dual"}
      userId={context.authSession!.user.id}
      email={context.authSession!.user.email}
      reauthError={reauthError}
      onReauthenticate={() => {
        const slotId = accounts.projection?.selectedSlotId;
        if (!slotId) {
          setReauthError(
            "Select the account you want to manage, then open Personal settings again.",
          );
          return;
        }
        setReauthError(null);
        popup.open(() => accounts.beginReauth(slotId), {
          onError: () =>
            setReauthError("Couldn't open sign-in. Allow popups for Opengeni and try again."),
          onSettled: () => context.revalidatePrincipalAccess(),
        });
      }}
    />
  );
}

export function SecurityController({
  mode,
  userId,
  email,
  onReauthenticate,
  reauthError,
  api: suppliedApi,
}: {
  mode: "legacy" | "dual" | "broker";
  userId: string;
  email: string;
  onReauthenticate: () => void;
  reauthError?: string | null;
  api?: ReturnType<typeof createSignInMethodsApi>;
}) {
  const api = useMemo(
    () => suppliedApi ?? createSignInMethodsApi(mode),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- actor changes invalidate the API's captured epoch even though userId is not a constructor argument
    [mode, suppliedApi, userId],
  );
  const live = useRef(false);
  const owner = useRef(userId);
  const lifecycle = useRef(0);
  const [inventory, setInventory] = useState<SignInMethods | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [identityChanged, setIdentityChanged] = useState(false);
  const [uncertain, setUncertain] = useState<PreparedSignInCommand | null>(null);
  const [revision, setRevision] = useState(0);
  const [committed, setCommitted] = useState(false);
  const [passkeysSupported] = useState(browserSupportsPasskeys);
  const [passkeysInBrowser] = useState(() => passkeysNeedBrowser());
  const isCurrent = useCallback(() => live.current && owner.current === userId, [userId]);
  // A passkey added in the browser shows here when the person comes back.
  useEffect(() => {
    if (!passkeysInBrowser) return;
    const refresh = () => {
      if (inFlight.current) return;
      void api
        .list()
        .then((next) => {
          if (isCurrent() && !inFlight.current) setInventory(next);
        })
        .catch(() => {
          // The next focus, or Refresh, tries again.
        });
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [api, isCurrent, passkeysInBrowser]);
  useEffect(() => {
    live.current = true;
    owner.current = userId;
    lifecycle.current += 1;
    let active = true;
    setInventory(null);
    setError(null);
    void api
      .list()
      .then((result) => {
        if (!active || !isCurrent()) return;
        setInventory(result);
        setRequiresAuth(result.freshAuthenticationRequired);
        const receipt = readSignInChangeFeedback();
        if (receipt?.userId === userId && !result.freshAuthenticationRequired) {
          setSuccess(receipt.message);
          clearSignInChangeFeedback();
        }
        const callback = new URLSearchParams(window.location.search).get("signInMethod");
        if (callback === "connected") {
          const usable = result.methods
            .filter((method) => method.connected && method.available)
            .map((method) =>
              method.provider === "credential"
                ? "email and password"
                : providerLabel(method.provider),
            );
          setSuccess(
            usable.length
              ? `Sign-in methods confirmed: ${usable.join(", ")}. You can use these to access your Opengeni account.`
              : "The provider returned to Opengeni, but no usable sign-in method was confirmed. Review the methods below before continuing.",
          );
        }
        if (callback === "error")
          setError(
            signInCallbackError(
              new URLSearchParams(window.location.search).get("error") ?? "unknown",
            ),
          );
      })
      .catch(() => {
        if (active && isCurrent())
          setError(
            "Couldn't load your sign-in methods. Try refreshing, or sign in again if your session expired.",
          );
      });
    return () => {
      active = false;
      live.current = false;
      lifecycle.current += 1;
    };
  }, [api, isCurrent, revision, userId]);

  async function execute(
    command: PreparedSignInCommand,
    acceptedLifecycle = lifecycle.current,
  ): Promise<boolean> {
    try {
      const result = await api.execute<SignInChangeResult | { url: string }>(command);
      if (!isCurrent() || acceptedLifecycle !== lifecycle.current) return false;
      setUncertain(null);
      if ("url" in result) {
        const target = new URL(result.url, window.location.origin);
        if (target.protocol !== "https:" && target.origin !== window.location.origin)
          throw new Error("Invalid provider redirect");
        window.location.assign(target.href);
        return true;
      }
      const changed = changeDescription(command);
      if (!result.reauthenticationRequired) {
        // Adding another passkey keeps this session signed in. Reload the
        // list in place.
        setSuccess(changed);
        setError(null);
        void api
          .list()
          .then((next) => {
            if (isCurrent() && acceptedLifecycle === lifecycle.current) setInventory(next);
          })
          .catch(() => {
            if (isCurrent() && acceptedLifecycle === lifecycle.current) setRevision((v) => v + 1);
          });
        return true;
      }
      const notification =
        result.notification === "sent" || result.notification === "none"
          ? ""
          : " The change succeeded, but the security notification could not be confirmed as delivered.";
      const message = `${changed}${notification} Sign in again${isPasskeyOnlyAccountEmail(email) ? "" : ` as ${email}`} with a remaining sign-in method to continue.`;
      retainSignInChangeFeedback({ userId, email, message: `${changed}${notification}` });
      setSuccess(message);
      setRequiresAuth(true);
      setCommitted(true);
      setError(null);
      return true;
    } catch (caught) {
      if (!isCurrent() || acceptedLifecycle !== lifecycle.current) return false;
      const failure = signInMethodFailure(caught);
      if (failure.kind !== "unknown") {
        setUncertain(null);
        if (failure.kind === "reauth" || failure.kind === "identity_changed") setRequiresAuth(true);
        if (failure.kind === "identity_changed") setIdentityChanged(true);
      } else {
        // Keep the exact body, UUID, revision and admission headers in memory
        // only. A transport failure is not proof the mutation failed.
        setUncertain(command);
      }
      setError(
        command.path === "passkey" &&
          (caught as { code?: unknown } | null)?.code === "SIGN_IN_METHOD_ALREADY_CONNECTED"
          ? "This passkey is already connected to an Opengeni account."
          : failure.message,
      );
      return false;
    }
  }
  async function mutate(
    path: PreparedSignInCommand["path"],
    fields:
      | { provider: ManagedSocialProvider }
      | { newPassword: string; currentPassword?: string }
      | { passkeyId: string },
  ) {
    if (!inventory || inFlight.current || requiresAuth || uncertain) return false;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setSuccess(null);
    const acceptedLifecycle = lifecycle.current;
    try {
      const body: SignInCommand = {
        operationId: crypto.randomUUID(),
        expectedIdentityId: inventory.identityId,
        expectedIdentityRevision: inventory.identityRevision,
        ...fields,
      };
      const command = await api.prepare(path, body);
      if (!isCurrent() || acceptedLifecycle !== lifecycle.current) return false;
      return await execute(command, acceptedLifecycle);
    } catch {
      if (isCurrent() && acceptedLifecycle === lifecycle.current)
        setError("Couldn't prepare this change. Refresh your methods and try again.");
      return false;
    } finally {
      if (isCurrent() && acceptedLifecycle === lifecycle.current) {
        setBusy(false);
        inFlight.current = false;
      }
    }
  }
  async function addPasskey() {
    if (!inventory || inFlight.current || requiresAuth || uncertain) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setSuccess(null);
    const acceptedLifecycle = lifecycle.current;
    const stale = () => !isCurrent() || acceptedLifecycle !== lifecycle.current;
    try {
      let ceremony;
      try {
        ceremony = await api.passkeyOptions();
      } catch (caught) {
        if (stale()) return;
        const failure = signInMethodFailure(caught);
        if (failure.kind === "reauth" || failure.kind === "identity_changed") setRequiresAuth(true);
        // Nothing was changed yet, so an unknown outcome here is safe to retry.
        setError(
          failure.kind === "unknown"
            ? "Couldn't start adding a passkey. Check your connection and try again."
            : failure.message,
        );
        return;
      }
      if (stale()) return;
      let response;
      try {
        response = await createPasskey(ceremony);
      } catch (caught) {
        if (stale()) return;
        setError(
          passkeyAlreadyRegistered(caught)
            ? "This device or password manager already has a passkey for your account."
            : passkeyPromptDismissed(caught)
              ? "No passkey was added. Try again when you're ready."
              : passkeyPromptUnavailable(caught)
                ? "Your browser didn't show a passkey prompt. Try again, or open Opengeni in another browser."
                : "Couldn't create a passkey here. Try again, or use another device or security key.",
        );
        return;
      }
      if (stale()) return;
      const command = await api.prepare("passkey", {
        operationId: crypto.randomUUID(),
        expectedIdentityId: inventory.identityId,
        expectedIdentityRevision: inventory.identityRevision,
        challengeId: ceremony.challengeId,
        response,
      });
      if (stale()) return;
      await execute(command, acceptedLifecycle);
    } catch {
      if (!stale()) setError("Couldn't prepare this change. Refresh your methods and try again.");
    } finally {
      if (!stale()) {
        setBusy(false);
        inFlight.current = false;
      }
    }
  }
  const password = inventory?.methods.find((method) => method.provider === "credential");
  const passkeyOnly = isPasskeyOnlyAccountEmail(inventory?.email ?? email);
  // While a change's result is unknown, keep saying so even after a refresh
  // cleared the message: new changes stay locked until the same request is retried.
  const shownError =
    reauthError ??
    error ??
    (uncertain
      ? "The result of your last change is unknown. Retry the same request, or refresh to check your methods."
      : null);
  return (
    <PersonalSettingsShell
      email={shownEmail(inventory?.email ?? email)}
      afterPrivacy={
        <AccountDeletionSection
          key={userId}
          mode={mode}
          userId={userId}
          emailAvailable={!passkeyOnly}
          onReauthenticate={onReauthenticate}
        />
      }
    >
      {committed ? (
        <div className="min-w-0">
          <SecurityPageHeader />
          <SecurityPageBody>
            <div className="grid min-w-0 gap-3">
              <div role="status">
                <Notice
                  tone="success"
                  title="Sign-in methods updated"
                  actionLayout="responsive"
                  action={
                    <Button size="sm" className="pointer-coarse:h-11" onClick={onReauthenticate}>
                      Sign in again
                    </Button>
                  }
                >
                  {success}
                </Notice>
              </div>
              {reauthError ? (
                <div role="alert">
                  <Notice tone="failed">{reauthError}</Notice>
                </div>
              ) : null}
            </div>
          </SecurityPageBody>
        </div>
      ) : !inventory ? (
        <div className="min-w-0">
          <SecurityPageHeader />
          <SecurityPageBody>
            <SignInMethodsPlaceholder>
              {error ? (
                <ErrorMessage
                  className="py-4"
                  title="Couldn't load sign-in methods."
                  action={
                    <>
                      <RowButton onClick={() => setRevision((value) => value + 1)}>
                        Try again
                      </RowButton>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="pointer-coarse:h-11"
                        onClick={onReauthenticate}
                      >
                        Sign in again
                      </Button>
                    </>
                  }
                >
                  {error}
                </ErrorMessage>
              ) : (
                <div role="status" aria-label="Loading sign-in methods">
                  <SettingRowSkeleton />
                  <SettingRowSkeleton />
                  <SettingRowSkeleton />
                </div>
              )}
            </SignInMethodsPlaceholder>
          </SecurityPageBody>
        </div>
      ) : (
        <SignInMethodsView
          methods={inventory.methods
            .filter((method) => method.provider !== "credential" && !passkeyOnly)
            .map((method) => ({
              provider: method.provider as ManagedSocialProvider,
              connected: method.connected,
              available: method.available,
              email: method.connected ? inventory.email : null,
              emailLabel: "Connected · Opengeni account: ",
              handle: null,
              canDisconnect: method.canDisconnect,
              reconnectRequired: method.implicitRelinkingSuppressed,
            }))}
          hasPassword={password?.connected ?? false}
          passwordAvailable={password?.available ?? false}
          showPassword={!passkeyOnly}
          passkeys={
            inventory.passkeysAvailable || (inventory.passkeys?.length ?? 0) > 0
              ? {
                  items: inventory.passkeys ?? [],
                  available: inventory.passkeysAvailable === true,
                  supported: passkeysSupported,
                  inBrowser: passkeysInBrowser,
                  canRemove: inventory.canRemovePasskey === true,
                  onlyMethod: passkeyOnly,
                }
              : null
          }
          onAddPasskey={() => {
            if (passkeysInBrowser) {
              openInBrowser(new URL("/settings/security", window.location.origin).toString());
              setError(null);
              setSuccess(
                `Add your passkey in the browser window that opened${isPasskeyOnlyAccountEmail(email) ? "" : `, signed in as ${email}`}. It shows here when you come back.`,
              );
              return;
            }
            void addPasskey();
          }}
          onRemovePasskey={(passkeyId) => mutate("passkey/remove", { passkeyId })}
          busy={busy}
          mutationLocked={uncertain !== null}
          recentAuthRequired={requiresAuth}
          error={shownError}
          errorAction={
            uncertain ? (
              <Button
                size="sm"
                className="pointer-coarse:h-11"
                disabled={busy}
                onClick={() => {
                  if (inFlight.current) return;
                  inFlight.current = true;
                  setBusy(true);
                  void execute(uncertain).finally(() => {
                    if (isCurrent()) {
                      inFlight.current = false;
                      setBusy(false);
                    }
                  });
                }}
              >
                Retry same request
              </Button>
            ) : undefined
          }
          sectionAction={
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || identityChanged}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCwIcon aria-hidden="true" />
              Refresh sign-in methods
            </Button>
          }
          success={success}
          onReauthenticate={onReauthenticate}
          onConnect={(provider) => {
            void mutate("connect", { provider });
          }}
          onDisconnect={(provider) => mutate("disconnect", { provider })}
          onPassword={(newPassword, currentPassword) =>
            mutate("password", {
              newPassword,
              ...(currentPassword === undefined ? {} : { currentPassword }),
            })
          }
        />
      )}
    </PersonalSettingsShell>
  );
}
