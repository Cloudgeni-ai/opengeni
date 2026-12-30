import { t } from "../../lib/console-text";
import {
  attachSessionCapability,
  continueAfterCapabilitySetup,
  prepareSessionCapabilityAccess,
  applySessionCapabilityAccess,
  type SessionCapabilityAccessPlan,
} from "./attach-session-capability";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SessionMcpCapabilityCard } from "../../../components/session-mcp-capability-card";
import { capabilityReconnectConnectionId } from "../../../auth-needed-presentation";
import { connectionCardSubtitle, showsMcpServerLabel } from "../../../components/mcp-server-label";
import { capabilityPresentation } from "../../../integration-presentation";
import { integrationDefinitionIdFromCapabilityId } from "@opengeni/contracts";
import { SessionIntegrationCapabilityCard } from "../../../components/session-integration-capability-card";
import "../../../../styles/connect.css";
import type { AuthNeededItem } from "../../../timeline";
import { CheckIcon, Loader2Icon, PlugIcon, WifiOffIcon } from "lucide-react";
import { useAppContext } from "../../app-context";
import { CodexSubscriptionsSurface } from "../../lib/app-surfaces";
import { Button } from "../../../ui/button";
import { Notice } from "../../../ui/notice";
import { SessionCapabilityFrame } from "../../../components/session-capability-frame";
import { capabilityLogoSource } from "./capability-logo-source";
import { DetailBody, type ConnectAction } from "./capability-detail-sheet";
import { performCapabilityAction } from "./perform-capability-action";
import { useCapabilitiesCatalog } from "./use-capabilities-catalog";
import {
  addedSetupServer,
  CheckingCapabilityCard,
  SessionCustomMcpCard,
} from "./session-custom-mcp-card";
import { SessionConnectInputsCard } from "./session-connect-inputs-card";
import {
  capabilityConnectPlan,
  capabilityErrorToast,
  connectionHealth,
} from "../../lib/capabilities";
import { userErrorText } from "../../../ui/api-error";
import { hasWorkspacePermission } from "../../lib/permissions";
import { canAdministerOrganization } from "../../lib/workspaces";
import { inChatCapabilitySetup } from "@opengeni/contracts/personal-integration-setup";
import { AuthNeededRow } from "../../../components/auth-needed-row";
import type { CapabilityCatalogItem, ResourceRef } from "../../types";
import type { ChatSendContext } from "./session-github-repositories";
import { SessionGitHubCapabilityCard } from "./session-github-card";
import { RepeatedMachineRequestNote, SessionMachineCapabilityCard } from "./session-machine-card";
import { SessionChromeCapabilityCard } from "./session-chrome-card";
import { SessionPersonalGitHubCapabilityCard } from "./session-personal-github-card";
import { PERSONAL_GITHUB_CAPABILITY_ID } from "@opengeni/contracts/personal-github";
import { useNobodyToShareWith } from "../../lib/workspace-sharing";
import { SessionPluginCapabilityCard } from "./session-plugin-card";
import { useSignInSiteConfirm } from "./sign-in-site-confirm";
import { usePage } from "../../lib/navigation";
import {
  connectionNotice,
  connectionNoticeCause,
  TRANSIENT_RECONNECT_INTERVAL_MS,
} from "../../../lib/transient-retry";
import { useCalmServiceFailure, useDeviceOnline } from "../../../lib/use-calm-service-failure";
import { isMaintenanceError } from "@opengeni/sdk";

/** The built-in card for connecting a person's own computer to this chat. */
export const CONNECTED_MACHINE_CAPABILITY_ID = "api:connected-machine";

/** The built-in tile and card that install the deployment's Excel add-in. */
export const EXCEL_ADDIN_CAPABILITY_ID = "api:excel-addin";

/** Recommendations carry identity and rationale, never connection configuration.
 * Expand against the current authenticated catalog before rendering any form. */
