import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useMemo,
  useCallback,
  type ReactNode,
} from "react";
import {
  NativeConnectSetup,
  type NativeConnectRequest,
} from "@opengeni/react/app/components/capabilities/native-connect-setup";
import type { ConnectAttempt } from "@opengeni/connect";
import { toast } from "sonner";
import { userErrorText } from "@opengeni/react/ui/api-error";

import type {
  IntegrationAccessItem,
  IntegrationChip,
  IntegrationFooter,
  IntegrationMark,
  IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { ConnectionOwnershipDialog } from "@opengeni/react/app/components/capabilities/connection-ownership-selector";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  canAddWorkspaceIntegrations,
  canChangeWorkspaceIntegrations,
  canManageWorkspaceIntegrations,
} from "@opengeni/react/app/lib/permissions";
import type {
  ApiIntegrationInstallationSummary,
  ConnectionOwnership,
  IntegrationDefinitionSummary,
} from "@opengeni/react/app/types";

/**
 * The curated multi-instance ApiIntegration mechanism (Outlook Mail/Calendar/
 * Contacts, OneDrive, extra Google Drive accounts): every curated
 * `IntegrationDefinition` here is OAuth2-only. New setup uses the shared durable
 * Connect controller and explicit operation review, retaining exact named
 * instance/version selection.
 */

// The per-account facets surface is a large, rarely-opened control plane
// (Inbound triggers, Delivery destinations, Identity links). Keep it out of
// the Capabilities route's first chunk.
const IntegrationAccountFacets = lazy(async () => {
  const module = await import("@/components/capabilities/integration-account-facets");
  return { default: module.IntegrationAccountFacets };
});

/**
 * Finishes, in the background, any built-in integration setup the person
 * left with a saved account but no tools (the app closed before the last
 * step), then says so. Mount once in the Capabilities route.
 */
export function useFinishUnfinishedConnectSetups({
  workspaceId,
  refresh,
  onRuntimeChanged,
}: {
  workspaceId: string;
  refresh: () => Promise<void>;
  onRuntimeChanged: () => void;
}) {
  const client = useAppContext().client;
  const latest = useRef({ refresh, onRuntimeChanged });
  latest.current = { refresh, onRuntimeChanged };
  useEffect(() => {
    const transport = client.connectTransport();
    if (!transport.finishUnfinished) return;
    // Not cancelled on leaving: the server finishes either way, and the
    // person still hears that it did. Only this page's refresh stops.
    let shown = true;
    void transport
      .finishUnfinished(workspaceId)
      .then(async (completed) => {
        if (completed.length === 0) return;
        for (const attempt of completed)
          toast.success(`${attempt.installationTarget?.displayName ?? "Account"} connected`);
        if (!shown) return;
        latest.current.onRuntimeChanged();
        await latest.current.refresh();
      })
      // Nothing to tell: anything left stays saved for the next visit.
      .catch(() => undefined);
    return () => {
      shown = false;
    };
  }, [client, workspaceId]);
}

export type ApiIntegrationAccountsController = {
  accounts: ApiIntegrationInstallationSummary[];
  accessItems: IntegrationAccessItem[];
  connected: boolean;
  needsAttention: boolean;
  busy: boolean;
  /** Open durable account setup and explicit operation review. */
  addAccount: () => void;
  /** Every account's currently discovered tool names, deduplicated. */
  tools: string[];
  /** Confirm-before-destroy dialog for per-account removal; render once per adapter. */
  dialogs: ReactNode;
};

/**
 * One provider's account roster folded from the curated ApiIntegration
 * mechanism: N `ApiIntegrationInstallationSummary` rows sharing one
 * `definitionId` become one row's rolled-up chip plus one "Connected
 * accounts" Access-block item per account. Each account entry keeps its own
 * Reconnect, Remove, and per-instance facets surface, all scoped to exactly
 * that `instanceKey`.
 */
