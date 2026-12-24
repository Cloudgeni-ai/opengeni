import type {
  ConnectAdvance,
  ConnectAttempt,
  ConnectInstallationTarget,
  ConnectTransport,
} from "@opengeni/connect";

/** One connection setup or reconnect to run, apart from the dialog that can show it. */
export type NativeConnectRequest = {
  scope: { workspaceId: string; transport: ConnectTransport };
  providerId: string;
  ownership: "personal" | "workspace";
  returnUrl: string;
  idempotencyKey: string;
  reconnectAccountId?: string | undefined;
  /** Additional provider access this reconnect asks for (incremental consent). */
  requestedScopes?: string[] | undefined;
  installationTarget?: ConnectInstallationTarget | undefined;
  displayName?: string | undefined;
  /**
   * Replaces "Connect <name>", for a repair that names its fix ("Authorize acme").
   * With a description, the setup drops its generic connection summary.
   */
  title?: string | undefined;
  /**
   * For a repair: the title when the provider can't be reached to start it
   * ("GitHub couldn't be reached"). The dialog then offers Check again, which
   * retries the same repair.
   */
  unreachableTitle?: string | undefined;
  description?: string | undefined;
  logoUrl?: string | undefined;
  authorizeLabel?: string | undefined;
  /**
   * The provider's sign-in ends on a page that closes its popup instead of
   * `returnUrl`, which would load a second copy of the app there.
   */
  finishInPopup?: true | undefined;
};

export function nativeConnectApiInput(request: NativeConnectRequest) {
  return {
    providerId: request.providerId,
    ownership: request.ownership,
    returnUrl: request.returnUrl,
    ...(request.finishInPopup ? { finishInPopup: true as const } : {}),
    idempotencyKey: request.idempotencyKey,
    ...(request.reconnectAccountId ? { reconnectAccountId: request.reconnectAccountId } : {}),
    ...(request.reconnectAccountId && request.requestedScopes?.length
      ? { requestedScopes: [...request.requestedScopes] }
      : {}),
    ...(request.installationTarget ? { installationTarget: request.installationTarget } : {}),
  };
}

/**
 * The step past a details form that asks for nothing. A reconnect of a known
 * account, and a service whose address is fixed, start at their details step
 * with no fields: the server makes the provider's sign-in link once the
 * attempt is continued. Null when the attempt needs the person.
 */
export function emptyDetailsAdvance(attempt: ConnectAttempt): ConnectAdvance | null {
  return attempt.state === "credential_input" &&
    !attempt.error &&
    attempt.nextAction.type === "credentials" &&
    attempt.nextAction.fields.length === 0
    ? { type: "credentials", values: {} }
    : null;
}

export function sameScopes(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = [...new Set(left ?? [])].sort();
  const b = [...new Set(right ?? [])].sort();
  return a.length === b.length && a.every((scope, index) => scope === b[index]);
}

/** Cancel an attempt nothing will finish any more. Best effort: it also expires by itself. */
export function cancelLeftover(
  transport: Pick<ConnectTransport, "cancel">,
  workspaceId: string,
  attempt: Pick<ConnectAttempt, "id" | "revision">,
): void {
  void Promise.resolve()
    .then(() =>
      transport.cancel(workspaceId, attempt.id, {
        expectedRevision: attempt.revision,
        idempotencyKey: crypto.randomUUID(),
      }),
    )
    .catch(() => undefined);
}