type SessionCapabilityCardProps = {
  visibility?: "private" | "workspace" | undefined;
  onConfigured?: (() => Promise<void>) | undefined;
  item: AuthNeededItem;
  workspaceId: string;
  sessionId: string;
  /** The chat's mounted resources, for cards that add a resource to this chat. */
  resources?: readonly ResourceRef[] | undefined;
  /** What a composer Send would carry now, for cards that send a human message. */
  sendContext?: (() => ChatSendContext) | undefined;
};

/**
 * An earlier card for a connection the agent asked for again further down.
 * The newer card is the live one, so this stays a single quiet line.
 */
export function RepeatedCapabilityRequestNote({ name }: { name: string }) {
  return (
    <p className="flex items-center gap-2 text-xs text-og-fg-muted">
      <PlugIcon aria-hidden className="size-3.5 shrink-0" />
      {`The agent asked to connect ${name}. It asked again below.`}
    </p>
  );
}

export function SessionCapabilityCard(props: SessionCapabilityCardProps) {
  const page = usePage();
  const context = useAppContext();
  const [registered, setRegistered] = useState<{
    id: string;
    restoreFocus: boolean;
    open: boolean;
  } | null>(null);
  const onRegistered = useCallback(
    (id: string, restoreFocus: boolean, open = false) => setRegistered({ id, restoreFocus, open }),
    [],
  );
  // Setup opens once, right after the person chose to connect; never again
  // when the card re-renders as another kind after the catalog reloads.
  const openedSetup = useCallback(
    () => setRegistered((current) => (current?.open ? { ...current, open: false } : current)),
    [],
  );
  // The added server last seen in the chat's catalog: a catalog read in
  // flight (another card refreshing it) never sends the card back to checking.
  const [knownAdded, setKnownAdded] = useState<string | null>(null);
  const setupRequest = props.item.setupRequest;
  // A server the agent asked to add that is in the workspace already is that
  // server's connection card from the first paint: opening the chat never
  // shows the add-server step before the card turns Connected.
  const addedId =
    setupRequest && !setupRequest.mcpSetup && !registered
      ? context.workspaceMcpCatalogLoadedSuccessfully
        ? (addedSetupServer(context.workspaceCapabilityCatalog, setupRequest.endpointUrl)?.id ??
          null)
        : knownAdded
      : null;
  if (addedId && addedId !== knownAdded) setKnownAdded(addedId);
  if (props.item.capability?.inputs?.length && !registered) {
    return (
      <SessionConnectInputsCard
        key={`${props.workspaceId}:${props.item.id}`}
        item={props.item}
        workspaceId={props.workspaceId}
        onRegistered={onRegistered}
      />
    );
  }
  const current =
    registered ?? (addedId ? { id: addedId, restoreFocus: false, open: false } : null);
  // Until the catalog has loaded, whether the server is added isn't known.
  if (
    setupRequest &&
    !setupRequest.mcpSetup &&
    !current &&
    context.workspaceMcpCatalogReady === false
  )
    return (
      <CheckingCapabilityCard
        name={setupRequest.name}
        subtitle={props.item.providerDomain}
        connection
      />
    );
  if (setupRequest && !current) {
    return (
      <SessionCustomMcpCard
        key={`${props.workspaceId}:${props.item.id}`}
        item={props.item}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        onConfigured={props.onConfigured}
        onRegistered={onRegistered}
      />
    );
  }
  const item = current
    ? {
        ...props.item,
        setupRequest: null,
        capability: {
          id: current.id,
          name: props.item.setupRequest?.name ?? props.item.capability!.name,
          kind: "mcp" as const,
          source: "manual" as const,
          action: "connect" as const,
          rationale: props.item.setupRequest?.rationale ?? props.item.capability!.rationale,
          requiredVariables: [],
        },
      }
    : props.item;
  const capability = item.capability;
  if (capability?.id === CONNECTED_MACHINE_CAPABILITY_ID) {
    // The same request was made again further down, where its card is live.
    if (item.askedAgainLater)
      return <RepeatedMachineRequestNote chrome={item.purpose === "chrome"} />;
    if (item.purpose === "chrome") {
      return (
        <SessionChromeCapabilityCard
          key={`${props.workspaceId}:${props.sessionId}`}
          item={item}
          workspaceId={props.workspaceId}
          sessionId={props.sessionId}
          sendContext={props.sendContext}
        />
      );
    }
    return (
      <SessionMachineCapabilityCard
        key={`${props.workspaceId}:${props.sessionId}`}
        item={item}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        sendContext={props.sendContext}
        onConfigured={props.onConfigured}
      />
    );
  }
  // The same connection was asked for again further down, where its card is live.
  if (capability && item.askedAgainLater)
    return <RepeatedCapabilityRequestNote name={capability.name} />;
  if (capability?.id === "api:github-app") {
    return (
      <SessionGitHubCapabilityCard
        key={`${props.workspaceId}:${props.sessionId}`}
        item={item}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        resources={props.resources}
        sendContext={props.sendContext}
        onConfigured={props.onConfigured}
      />
    );
  }
  if (capability?.id === PERSONAL_GITHUB_CAPABILITY_ID) {
    return (
      <SessionPersonalGitHubCapabilityCard
        key={`${props.workspaceId}:${props.sessionId}`}
        item={item}
        workspaceId={props.workspaceId}
      />
    );
  }
  // Until the chat's catalog has loaded, which card this is isn't known yet:
  // a quiet card with no action, rather than a card that reads everything
  // again on its own and may offer a step that isn't needed.
  if (capability && context.workspaceMcpCatalogReady === false)
    return <CheckingCapabilityCard name={capability.name} connection={capability.kind === "mcp"} />;
  const resolved = context.workspaceCapabilityCatalog.find((entry) => entry.id === capability?.id);
  const grant = context.accessContext?.workspaceGrants.find(
    (entry) => entry.workspaceId === props.workspaceId,
  );
  // The same rule the agent's setup tool and the embedded chat card use, so
  // this card never offers a connection the agent was told isn't possible.
  // Until the grant has loaded, offer the card; the API still enforces access.
  const setup =
    capability && grant
      ? inChatCapabilitySetup(
          grant,
          capability.id,
          resolved,
          context.workspaceMemberIntegrationSetup,
        )
      : undefined;
  if (setup?.kind === "unavailable") return <AuthNeededRow item={item} setupUnavailable />;
  if (capability?.kind === "plugin") {
    return (
      <SessionPluginCapabilityCard
        key={`${props.workspaceId}:${capability.id}`}
        item={item}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        onConfigured={props.onConfigured}
      />
    );
  }
  if (capability && integrationDefinitionIdFromCapabilityId(capability.id)) {
    return (
      <SessionIntegrationCapabilityCard
        client={context.client}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        capabilityId={capability.id}
        name={capability.name}
        rationale={capability.rationale}
        cardId={props.item.id}
        returnUrl={page.href()}
        onConfigured={props.onConfigured}
      />
    );
  }
  if (capability && resolved?.kind === "mcp" && resolved.authKind === "oauth2") {
    return (
      <SessionMcpCapabilityCard
        // Members without integration admin rights connect their own account,
        // and everything connected in a Personal workspace is its owner's alone.
        personalOnly={
          (setup?.kind === "card" && setup.personalOnly) ||
          context.workspaces.find((workspace) => workspace.id === props.workspaceId)?.kind ===
            "personal"
        }
        client={context.client}
        workspaceId={props.workspaceId}
        sessionId={props.sessionId}
        capabilityId={capability.id}
        name={capability.name}
        rationale={capability.rationale}
        reconnectConnectionId={capabilityReconnectConnectionId(item)}
        cardId={props.item.id}
        returnUrl={page.href()}
        onConfigured={props.onConfigured}
        openOnMount={current?.open ?? false}
        onOpenedOnMount={openedSetup}
      />
    );
  }
  return (
    <ScopedSessionCapabilityCard
      key={`${props.workspaceId}:${props.sessionId}:${capability!.id}`}
      {...props}
      item={item}
      restoreFocus={current?.restoreFocus ?? false}
      openSetup={current?.open ?? false}
      onOpenedSetup={openedSetup}
    />
  );
}

