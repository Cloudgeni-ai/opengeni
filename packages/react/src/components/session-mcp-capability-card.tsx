import { OrganizationApprovalHelp } from "../organization-approval-help";
import { microsoftDynamicsEnvironmentAddress } from "@opengeni/contracts/microsoft-dynamics";
import type { OpenGeniBrowserClient as OpenGeniClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import { useEffect, useState } from "react";
import { capabilityLogoFallback } from "../capability-logo-fallback";
import { browserConnectWindowHost } from "../connect-window-host";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import { capabilityPresentation } from "../integration-presentation";
import { useOpenGeniText } from "../messages/runtime";
import { useAdminStepUp } from "../app/lib/app-host";
import { useMcpCapabilityConnect } from "./mcp-capability-connect-flow";
import { connectionCardSubtitle, showsMcpServerLabel } from "./mcp-server-label";
import { SessionCapabilityFrame } from "./session-capability-frame";

export type SessionMcpCapabilityCardProps = {
  client: ChatClient<OpenGeniClient>;
  workspaceId: string;
  sessionId: string;
  capabilityId: string;
  name: string;
  rationale?: string;
  /** Exact host route; no console-specific routing is assumed. */
  returnUrl: string;
  onConfigured?: (() => void | Promise<void>) | undefined;
  /**
   * Offer only a personal connection: the provider only ever connects
   * someone's own account (official Gmail, Slack's hosted MCP), or the person
   * may only connect their own account. No ownership choice.
   */
  personalOnly?: boolean;
  /**
   * A connection of this person's that stopped working, which the agent asked
   * to reconnect: the card says Reconnect and signs in to that same account.
   */
  reconnectConnectionId?: string | undefined;
  /**
   * The chat card this is (its timeline item id): a card that finds setup
   * already done settles its own wait once, apart from earlier cards for the
   * same capability in the chat.
   */
  cardId?: string | undefined;
  /** Open setup at once: the person already chose to connect on the card before. */
  openOnMount?: boolean | undefined;
  /** Setup was opened for `openOnMount`; the host stops asking. */
  onOpenedOnMount?: (() => void) | undefined;
};

export type McpConnectionCardProps = Omit<SessionMcpCapabilityCardProps, "sessionId"> & {
  /** Omit for connection management: no session tool selection is written. */
  sessionId?: string;
  dialogOnly?: boolean;
  onClose?: (() => void) | undefined;
  /** The connect button's words, "Connect Gmail". Defaults to "Continue to <name>". */
  connectLabel?: string;
  /** The line under the dialog title. Defaults to the kind and provider domain. */
  dialogSubtitle?: string;
  /** The host's product copy for this connection, instead of the catalog description. */
  description?: string;
  /** The host's logo for this connection, when the catalog has no asset. */
  logoSrc?: string | null;
  /** The host's words for the ownership choice. */
  ownershipCopy?: { legend: string; workspace: string; personal: string };
};

/** Native OAuth recommendation flow. Identity and endpoint come from the live
 * catalog, never from model-authored recommendation text. */
export function SessionMcpCapabilityCard(props: SessionMcpCapabilityCardProps) {
  return <McpConnectionCard {...props} />;
}

export function McpConnectionCard(props: McpConnectionCardProps) {
  const [client, setClient] = useState(props.client);
  const [generation, setGeneration] = useState(0);
  if (client !== props.client) {
    setClient(props.client);
    setGeneration(generation + 1);
  }
  return (
    <ScopedCard
      key={`${generation}:${props.workspaceId}:${props.sessionId}:${props.capabilityId}`}
      {...props}
    />
  );
}

function ScopedCard({
  client,
  workspaceId,
  sessionId,
  capabilityId,
  name,
  rationale = "",
  returnUrl,
  onConfigured,
  dialogOnly = false,
  onClose,
  personalOnly: configuredPersonalOnly = false,
  connectLabel,
  dialogSubtitle,
  description: hostDescription,
  logoSrc,
  ownershipCopy,
  reconnectConnectionId,
  cardId,
  openOnMount = false,
  onOpenedOnMount,
}: McpConnectionCardProps) {
  const t = useOpenGeniText();
  const [windows] = useState(() => browserConnectWindowHost(window));
  const adminStepUp = useAdminStepUp();
  const flow = useMcpCapabilityConnect({
    client,
    workspaceId,
    sessionId,
    capabilityId,
    returnUrl,
    windows,
    onConfigured,
    dialogOnly,
    onClose,
    personalOnly: configuredPersonalOnly,
    reconnectConnectionId,
    cardId,
    adminStepUp,
  });
  const reconnecting = Boolean(reconnectConnectionId);
  const { item, personalOnly, busy, waiting, reconciling, connected, ownership, offHere } = flow;
  const reconnectAccount = flow.reconnectAccount
    ? connectionAccountLabel(flow.reconnectAccount, "")
    : "";
  // Until this viewer's state is known the card offers nothing: never a
  // Connect or Reconnect for an account that may already be connected.
  // A first check that failed says so and offers Retry, not Connect.
  const checkFailed = flow.checkFailed && !dialogOnly && !flow.expanded;
  // Retry keeps its (busy) button, so focus stays on it while it rechecks.
  const pending = !flow.settled && !dialogOnly;
  // Your own login, off here or for a connector not set up here yet: one
  // click uses it here instead of signing in again. It comes first even where
  // others could use a shared connection; connecting one for everyone stays
  // a choice.
  const useOwnLoginHere = offHere !== null && !connected && item !== null;
  const ownLoginAccount = useOwnLoginHere
    ? connectionAccountLabel(
        offHere,
        t("sessionMcpCapabilityCard.yourNameAccount", { name: item.name }),
      )
    : "";
  const ownLoginQuestion = useOwnLoginHere
    ? `${
        offHere.workspaceId === workspaceId
          ? t("sessionMcpCapabilityCard.useYourLoginHere", { account: ownLoginAccount })
          : t("sessionMcpCapabilityCard.useYourLoginHereToo", { account: ownLoginAccount })
      } ${t("sessionMcpCapabilityCard.useYourLoginHereScope")}`
    : null;
  const [logo, setLogo] = useState<string | null>(null);
  const openNow = flow.open;
  useEffect(() => {
    if (!openOnMount) return;
    // After the card that asked to connect is gone: a dialog opened while its
    // button still held focus would close again at once.
    const frame = requestAnimationFrame(() => {
      openNow();
      onOpenedOnMount?.();
    });
    return () => cancelAnimationFrame(frame);
    // Once per mount; the flow's functions change on every render.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [openOnMount]);

  useEffect(() => {
    const path = item?.logoAssetPath;
    setLogo(null);
    if (!path?.startsWith("catalog-assets/")) return;
    const abort = new AbortController();
    let objectUrl: string | null = null;
    // Embeds can require authentication even for the API's public catalog
    // asset route. Use the client's transport instead of an unauthenticated img.
    void client
      .downloadCatalogAsset(path, { signal: abort.signal })
      .then((blob) => {
        if (abort.signal.aborted || !blob.type.startsWith("image/") || blob.size > 2_000_000)
          return;
        objectUrl = URL.createObjectURL(blob);
        setLogo(objectUrl);
      })
      .catch(() => {
        /* Keep the provider's initials if its passive mark is unavailable. */
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [client, item?.logoAssetPath]);

  // Reviewed catalog copy says, in a person's words, what the service is and
  // what the agent can do with it. The host, the full catalog description and
  // the connection type stay one click away under Details.
  const presentation = item ? capabilityPresentation(item.metadata) : undefined;
  const technical = item ? showsMcpServerLabel(item) : false;
  const introduction = hostDescription || presentation?.introduction || "";
  const abilities = hostDescription ? [] : (presentation?.capabilities ?? []);
  const lead = introduction || item?.description || rationale;
  // A Dynamics environment is known by its address, not its connection URL.
  const environment = item?.mcpUrl ? microsoftDynamicsEnvironmentAddress(item.mcpUrl) : null;
  const dynamics = environment !== null;
  const address = environment ?? item?.mcpUrl ?? item?.providerDomain ?? "";
  const approval = flow.approval;
  const adminApproval = approval && approval.reason !== "unfinished" ? approval : null;
  const approvalNote = approval?.reason === "unfinished" ? approval : null;
  const detailRows = item
    ? [
        item.description && item.description !== lead
          ? {
              key: "about",
              label: t("sessionMcpCapabilityCard.detailsAbout"),
              value: item.description,
            }
          : null,
        presentation?.permissionSummary
          ? {
              key: "access",
              label: t("sessionMcpCapabilityCard.detailsAccess"),
              value: presentation.permissionSummary,
            }
          : null,
        address
          ? { key: "address", label: t("sessionMcpCapabilityCard.detailsAddress"), value: address }
          : null,
        item.kind === "mcp" && !dynamics
          ? {
              key: "type",
              label: t("sessionMcpCapabilityCard.detailsType"),
              value: t("sessionMcpCapabilityCard.mcpServer"),
            }
          : null,
      ].filter((row): row is { key: string; label: string; value: string } => row !== null)
    : [];

  // Who can use a new connection: asked only where someone else could.
  const canShare = item !== null && !item.connectionRef && !personalOnly && !reconnecting;
  const ownershipChooser = canShare ? (
    <fieldset disabled={busy}>
      <legend>
        {ownershipCopy?.legend ?? t("sessionMcpCapabilityCard.whoCanUseThisConnection")}
      </legend>
      <label>
        <input
          type="radio"
          name={`${capabilityId}-ownership`}
          checked={ownership === "workspace"}
          onChange={() => flow.setOwnership("workspace")}
        />
        {t("sessionMcpCapabilityCard.everyoneInThisWorkspace")}
      </label>
      <label>
        <input
          type="radio"
          name={`${capabilityId}-ownership`}
          checked={ownership === "personal"}
          onChange={() => flow.setOwnership("personal")}
        />
        {t("sessionMcpCapabilityCard.onlyMe")}
      </label>
    </fieldset>
  ) : null;

  return (
    <SessionCapabilityFrame
      name={item?.name ?? name}
      subtitle={
        dialogSubtitle !== undefined ? "" : reconnectAccount || connectionCardSubtitle(item)
      }
      logo={logo ?? logoSrc ?? (item ? capabilityLogoFallback(item) : null)}
      icon={presentation?.icon}
      typeLabel={dialogSubtitle ?? (technical ? t("sessionMcpCapabilityCard.mcpServer") : "")}
      badge={technical ? t("sessionMcpCapabilityCard.mcpServer") : undefined}
      pending={pending}
      problem={checkFailed && !pending}
      description={
        pending
          ? t("sessionMcpCapabilityCard.checkingConnection")
          : checkFailed
            ? t("sessionMcpCapabilityCard.couldnTLoadConnectionDetails")
            : hostDescription || rationale || introduction || item?.description || ""
      }
      clampDescription={!hostDescription && Boolean(rationale)}
      skill={false}
      expanded={flow.expanded}
      complete={flow.complete}
      actionLabel={
        checkFailed
          ? t("sessionMcpCapabilityCard.retry")
          : useOwnLoginHere
            ? t("sessionMcpCapabilityCard.useMyNameHere", { name: item.name })
            : connected
              ? sessionId
                ? t("sessionMcpCapabilityCard.useInThisConversation")
                : t("sessionMcpCapabilityCard.connected")
              : reconnecting
                ? t("sessionMcpCapabilityCard.reconnect")
                : t("sessionMcpCapabilityCard.connect")
      }
      actionAriaLabel={
        checkFailed || useOwnLoginHere || connected
          ? undefined
          : reconnecting
            ? t("sessionMcpCapabilityCard.reconnectName", { name: item?.name ?? name })
            : t("sessionMcpCapabilityCard.connectName", { name: item?.name ?? name })
      }
      note={
        checkFailed
          ? ""
          : (ownLoginQuestion ??
            (sessionId
              ? t("sessionMcpCapabilityCard.returnToThisConversationAfterSigningIn")
              : t("sessionMcpCapabilityCard.returnHereAfterSigningIn")))
      }
      onOpen={
        checkFailed
          ? flow.recheck
          : useOwnLoginHere
            ? flow.useHere
            : // Which account is settled, so one press opens its sign-in.
              reconnecting && !connected
              ? flow.reconnect
              : flow.open
      }
      opensDialog={!useOwnLoginHere && !checkFailed}
      details={
        // Your own login comes first; a new connection for everyone stays a choice.
        useOwnLoginHere && canShare && !flow.expanded ? (
          <div className="og-session-capability-setup">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                flow.setOwnership("workspace");
                flow.open();
              }}
            >
              {t("sessionMcpCapabilityCard.connectAnAccountForEveryone")}
            </button>
          </div>
        ) : undefined
      }
      busy={(useOwnLoginHere || checkFailed) && busy}
      onClose={flow.close}
      dialogOnly={dialogOnly}
    >
      <div className="og-session-capability-setup">
        {flow.error ? <p role="alert">{flow.error}</p> : null}
        {flow.notice && !approval ? (
          <p role="status" className="og-session-capability-notice">
            {flow.notice}
          </p>
        ) : null}
        {!item ? (
          <>
            <p role="status">
              {busy
                ? t("sessionMcpCapabilityCard.loadingConnectionDetails")
                : t("sessionMcpCapabilityCard.connectionDetailsAreUnavailable")}
            </p>
            <button disabled={busy} onClick={flow.open}>
              {t("sessionMcpCapabilityCard.retry")}
            </button>
          </>
        ) : (
          <>
            {/* Signing in again needs no introduction to the service. */}
            {reconnecting ? null : <p>{lead}</p>}
            {abilities.length > 0 && !reconnecting ? (
              <div className="og-session-capability-abilities">
                <p>{t("sessionMcpCapabilityCard.onceConnectedTheAgentCan")}</p>
                <ul>
                  {abilities.map((ability) => (
                    <li key={ability.title}>{ability.title}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {busy ? (
              <div className="og-session-capability-waiting">
                <span aria-hidden className="og-session-capability-spinner" />
                <p role="status">
                  {waiting
                    ? t("sessionMcpCapabilityCard.finishSigningInWithName", { name: item.name })
                    : reconciling
                      ? t("sessionMcpCapabilityCard.finishingYourConnection")
                      : t("sessionMcpCapabilityCard.preparingYourConnection")}
                </p>
                {waiting ? (
                  <button
                    type="button"
                    className="og-session-capability-stop"
                    onClick={flow.stopWaiting}
                  >
                    {t("sessionMcpCapabilityCard.stopWaiting")}
                  </button>
                ) : null}
              </div>
            ) : flow.stepUp ? (
              // Connected, but turning it on waits for a passkey: that is the step.
              <button
                className="og-session-capability-primary"
                disabled={busy}
                onClick={flow.confirmStepUp}
              >
                {flow.stepUp.opened || !flow.stepUp.hostAction || !adminStepUp
                  ? t("sessionMcpCapabilityCard.tryAgain")
                  : flow.stepUp.passkeyRegistered
                    ? t("sessionMcpCapabilityCard.confirmItSYou")
                    : t("sessionMcpCapabilityCard.addAPasskey")}
              </button>
            ) : ownLoginQuestion && !flow.signInHost ? (
              // Your own login first: you already chose to connect your own
              // account, so the card doesn't ask who can use it. A shared
              // connection for everyone stays a choice where others could use it.
              <>
                <p className="og-session-capability-scope">{ownLoginQuestion}</p>
                <button
                  className="og-session-capability-primary"
                  disabled={busy || flow.view.busy}
                  onClick={flow.useHere}
                >
                  {t("sessionMcpCapabilityCard.useMyNameHere", { name: item.name })}
                </button>
                <button type="button" disabled={busy} onClick={flow.signIn}>
                  {t("sessionMcpCapabilityCard.connectADifferentAccount")}
                </button>
                {canShare ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => flow.setOwnership("workspace")}
                  >
                    {t("sessionMcpCapabilityCard.connectAnAccountForEveryone")}
                  </button>
                ) : null}
              </>
            ) : !connected && adminApproval && !flow.signInHost ? (
              // The organization has to approve first: that help is the step,
              // with signing in again as its last action.
              <OrganizationApprovalHelp
                approval={adminApproval}
                serviceName={item.name}
                retryDisabled={busy}
                onRetry={flow.signIn}
              />
            ) : !connected ? (
              <>
                {approvalNote ? (
                  <OrganizationApprovalHelp approval={approvalNote} serviceName={item.name} />
                ) : null}
                {flow.signInHost ? null : ownershipChooser}
                <p
                  className="og-session-capability-scope"
                  role={flow.signInHost ? "status" : undefined}
                >
                  {flow.signInHost
                    ? t("connectSetup.signInAtHost", { host: flow.signInHost })
                    : reconnecting
                      ? t("sessionMcpCapabilityCard.reconnectsTheSameAccount")
                      : personalOnly && ownership === "personal"
                        ? t("sessionMcpCapabilityCard.connectsYourOwnAccountOnly")
                        : ownershipCopy
                          ? ownership === "workspace"
                            ? ownershipCopy.workspace
                            : ownershipCopy.personal
                          : ownership === "workspace"
                            ? sessionId
                              ? t("sessionMcpCapabilityCard.thisConnectionWillBeAvailable")
                              : t("sessionMcpCapabilityCard.thisConnectionWillBeAvailable2")
                            : t("sessionMcpCapabilityCard.thisConnectionBelongsToYou")}
                </p>
                <button className="og-session-capability-primary" onClick={flow.signIn}>
                  {flow.retrySignIn
                    ? t("sessionMcpCapabilityCard.trySigningInAgain")
                    : (connectLabel ??
                      t("sessionMcpCapabilityCard.continueToName", { name: item.name }))}
                </button>
              </>
            ) : null}
            {connected && !busy ? (
              <>
                <p className="og-session-capability-scope">
                  {sessionId
                    ? t("sessionMcpCapabilityCard.yourAccountIsConnectedEnable")
                    : t("sessionMcpCapabilityCard.yourAccountIsConnected")}
                </p>
                <button
                  className="og-session-capability-primary"
                  disabled={busy || flow.view.busy}
                  onClick={flow.addHere}
                >
                  {sessionId
                    ? t("sessionMcpCapabilityCard.useInThisConversation")
                    : t("sessionMcpCapabilityCard.done")}
                </button>
              </>
            ) : null}
            {detailRows.length > 0 ? (
              <details className="og-session-capability-details">
                <summary>{t("sessionMcpCapabilityCard.details")}</summary>
                <dl>
                  {detailRows.map((row) => (
                    <div key={row.key}>
                      <dt>{row.label}</dt>
                      <dd>{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ) : null}
          </>
        )}
      </div>
    </SessionCapabilityFrame>
  );
}