export function useApiIntegrationAccounts({
  workspaceId,
  definitionId,
  definitions,
  instances,
  canManage,
  canAdd = canManage,
  canChange = canManage,
  ownership = "workspace",
  personalOnly = false,
  refresh,
  onRuntimeChanged,
  refreshRevision = 0,
}: {
  workspaceId: string;
  definitionId: string;
  definitions: IntegrationDefinitionSummary[];
  instances: ApiIntegrationInstallationSummary[];
  /** Remove accounts and configure their sources (members). */
  canManage: boolean;
  /** Add an account (members, unless their organization keeps it for admins). */
  canAdd?: boolean;
  /** Reconnect a shared account that is already set up (integration admins). */
  canChange?: boolean;
  ownership?: ConnectionOwnership;
  /** This provider accepts only user-owned grants for new accounts. */
  personalOnly?: boolean;
  /** Reload the workspace catalog after a mutation. */
  refresh?: () => Promise<void>;
  onRuntimeChanged?: () => void;
  /** Bumped by the owning route after every successful catalog load. */
  refreshRevision?: number;
}): ApiIntegrationAccountsController {
  const context = useAppContext();
  const client = context.client;
  const connectTransport = useMemo(() => client.connectTransport(), [client]);
  const [connectRequest, setConnectRequest] = useState<NativeConnectRequest | null>(null);
  const [newConnection, setNewConnection] = useState<NativeConnectRequest | null>(null);
  const connectName = definitions.find((candidate) => candidate.id === definitionId)?.name;
  const completeConnect = useCallback(
    (attempt: ConnectAttempt) => {
      // Setup can finish after its dialog closed: leave a newer one open.
      setConnectRequest((current) =>
        current &&
        current.installationTarget?.instanceKey !== attempt.installationTarget?.instanceKey
          ? current
          : null,
      );
      toast.success(
        `${attempt.installationTarget?.displayName ?? connectName ?? "Account"} connected`,
      );
      void refresh?.().catch(() => toast.error("Couldn't refresh connected tools"));
      onRuntimeChanged?.();
    },
    [refresh, onRuntimeChanged, connectName],
  );
  useEffect(() => {
    setConnectRequest(null);
    setNewConnection(null);
  }, [workspaceId, context.accessContext.subjectId]);
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<{
    instance: ApiIntegrationInstallationSummary;
    removesDefinition: boolean;
  } | null>(null);
  const definition = definitions.find((candidate) => candidate.id === definitionId) ?? null;
  const accounts = instances.filter((instance) => instance.definitionId === definitionId);

  // A member reconnects only their own account; a shared one stays with admins.
  const canReconnect = (account: ApiIntegrationInstallationSummary) =>
    canChange || (canManage && account.ownership === "personal");
  // The server says who may remove each account: admins remove any, a member
  // only one they added. An older server omits it.
  const canRemove = (account: ApiIntegrationInstallationSummary) => account.canRemove ?? canManage;

  async function startAdd(existing: ApiIntegrationInstallationSummary | null) {
    if (!definition || busy || !(existing ? canReconnect(existing) : canAdd)) return;
    setBusy(true);
    try {
      const instanceKey = existing?.instanceKey ?? `account-${crypto.randomUUID()}`;
      const displayName = existing
        ? existing.displayName
        : accounts.length === 0
          ? definition.name
          : `${definition.name} - Account ${accounts.length + 1}`;
      const request: NativeConnectRequest = {
        scope: { workspaceId, transport: connectTransport },
        providerId: definitionId,
        ownership: existing && existing.ownership !== "none" ? existing.ownership : ownership,
        returnUrl: window.location.href,
        idempotencyKey: crypto.randomUUID(),
        ...(existing?.connectionId ? { reconnectAccountId: existing.connectionId } : {}),
        installationTarget: {
          instanceKey,
          displayName,
          ...(existing ? { expectedInstanceVersion: existing.instanceVersion } : {}),
        },
      };
      if (existing || personalOnly) setConnectRequest(request);
      else setNewConnection(request);
      setBusy(false);
    } catch (error) {
      setBusy(false);
      toast.error("Couldn't start account connection", {
        description: userErrorText(error),
      });
    }
  }

  // Removal is per exact instance: the preview says whether the now-unused
  // shared definition goes with it, and the authenticated Connection is always
  // retained so another instance (or a reconnect) can still use it.
  async function previewRemove(instance: ApiIntegrationInstallationSummary) {
    if (!canRemove(instance) || busy) return;
    setBusy(true);
    try {
      const preview = await client.previewApiIntegrationUninstall(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
      );
      setRemoveTarget({ instance, removesDefinition: preview.removesDefinition });
    } catch (error) {
      toast.error("Couldn't inspect removal impact", {
        description: userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  }

  async function removeAccount(): Promise<boolean> {
    if (!removeTarget) return false;
    const { instance } = removeTarget;
    setBusy(true);
    try {
      await client.uninstallApiIntegration(
        workspaceId,
        instance.capabilityId,
        instance.instanceKey,
        {
          expectedInstallationVersion: instance.installationVersion,
          expectedInstanceVersion: instance.instanceVersion,
        },
      );
      setRemoveTarget(null);
      await refresh?.();
      onRuntimeChanged?.();
      toast.success(`${instance.displayName} removed`, {
        description: "Its Connection was retained and can be reused or disconnected separately.",
      });
      return true;
    } catch (error) {
      toast.error("Couldn't remove this account", {
        description: userErrorText(error),
      });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const facetCount = definition?.facets.length ?? 0;

  const accessItems: IntegrationAccessItem[] = accounts.map((account) => ({
    id: account.instanceKey,
    name: account.displayName,
    // An account carried in from another workspace is managed there.
    meta: account.personalExtension
      ? `From ${account.personalExtension.originWorkspaceName}`
      : account.connected
        ? undefined
        : "Needs attention",
    status: account.connected ? "ok" : "warn",
    ...(canManage && !account.personalExtension
      ? {
          actions: [
            ...(account.connected || !canReconnect(account)
              ? []
              : [{ label: "Reconnect", onClick: () => void startAdd(account), disabled: busy }]),
            ...(canRemove(account)
              ? [
                  {
                    label: "Remove",
                    onClick: () => void previewRemove(account),
                    disabled: busy,
                    destructive: true,
                  },
                ]
              : []),
          ],
        }
      : {}),
    ...(facetCount > 0 && !account.personalExtension
      ? {
          detail: (
            <Suspense fallback={null}>
              <IntegrationAccountFacets
                client={client}
                workspaceId={workspaceId}
                instance={account}
                facetCount={facetCount}
                canManage={canManage}
                refreshRevision={refreshRevision}
              />
            </Suspense>
          ),
        }
      : {}),
  }));

  const tools = [...new Set(accounts.flatMap((account) => account.allowedTools))];

  const dialogs = (
    <>
      {newConnection && (
        <ConnectionOwnershipDialog
          name={definition?.name ?? "account"}
          value={newConnection.ownership}
          onChange={(selectedOwnership) =>
            setNewConnection({ ...newConnection, ownership: selectedOwnership })
          }
          onContinue={() => {
            setConnectRequest(newConnection);
            setNewConnection(null);
          }}
          onClose={() => setNewConnection(null)}
        />
      )}
      {connectRequest && (
        <NativeConnectSetup
          transport={connectTransport}
          workspaceId={workspaceId}
          request={connectRequest}
          onClose={() => setConnectRequest(null)}
          onComplete={completeConnect}
        />
      )}
      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title={removeTarget ? `Remove ${removeTarget.instance.displayName}?` : "Remove account?"}
        description={
          removeTarget
            ? `This removes only this named account${removeTarget.removesDefinition ? " and its now-unused shared definition" : ""}. The authenticated Connection remains intact.`
            : ""
        }
        confirmLabel="Remove account"
        destructive
        onConfirm={removeAccount}
      />
    </>
  );

  return {
    accounts,
    accessItems,
    connected: accounts.some((account) => account.connected),
    needsAttention: accounts.length > 0 && accounts.some((account) => !account.connected),
    busy,
    addAccount: () => void startAdd(null),
    tools,
    dialogs,
  };
}

export type IntegrationAdapter = { model: IntegrationViewModel; dialogs: ReactNode };

/**
 * Builds a full one-row-per-provider `IntegrationAdapter` around
 * {@link useApiIntegrationAccounts} for a curated multi-account definition
 * that has no other integration-specific state (Outlook Mail/Calendar/
 * Contacts, OneDrive). Every account lives in the "Connected accounts" Access
 * block with its own Reconnect/Remove and facets; once at least one account
 * exists the footer defers to it instead of offering an ambiguous whole-row
 * Reconnect/Disconnect.
 */
export function useIntegrationDefinitionRow({
  id,
  name,
  description,
  mark,
  definitionId,
  ownership,
  personalOnly,
  workspaceId,
  definitions,
  instances,
  refresh,
  onRuntimeChanged,
  refreshRevision,
}: {
  id: string;
  name: string;
  description: string;
  mark: IntegrationMark;
  definitionId: string;
  ownership?: ConnectionOwnership;
  /** This provider accepts only user-owned grants for new accounts. */
  personalOnly?: boolean;
  workspaceId: string;
  definitions: IntegrationDefinitionSummary[];
  instances: ApiIntegrationInstallationSummary[];
  refresh?: () => Promise<void>;
  onRuntimeChanged?: () => void;
  refreshRevision?: number;
}): IntegrationAdapter {
  const context = useAppContext();
  const canManage = canManageWorkspaceIntegrations(context.accessContext, workspaceId);
  const canAdd = canAddWorkspaceIntegrations(
    context.accessContext,
    workspaceId,
    context.workspaceMemberIntegrationSetup,
  );
  const controller = useApiIntegrationAccounts({
    workspaceId,
    definitionId,
    definitions,
    instances,
    canManage,
    canAdd,
    canChange: canChangeWorkspaceIntegrations(context.accessContext, workspaceId),
    ...(ownership ? { ownership } : {}),
    ...(personalOnly !== undefined ? { personalOnly } : {}),
    ...(refresh ? { refresh } : {}),
    ...(onRuntimeChanged ? { onRuntimeChanged } : {}),
    ...(refreshRevision !== undefined ? { refreshRevision } : {}),
  });

  const chip: IntegrationChip =
    controller.accounts.length === 0
      ? canAdd
        ? { label: "Not connected", tone: "idle" }
        : { label: "Set up by an admin", tone: "plain" }
      : controller.needsAttention
        ? { label: "Needs attention", tone: "warn" }
        : { label: "Connected", tone: "ok" };

  const footer: IntegrationFooter =
    controller.accounts.length === 0
      ? canAdd
        ? { kind: "setup", onSetup: controller.addAccount, busy: controller.busy }
        : { kind: "locked" }
      : {
          kind: "locked",
          message: canManage
            ? "Manage individual accounts in Connected accounts above."
            : "A workspace administrator manages these accounts.",
        };

  const model: IntegrationViewModel = {
    id,
    name,
    description,
    mark,
    chip,
    connection: [],
    ...(controller.accounts.length > 0
      ? {
          access: {
            title: "Connected accounts",
            items: controller.accessItems,
            ...(canAdd
              ? {
                  editLabel: "Add account",
                  onEdit: controller.addAccount,
                  editDisabled: controller.busy,
                }
              : {}),
          },
        }
      : {}),
    options: [],
    ...(controller.accounts[0]
      ? { toolPermissions: { workspaceId, capabilityId: controller.accounts[0].capabilityId } }
      : {}),
    footer,
    ...(controller.tools.length > 0 ? { tools: { tools: controller.tools } } : {}),
    outcomes: (
      definitions.find((definition) => definition.id === definitionId)?.presentation
        ?.capabilities ?? []
    ).slice(0, 4),
  };

  return { model, dialogs: controller.dialogs };
}
