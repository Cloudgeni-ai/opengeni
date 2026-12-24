// Ask a connected account's provider for more access from the phone: the
// provider's own consent page in the system sign-in browser, in one press.
// The approval card and the "allow more access" card both use it.
import {
  ConnectPopupClosedError,
  ConnectionStepUpNotFinishedError,
  findConnectRecoveryAccount,
  findConnectRecoveryTarget,
  stepUpFromCard,
} from "@opengeni/react/in-chat-connect-model";
import type { OpenGeniText } from "@opengeni/react/messages";
import type { ChatClient, OpenGeniClient } from "@opengeni/sdk";
import { nativeConnectWindowHost, type NativeConnectBrowser } from "./connect-window";

/**
 * Resolves once the account has the access. Otherwise rejects with a line the
 * person can read, so a press never ends in silence. The account may belong
 * to another workspace of theirs than the chat: its own workspace asks.
 */
export async function allowMoreAccess({
  t,
  client,
  workspaceId,
  connectionId,
  scopes,
  consent,
  options,
  continueAfterSetup,
  signal,
}: {
  t: OpenGeniText;
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  connectionId: string;
  scopes: readonly string[];
  /** Who asks the person, as their page names itself ("Google"). */
  consent: string;
  options: { browser: NativeConnectBrowser; returnUrl: string };
  continueAfterSetup?: (() => Promise<unknown>) | undefined;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  let outcome: Awaited<ReturnType<typeof stepUpFromCard>>;
  try {
    const transport = client.connectTransport();
    outcome = await stepUpFromCard({
      connectionId,
      scopes,
      window: nativeConnectWindowHost(options.browser).reserve(),
      transport,
      findTarget: () =>
        findConnectRecoveryTarget({
          workspaceId,
          connectionId,
          accounts: (id) => transport.accounts(id),
          ownAccounts: () =>
            client.listOwnConnectionAccounts(workspaceId, { includeInactive: true }),
          find: findConnectRecoveryAccount,
        }),
      returnUrl: options.returnUrl,
      // The sign-in browser closes on the page that hands back to the app.
      finishInPopup: false,
      continueAfterSetup,
      signal,
    });
  } catch (error) {
    if (error instanceof ConnectionStepUpNotFinishedError && error.attempt.error?.message)
      throw new Error(error.attempt.error.message, { cause: error });
    const refused =
      error instanceof ConnectPopupClosedError || error instanceof ConnectionStepUpNotFinishedError;
    throw new Error(
      t(refused ? "approvalSurface.accessNotAllowed" : "approvalSurface.accessCouldNotBeAsked", {
        consent,
      }),
      { cause: error },
    );
  }
  // The phone has no setup dialog to finish the rest in.
  if (outcome.status !== "allowed") throw new Error(t("approvalSurface.accessNeedsWeb"));
}