function ScopedSessionCapabilityCard({
  item,
  workspaceId,
  sessionId,
  onConfigured,
  restoreFocus = false,
  openSetup = false,
  onOpenedSetup,
}: SessionCapabilityCardProps & {
  restoreFocus?: boolean | undefined;
  /** Open setup at once: the person already chose to connect on the card before. */
  openSetup?: boolean | undefined;
  onOpenedSetup?: (() => void) | undefined;
}) {
  const context = useAppContext();
  const recommendation = item.capability!;
  const [expanded, setExpanded] = useState(false);
  const [complete, setComplete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resolvedItem, setResolvedItem] = useState<CapabilityCatalogItem | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  // Read with the card rather than the dialog, so the answer is known before
  // the person opens setup and the sharing question never flashes.
  const nobodyToShareWith = useNobodyToShareWith(context.client, workspaceId);
  useEffect(() => {
    if (!openSetup) return;
    // After the card that asked to connect is gone: a dialog opened while its
    // button still held focus would close again at once.
    const frame = requestAnimationFrame(() => {
      setExpanded(true);
      onOpenedSetup?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [openSetup, onOpenedSetup]);
  useEffect(() => {
    if (!restoreFocus) return;
    // The review dialog's opener is removed when the new connection card
    // replaces it. Focus the next actionable control after Radix closes it.
    const frame = requestAnimationFrame(() => opener.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [restoreFocus]);
  const catalogItem =
    resolvedItem ??
    context.workspaceCapabilityCatalog.find((entry) => entry.id === recommendation.id);
  const logo = catalogItem
    ? capabilityLogoSource(catalogItem, (path) => context.client.catalogAssetUrl(path))
    : null;
  const presentation = catalogItem ? capabilityPresentation(catalogItem.metadata) : undefined;
  const close = () => {
    setExpanded(false);
  };
  // Every in-card setup path (connect, API key, use an existing connection,
  // Codex Apps) ends here only after it verified the capability is enabled
  // and attached to this chat. Let the agent carry on with the request.
  const finish = () => {
    setComplete(true);
    close();
    continueAfterCapabilitySetup(context.client, workspaceId, sessionId, recommendation.id);
  };
  const skill = recommendation.kind === "skill";
  const excel = recommendation.id === EXCEL_ADDIN_CAPABILITY_ID;
  const apiKey = catalogItem ? capabilityConnectPlan(catalogItem).mode === "api_key" : false;
  return (
    <SessionCapabilityFrame
      name={catalogItem?.name ?? recommendation.name}
      subtitle={catalogItem ? connectionCardSubtitle(catalogItem) : item.providerDomain}
      logo={logo}
      icon={presentation?.icon}
      typeLabel={
        skill
          ? "Skill"
          : excel
            ? "Add-in"
            : recommendation.kind === "mcp"
              ? showsMcpServerLabel(catalogItem)
                ? "MCP server"
                : ""
              : "API"
      }
      badge={
        !skill && !excel && recommendation.kind === "mcp" && showsMcpServerLabel(catalogItem)
          ? "MCP server"
          : undefined
      }
      description={
        recommendation.rationale || presentation?.introduction || catalogItem?.description || ""
      }
      clampDescription={Boolean(recommendation.rationale)}
      skill={skill}
      expanded={expanded}
      complete={complete}
      actionLabel={
        excel
          ? "Add to Excel"
          : catalogItem?.enabled
            ? "Review"
            : skill
              ? "Review skill"
              : apiKey
                ? "Add API key"
                : "Connect"
      }
      actionAriaLabel={
        excel || catalogItem?.enabled || skill || apiKey
          ? undefined
          : `Connect ${catalogItem?.name ?? recommendation.name}`
      }
      note={
        excel
          ? "The add-in runs in your own Excel. Agents reach a workbook only while you have the add-in open in it."
          : skill
            ? "Skill content is reviewed separately from permission to use any integration."
            : apiKey
              ? "Add credentials in the protected form, not in a chat message."
              : // The card already says "You choose what to authorize"; say only what's next.
                "You'll return to this conversation after signing in."
      }
      onOpen={() => setExpanded(true)}
      onClose={close}
      busy={busy}
      opener={opener}
      cardRef={cardRef}
    >
      {recommendation.id === "mcp:codex_apps" ? (
        <SessionCodexAppsSetup
          busy={busy}
          setBusy={setBusy}
          workspaceId={workspaceId}
          sessionId={sessionId}
          onClose={close}
          onComplete={finish}
        />
      ) : (
        <SessionCapabilitySetup
          busy={busy}
          setBusy={setBusy}
          key={`${workspaceId}:${sessionId}:${recommendation.id}`}
          capabilityId={recommendation.id}
          onResolvedItem={setResolvedItem}
          onConfigured={onConfigured}
          workspaceId={workspaceId}
          sessionId={sessionId}
          onClose={close}
          onComplete={finish}
          nobodyToShareWith={nobodyToShareWith}
        />
      )}
    </SessionCapabilityFrame>
  );
}

function SessionCapabilitySetup({
  busy,
  setBusy,
  capabilityId,
  onResolvedItem,
  onConfigured,
  workspaceId,
  sessionId,
  onClose,
  onComplete,
  nobodyToShareWith,
}: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  capabilityId: string;
  onResolvedItem: (item: CapabilityCatalogItem) => void;
  onConfigured?: (() => Promise<void>) | undefined;
  workspaceId: string;
  sessionId: string;
  onClose: () => void;
  onComplete: () => void;
  nobodyToShareWith: boolean;
}) {
  const page = usePage();
  const context = useAppContext();
  const catalog = useCapabilitiesCatalog(workspaceId);
  const canReadConnections =
    context.accessContext === null
      ? null
      : hasWorkspacePermission(context.accessContext, workspaceId, "connections:read");
  const [error, setError] = useState<string | null>(null);
  const subjectId = context.accessContext?.subjectId ?? null;
  const [parentAccessReview, setParentAccessReview] = useState<{
    plan: SessionCapabilityAccessPlan;
    invocation: object;
  } | null>(null);
  const [authInspection, setAuthInspection] = useState<{
    id: string;
    url: string;
    kind: "oauth2" | "none" | "unknown";
    message?: string | undefined;
  } | null>(null);
  const [authInspectionRevision, setAuthInspectionRevision] = useState(0);
  const inFlight = useRef<object | null>(null);
  const scope = useRef({
    client: context.client,
    workspaceId,
    sessionId,
    canReadConnections,
    subjectId,
    authorityKey: catalog.authorityKey,
    alive: true,
  });
  if (
    scope.current.client !== context.client ||
    scope.current.workspaceId !== workspaceId ||
    scope.current.sessionId !== sessionId ||
    scope.current.canReadConnections !== canReadConnections ||
    scope.current.subjectId !== subjectId ||
    scope.current.authorityKey !== catalog.authorityKey
  ) {
    scope.current = {
      client: context.client,
      workspaceId,
      sessionId,
      canReadConnections,
      subjectId,
      authorityKey: catalog.authorityKey,
      alive: true,
    };
  }
  const parentAccessPlan =
    parentAccessReview?.invocation === scope.current ? parentAccessReview.plan : null;
  useEffect(() => {
    // StrictMode replays setup after cleanup. Give the replay a new owner:
    // reusing the retired object would either keep it dead or revive old work.
    if (!scope.current.alive) scope.current = { ...scope.current, alive: true };
    const activeScope = scope.current;
    setParentAccessReview(null);
    setBusy(false);
    void catalog.refresh();
    return () => {
      activeScope.alive = false;
    };
    // Refetch on a live read-grant change; the hook masks prior rows during render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    context.client,
    workspaceId,
    sessionId,
    canReadConnections,
    subjectId,
    catalog.authorityKey,
    setBusy,
  ]);
  // While Opengeni can't be reached, keep reloading the catalog until it
  // answers; a failure that outlasts a normal update shows as the problem it is.
  const catalogUpdating = useCalmServiceFailure(catalog.loadError);
  const online = useDeviceOnline();
  const catalogWaitCause = connectionNoticeCause({
    online,
    maintenance: isMaintenanceError(catalog.loadError),
  });
  const refreshCatalogRef = useRef(catalog.refresh);
  refreshCatalogRef.current = catalog.refresh;
  useEffect(() => {
    if (!catalogUpdating || catalog.loading) return;
    const timer = setTimeout(
      () => void refreshCatalogRef.current(),
      TRANSIENT_RECONNECT_INTERVAL_MS,
    );
    return () => clearTimeout(timer);
  }, [catalog.loadError, catalog.loading, catalogUpdating]);
  const rawItem = catalog.items.find((entry) => entry.id === capabilityId);
  const rawItemId = rawItem?.id;
  const inspectUrl = rawItem?.mcpUrl ?? rawItem?.endpointUrl;
  const needsAuthInspection =
    rawItem?.kind === "mcp" &&
    !rawItem.enabled &&
    capabilityConnectPlan(rawItem).mode === "setup_required" &&
    Boolean(inspectUrl);
  useEffect(() => {
    if (!needsAuthInspection || !rawItemId || !inspectUrl) return;
    let active = true;
    setAuthInspection(null);
    void context.client.inspectMcpAuthentication(workspaceId, inspectUrl).then(
      (result) => {
        if (active) setAuthInspection({ id: rawItemId, url: inspectUrl, ...result });
      },
      () => {
        if (active) setAuthInspection({ id: rawItemId, url: inspectUrl, kind: "unknown" });
      },
    );
    return () => {
      active = false;
    };
  }, [
    context.client,
    workspaceId,
    rawItemId,
    inspectUrl,
    needsAuthInspection,
    authInspectionRevision,
  ]);
  const item = useMemo(() => {
    if (!rawItem || !needsAuthInspection) return rawItem;
    const inspection =
      authInspection?.id === rawItem.id && authInspection.url === inspectUrl
        ? authInspection.kind
        : "checking";
    return {
      ...rawItem,
      authKind:
        inspection === "oauth2"
          ? ("oauth2" as const)
          : inspection === "none"
            ? ("none" as const)
            : null,
      metadata: {
        ...rawItem.metadata,
        authDiscovery: inspection,
        authDiscoveryMessage: inspection === "unknown" ? authInspection?.message : undefined,
      },
    };
  }, [rawItem, needsAuthInspection, inspectUrl, authInspection]);
  useEffect(() => {
    if (item) onResolvedItem(item);
  }, [item, onResolvedItem]);
  const refreshRuntime = useCallback(() => {
    void context.refreshWorkspaceMcpServers(workspaceId);
  }, [context, workspaceId]);
  const { confirmSignIn, signInSiteDialog } = useSignInSiteConfirm();
  async function act(action: ConnectAction) {
    if (!item) return;
    const invocation = scope.current;
    if (inFlight.current === invocation) return;
    inFlight.current = invocation;
    setBusy(true);
    setError(null);
    setParentAccessReview(null);
    const current = () => scope.current === invocation && invocation.alive;
    try {
      await performCapabilityAction(
        {
          client: context.client,
          workspaceId,
          item,
          connections: catalog.connectionsLoadFailed ? null : catalog.connections,
          canManageSkills: hasWorkspacePermission(
            context.accessContext,
            workspaceId,
            "documents:manage",
          ),
          refresh: catalog.refresh,
          onRuntimeChanged: () => {
            if (current()) refreshRuntime();
          },
          onComplete: async () => {
            if (!current()) return;
            const updated = (await context.client.listCapabilities(workspaceId)).items.find(
              (entry) => entry.id === item.id,
            );
            if (!current()) return;
            if (!updated?.enabled)
              throw new Error("Setup could not be verified. Refresh and try again.");
            const plan = await prepareSessionCapabilityAccess(
              t,
              context.client,
              workspaceId,
              sessionId,
              updated,
              current,
            );
            if (!current()) return;
            if (plan.sessions.some((chat) => chat.id !== sessionId && chat.request)) {
              setParentAccessReview({ plan, invocation });
              return;
            }
            await applySessionCapabilityAccess(t, context.client, plan, current);
            await onConfigured?.();
            if (current()) onComplete();
          },
          onSkillRemoval: () => {
            throw new Error(
              "Use the workspace Skill controls to review removal and its other owners.",
            );
          },
          returnPathFor: (id) =>
            `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}?capability_auth=${encodeURIComponent(id)}`,
          redirect: (url) => {
            if (current()) page.assign(url);
          },
          confirmSignIn,
        },
        action,
      );
    } catch (failure) {
      // A credential may have committed before enabling failed. Reconcile before
      // offering Retry so it reuses that row instead of minting a duplicate.
      if (current()) await catalog.refresh();
      if (current()) setError(capabilityErrorToast(failure, "Couldn't complete setup").description);
    } finally {
      if (inFlight.current === invocation) inFlight.current = null;
      if (current()) setBusy(false);
    }
  }
  async function useConnected() {
    if (!item) return;
    const invocation = scope.current;
    if (inFlight.current === invocation) return;
    inFlight.current = invocation;
    setBusy(true);
    setError(null);
    const current = () => scope.current === invocation && invocation.alive;
    try {
      const plan =
        parentAccessPlan ??
        (await prepareSessionCapabilityAccess(
          t,
          context.client,
          workspaceId,
          sessionId,
          item,
          current,
        ));
      if (!current()) return;
      if (
        !parentAccessPlan &&
        plan.sessions.some((chat) => chat.id !== sessionId && chat.request)
      ) {
        setParentAccessReview({ plan, invocation });
        return;
      }
      await applySessionCapabilityAccess(t, context.client, plan, current);
      if (current()) setParentAccessReview(null);
      if (current()) await onConfigured?.();
      if (current()) onComplete();
    } catch (failure) {
      if (current()) {
        setParentAccessReview(null);
        setError(`Couldn't add this connection. ${userErrorText(failure, "Try again.")}`);
      }
    } finally {
      if (inFlight.current === invocation) inFlight.current = null;
      if (current()) setBusy(false);
    }
  }
  const ownsActionRow =
    !catalog.loadError && item && !item.enabled && (item.kind === "skill" || item.kind === "mcp");
  const health = item
    ? connectionHealth(item, catalog.accounts ?? [], catalog.accounts !== null)
    : null;
  return (
    <div className="p-6 sm:p-8">
      {signInSiteDialog}
      {catalog.loading && !item ? (
        <p role="status" className="flex items-center gap-2 text-sm text-og-fg-muted">
          <Loader2Icon className="size-4 animate-og-tw-spin" />
          Loading connection details…
        </p>
      ) : catalogUpdating && !item ? (
        <p role="status" className="flex items-center gap-2 text-sm text-og-fg-muted">
          {/* Offline waits on the device, so nothing spins. */}
          {catalogWaitCause === "offline" ? (
            <WifiOffIcon aria-hidden="true" className="size-4 shrink-0" />
          ) : (
            <Loader2Icon
              aria-hidden="true"
              className="size-4 animate-og-tw-spin motion-reduce:animate-none"
            />
          )}
          {connectionNotice(t, catalogWaitCause)}
        </p>
      ) : catalog.loadError || !item ? (
        <Notice
          tone="failed"
          action={
            <Button size="sm" onClick={() => void catalog.refresh()}>
              Retry
            </Button>
          }
        >
          {catalog.loadError
            ? "Couldn't load the connected tool catalog."
            : "This recommendation is no longer in the current catalog."}
        </Notice>
      ) : (
        <DetailBody
          workspaceId={workspaceId}
          setupOnly
          showIdentity={false}
          onCancel={ownsActionRow ? onClose : undefined}
          item={item}
          health={connectionHealth(item, catalog.accounts ?? [], catalog.accounts !== null)}
          logoSrc={capabilityLogoSource(item, (path) => context.client.catalogAssetUrl(path))}
          busy={busy}
          errorMessage={error}
          socialConnections={catalog.socialConnections}
          canManageSocial={hasWorkspacePermission(
            context.accessContext,
            workspaceId,
            "connections:write",
          )}
          canManageSkills={hasWorkspacePermission(
            context.accessContext,
            workspaceId,
            "documents:manage",
          )}
          canUpdateOrganizationSkills={canAdministerOrganization({
            accessContext: context.accessContext,
            clientConfig: context.clientConfig,
            accountId: context.accessContext.workspaceGrants.find(
              (grant) => grant.workspaceId === workspaceId,
            )?.accountId,
          })}
          onAction={(action) => void act(action)}
          nobodyToShareWith={nobodyToShareWith}
          onRetryAuthInspection={
            needsAuthInspection
              ? () => {
                  setAuthInspection(null);
                  setAuthInspectionRevision((revision) => revision + 1);
                }
              : undefined
          }
        />
      )}
      {parentAccessPlan && item ? (
        <Notice tone="waiting" live="polite">
          <p>
            This chat inherits its tool access from its parent. To add {item.name}, enable its tools
            in these parent chats first:
          </p>
          <ul className="mt-2 list-disc pl-5">
            {parentAccessPlan.sessions
              .filter((chat) => chat.id !== sessionId && chat.request)
              .map((chat) => (
                <li key={chat.id}>
                  <a
                    className="underline"
                    href={`/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(chat.id)}`}
                  >
                    {chat.title || "Parent chat"}
                  </a>
                </li>
              ))}
          </ul>
          <p className="mt-2">
            Confirming adds {item.name}'s tools to these chats and this chat. Parent chats and
            future children can then use them. Existing tool choices are preserved; workspace
            defaults become chat-specific selections where needed. Current turns keep their accepted
            access.
          </p>
          <p className="mt-2">
            Updates are saved separately. If a later update fails, approved parent changes may
            already be saved.
          </p>
        </Notice>
      ) : null}
      <div className="mt-2 flex justify-end gap-2">
        {!ownsActionRow ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        ) : null}
        {item?.enabled && health?.state !== "attention" && health?.state !== "unverified" ? (
          <Button size="sm" disabled={busy} onClick={() => void useConnected()}>
            {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <CheckIcon />}
            {parentAccessPlan ? "Enable in parents and add tools" : "Add tools"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function SessionCodexAppsSetup({
  busy,
  setBusy,
  workspaceId,
  sessionId,
  onClose,
  onComplete,
}: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  workspaceId: string;
  sessionId: string;
  onClose: () => void;
  onComplete: () => void;
}) {
  const context = useAppContext();
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(
    () => () => {
      active.current = false;
    },
    [],
  );
  async function useApps() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const catalog = await context.client.listCapabilities(workspaceId);
      const item = catalog.items.find((entry) => entry.id === "mcp:codex_apps");
      if (!active.current) return;
      if (!item?.enabled || !item.runtime.available)
        throw new Error("Choose an active subscription for Codex Apps before continuing.");
      await attachSessionCapability(
        t,
        context.client,
        workspaceId,
        sessionId,
        item,
        () => active.current,
      );
      await context.refreshWorkspaceMcpServers(workspaceId);
      if (active.current) onComplete();
    } catch (failure) {
      if (active.current)
        setError(
          `Couldn't enable Apps in this conversation. ${userErrorText(failure, "Try again.")}`,
        );
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <div className="p-6 sm:p-8">
      <Suspense fallback={<p role="status">Loading connection controls…</p>}>
        <CodexSubscriptionsSurface
          workspaceId={workspaceId}
          canManage={hasWorkspacePermission(
            context.accessContext,
            workspaceId,
            "connections:write",
          )}
        />
      </Suspense>
      {error ? <Notice tone="failed">{error}</Notice> : null}
      <div className="mt-2 flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void useApps()}>
          {busy ? <Loader2Icon className="animate-og-tw-spin" /> : <CheckIcon />}Use in this
          conversation
        </Button>
      </div>
    </div>
  );
}
