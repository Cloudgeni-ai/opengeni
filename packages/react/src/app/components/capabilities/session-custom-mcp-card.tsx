import { useEffect, useRef, useState } from "react";
import type { AuthNeededItem } from "../../../timeline";
import { addedSetupServer } from "../../../components/conversation-capability-connect";
import { t } from "../../lib/console-text";
import { useAppContext } from "../../app-context";
import { apiErrorFacts, userErrorText } from "../../../ui/api-error";
import { canAddWorkspaceIntegrations, hasWorkspacePermission } from "../../lib/permissions";
import { Button } from "../../../ui/button";
import { Input } from "../../../ui/input";
import { Label } from "../../../ui/label";
import { SessionCapabilityFrame } from "../../../components/session-capability-frame";
import { PreparedMcpSetupCard } from "./prepared-mcp-setup-card";
import { bundledServiceLogo } from "../../../connection-service-presentation";
import { proposedServerLogo } from "./capability-logo-source";
import {
  MICROSOFT_DYNAMICS_CONNECTION_NAME,
  microsoftDynamicsProductForMcpUrl,
} from "@opengeni/contracts/microsoft-dynamics";

type Props = {
  item: AuthNeededItem;
  workspaceId: string;
  sessionId: string;
  onConfigured?: (() => Promise<void>) | undefined;
  onRegistered: (id: string, restoreFocus: boolean, openSetup?: boolean) => void;
};

export { addedSetupServer };

/** A proposed URL is untrusted display data until the human submits this form.
 * Creation uses the ordinary human-only Capabilities endpoint; the existing
 * capability card then handles authentication, enabling, and session selection. */
export function SessionCustomMcpCard(props: Props) {
  const context = useAppContext();
  if (props.item.setupRequest?.mcpSetup)
    return (
      <PreparedMcpSetupCard
        {...props}
        client={context.client}
        actorId={context.accessContext?.subjectId ?? ""}
        canConfigure={hasWorkspacePermission(
          context.accessContext,
          props.workspaceId,
          "connections:write",
        )}
      />
    );
  if (microsoftDynamicsProductForMcpUrl(props.item.setupRequest!.endpointUrl))
    return <MicrosoftDynamicsCard {...props} />;
  return <LegacyCustomMcpCard {...props} />;
}

/**
 * A Microsoft Dynamics environment the person named: it is Microsoft's own
 * service with a reviewed sign-in, so there is no server to review. Connect
 * adds the environment and opens its sign-in at once.
 */
function MicrosoftDynamicsCard({ item, workspaceId, onRegistered }: Props) {
  const context = useAppContext();
  const proposal = item.setupRequest!;
  const endpointUrl = proposal.endpointUrl;
  const host = new URL(endpointUrl).hostname;
  const [busy, setBusy] = useState(false);
  // Whether the environment is added already isn't known until the catalog
  // is read: no Connect before then.
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canManage = canAddWorkspaceIntegrations(
    context.accessContext,
    workspaceId,
    context.workspaceMemberIntegrationSetup,
  );
  const existing = async () =>
    addedSetupServer((await context.client.listCapabilities(workspaceId)).items, endpointUrl);
  useEffect(() => {
    let active = true;
    // Once added, this card is the environment's ordinary connection card.
    void context.client
      .listCapabilities(workspaceId)
      .then((catalog) => {
        const found = addedSetupServer(catalog.items, endpointUrl);
        if (active && found) onRegistered(found.id, false);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [context.client, workspaceId, endpointUrl, onRegistered]);

  async function connect() {
    if (busy || checking || !canManage) return;
    setBusy(true);
    setError(null);
    try {
      const found = await existing();
      const id =
        found?.id ??
        (
          await context.client.createCapability(workspaceId, {
            kind: "mcp",
            source: "manual",
            name: MICROSOFT_DYNAMICS_CONNECTION_NAME,
            endpointUrl,
          })
        ).id;
      // The chat reads the new entry from the workspace catalog: reload it
      // first, so the card that follows is the environment's sign-in.
      await context.refreshWorkspaceMcpServers(workspaceId).catch(() => undefined);
      onRegistered(id, false, true);
    } catch (failure) {
      // A lost response may still have added it: look again before retrying.
      const found = await existing().catch(() => undefined);
      if (found) {
        await context.refreshWorkspaceMcpServers(workspaceId).catch(() => undefined);
        onRegistered(found.id, false, true);
        return;
      }
      setError(`Couldn't connect. ${userErrorText(failure)}`);
    } finally {
      setBusy(false);
    }
  }

  if (checking)
    return (
      <CheckingCapabilityCard
        connection
        name={MICROSOFT_DYNAMICS_CONNECTION_NAME}
        subtitle={host}
        logo={bundledServiceLogo({ id: "", mcpUrl: endpointUrl })}
      />
    );
  return (
    <SessionCapabilityFrame
      name={MICROSOFT_DYNAMICS_CONNECTION_NAME}
      subtitle={host}
      logo={bundledServiceLogo({ id: "", mcpUrl: endpointUrl })}
      typeLabel=""
      description={error ?? proposal.rationale}
      clampDescription={!error}
      skill={false}
      expanded={false}
      complete={false}
      actionLabel="Connect"
      actionAriaLabel={`Connect ${MICROSOFT_DYNAMICS_CONNECTION_NAME}`}
      opensDialog={false}
      note="Sign in with your Microsoft work account."
      onOpen={() => void connect()}
      onClose={() => undefined}
      busy={busy}
      actionUnavailable={
        canManage
          ? undefined
          : `Ask a workspace admin to add ${MICROSOFT_DYNAMICS_CONNECTION_NAME}. Then you can sign in here.`
      }
    />
  );
}

/**
 * A card whose state isn't known yet (a requested server whose catalog check
 * hasn't answered, a capability before its chat's catalog loads): its name and
 * a quiet line, never an action the check may show isn't needed.
 */
export function CheckingCapabilityCard({
  name,
  connection,
  subtitle = "",
  logo = null,
}: {
  name: string;
  connection: boolean;
  subtitle?: string | undefined;
  logo?: string | null | undefined;
}) {
  return (
    <SessionCapabilityFrame
      name={name}
      subtitle={subtitle}
      logo={logo}
      typeLabel=""
      description={
        connection
          ? t("sessionMcpCapabilityCard.checkingConnection")
          : t("sessionCapabilityFrame.checking")
      }
      skill={false}
      expanded={false}
      complete={false}
      actionLabel=""
      note=""
      onOpen={ignore}
      onClose={ignore}
      pending
    />
  );
}

const ignore = () => undefined;

function LegacyCustomMcpCard({ item, workspaceId, onRegistered }: Props) {
  const context = useAppContext();
  const proposal = item.setupRequest!;
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState(proposal.name);
  const [url, setUrl] = useState(proposal.endpointUrl);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const chatCatalog = useRef(context.workspaceCapabilityCatalog);
  chatCatalog.current = context.workspaceCapabilityCatalog;
  const refreshChatCatalog = context.refreshWorkspaceMcpServers;
  useEffect(() => {
    let active = true;
    // Read-only lookup lets anyone return to the existing connection card after
    // someone adds the server; only a human who may add integrations creates it.
    void context.client
      .listCapabilities(workspaceId)
      .then(async (catalog) => {
        if (!active) return;
        const existing = addedSetupServer(catalog.items, proposal.endpointUrl);
        if (!existing) return;
        // Added since the chat read its catalog (in another tab or on another
        // device): read it again first, so the card that follows is the
        // server's own connection card with its real state, not a generic one.
        if (!chatCatalog.current.some((entry) => entry.id === existing.id))
          await refreshChatCatalog(workspaceId).catch(() => undefined);
        if (active) onRegistered(existing.id, expandedRef.current);
      })
      .catch(() => {
        // Submission reads the catalog again and reports any uncertainty.
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [context.client, workspaceId, proposal.endpointUrl, onRegistered, refreshChatCatalog]);
  const canManage = canAddWorkspaceIntegrations(
    context.accessContext,
    workspaceId,
    context.workspaceMemberIntegrationSetup,
  );
  const validUrl = (() => {
    try {
      const parsed = new URL(url.trim());
      return (
        parsed.protocol === "https:" &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash &&
        !parsed.search
      );
    } catch {
      return false;
    }
  })();

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || checking || !canManage || !name.trim() || !validUrl) return;
    setBusy(true);
    setError(null);
    try {
      // A replayed card, or an uncertain creation response, must not write a
      // second catalog row when the endpoint is already present.
      const existing = addedSetupServer(
        (await context.client.listCapabilities(workspaceId)).items,
        url.trim(),
      );
      if (existing) {
        onRegistered(existing.id, true);
        return;
      }
      const created = await context.client.createCapability(workspaceId, {
        kind: "mcp",
        source: "manual",
        name: name.trim(),
        endpointUrl: url.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      onRegistered(created.id, true);
    } catch (failure) {
      // Read back before offering a retry: the write may have committed even
      // if the response was lost. Never silently repeat an uncertain POST.
      try {
        const matching = addedSetupServer(
          (await context.client.listCapabilities(workspaceId)).items,
          url.trim(),
        );
        if (matching) {
          onRegistered(matching.id, true);
          return;
        }
      } catch {
        // Preserve the uncertainty in the visible error below.
      }
      // A refusal or a rejected field is final, so say what to change. Anything
      // else (a lost response, a server failure) may have committed.
      const status = apiErrorFacts(failure).status;
      setError(
        status !== undefined && status < 500
          ? `Couldn't add this server. ${userErrorText(failure)}`
          : "Couldn't confirm this server was added. Check Connections before trying again; the request may have succeeded.",
      );
    } finally {
      setBusy(false);
    }
  }

  // The server may be added already (the card then becomes its connection
  // card): no Review server until the catalog says it isn't. A failed read
  // still ends the check; submitting reads again.
  // Not in the catalog yet: the bundled mark or site icon of its own address.
  const logo = proposedServerLogo(proposal.endpointUrl);
  if (checking && !expanded)
    return (
      <CheckingCapabilityCard
        name={proposal.name}
        subtitle={item.providerDomain}
        logo={logo}
        connection
      />
    );
  return (
    <SessionCapabilityFrame
      name={proposal.name}
      subtitle={item.providerDomain}
      logo={logo}
      typeLabel="MCP server"
      description={proposal.rationale}
      clampDescription
      skill={false}
      expanded={expanded}
      complete={false}
      actionLabel="Review server"
      note="Review the server address before adding it. Setup will ask for any required credentials separately."
      onOpen={() => setExpanded(true)}
      onClose={() => setExpanded(false)}
      busy={busy}
    >
      <form className="og-session-capability-setup" onSubmit={(event) => void submit(event)}>
        <p className="text-sm text-og-fg-muted">
          This server was suggested by the agent. Check that you trust its address before adding it
          to this workspace.
        </p>
        <div className="grid gap-1.5">
          <Label htmlFor={`mcp-name-${item.id}`}>Name</Label>
          <Input
            id={`mcp-name-${item.id}`}
            value={name}
            maxLength={256}
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`mcp-url-${item.id}`}>Server URL</Label>
          <Input
            id={`mcp-url-${item.id}`}
            type="url"
            inputMode="url"
            value={url}
            maxLength={2048}
            onChange={(event) => setUrl(event.target.value)}
            aria-describedby={`mcp-url-help-${item.id}`}
          />
          <p id={`mcp-url-help-${item.id}`} className="text-xs text-og-fg-muted">
            HTTPS only. No query parameters or secrets in the URL; add credentials in the next step.
            Tools may receive data you choose to share.
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`mcp-description-${item.id}`}>Description (optional)</Label>
          <Input
            id={`mcp-description-${item.id}`}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What this connection is for"
          />
        </div>
        {!canManage ? (
          <p role="status" className="text-sm text-og-fg-muted">
            Someone who can add connections here needs to add this server. You can share its URL
            with them.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-og-danger">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setExpanded(false)}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={!canManage || !name.trim() || !validUrl || busy || checking}
          >
            {busy ? "Adding…" : checking ? "Checking…" : "Add MCP server"}
          </Button>
        </div>
      </form>
    </SessionCapabilityFrame>
  );
}
