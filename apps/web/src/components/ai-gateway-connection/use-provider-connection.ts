import { claudeModelLabel } from "@/components/models/claude-setup";
import { useClaudeUsage } from "@/components/models/claude-usage";
import { WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH } from "@opengeni/contracts";
import { trackModelConnection } from "@opengeni/react/app/lib/analytics-observer";
import { beginModelConnectJourney } from "@opengeni/react/app/lib/integration-connect-analytics";
import {
  invalidateSharedQueries,
  peekSharedQuery,
  sharedQueryWriter,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";
import { userErrorText } from "@opengeni/react/ui/api-error";
import type { ChatClient, ConnectionMetadata } from "@opengeni/sdk";
import { OpenGeniApiError, type OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  EMPTY_CONNECTIONS,
  EMPTY_CUSTOM_MODELS,
  type ProviderConnectionConfig,
  type ProviderConnectionProps,
  type ProviderConnectionView,
  type WorkspaceProviderCustomModel,
  isProviderConnection,
} from "./providers";

export function useProviderConnection(
  props: ProviderConnectionProps & {
    client: ChatClient<OpenGeniBrowserClient>;
    config: ProviderConnectionConfig;
  },
): ProviderConnectionView & {
  config: ProviderConnectionConfig;
  connection: ConnectionMetadata | null;
  loaded: boolean;
} {
  const client = props.client;
  const config = props.config;
  const enabled = props.enabled !== false;
  const hasCatalogConnection = Boolean(props.catalogConnection);
  // A saved credential is an authoritative replacement for this provider,
  // not a complete workspace connection list when its initial read is pending.
  const connectionsKey = useMemo(
    () => ["model-settings", "workspace-provider-connections", props.workspaceId, config.id],
    [props.workspaceId, config.id],
  );
  const catalogKey = useMemo(
    () => ["model-settings", "workspace-catalog", props.workspaceId],
    [props.workspaceId],
  );
  const customModelsKey = useMemo(
    () => ["model-settings", "workspace-custom-models", props.workspaceId, config.id],
    [props.workspaceId, config.id],
  );
  const connectionQuery = useSharedQuery(
    client,
    connectionsKey,
    async () =>
      (await client.listConnections(props.workspaceId)).filter((candidate) =>
        isProviderConnection(candidate, config),
      ),
    {
      enabled: enabled && !hasCatalogConnection && props.canManageConnection,
      staleTimeMs: 300_000,
    },
  );
  const catalogQuery = useSharedQuery(
    client,
    catalogKey,
    (signal) => client.getWorkspaceModelCatalog(props.workspaceId, { signal }),
    {
      enabled: enabled && !hasCatalogConnection && !props.canManageConnection,
      staleTimeMs: 300_000,
    },
  );
  const customModelsQuery = useSharedQuery(
    client,
    customModelsKey,
    async () => (await config.listCustomModels(client, props.workspaceId)).models,
    { enabled, staleTimeMs: 300_000 },
  );
  const connections = connectionQuery.data ?? EMPTY_CONNECTIONS;
  const customModels = customModelsQuery.data ?? EMPTY_CUSTOM_MODELS;
  const readOnlyConnected =
    catalogQuery.data?.models.some(
      (model) =>
        model.provider === config.readinessProvider && model.credentialReadiness.status === "ready",
    ) ?? false;
  const loaded =
    enabled && !(props.canManageConnection ? connectionQuery.loading : catalogQuery.loading);
  const customModelsLoaded = enabled && !customModelsQuery.loading;
  const error = props.canManageConnection ? connectionQuery.error : catalogQuery.error;
  const customModelsError = customModelsQuery.error;
  const [busy, setBusy] = useState(false);
  const [modelSlug, setModelSlug] = useState("");
  const [modelBusy, setModelBusy] = useState(false);
  const [removingModelId, setRemovingModelId] = useState<string | null>(null);
  const [modelPendingRemoval, setModelPendingRemoval] =
    useState<WorkspaceProviderCustomModel | null>(null);
  const activeRef = useRef(true);
  const contextGeneration = useRef(0);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const addWorkflowRef = useRef<HTMLDivElement | null>(null);
  const removeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const removeFocusTargetRef = useRef<HTMLElement | null>(null);
  const restoreModelInputFocusRef = useRef(false);
  const restoreRemovalFocusRef = useRef(false);
  const pendingModelCreateRef = useRef<{
    upstreamModelId: string;
    operationId: string;
  } | null>(null);
  const pendingModelDeleteOperationsRef = useRef(new Map<string, string>());

  useEffect(() => {
    activeRef.current = true;
    contextGeneration.current += 1;
    setBusy(false);
    setModelBusy(false);
    setRemovingModelId(null);
    setModelPendingRemoval(null);
    setModelSlug("");
    pendingModelCreateRef.current = null;
    pendingModelDeleteOperationsRef.current.clear();
    return () => {
      activeRef.current = false;
      contextGeneration.current += 1;
    };
  }, [
    client,
    props.workspaceId,
    config.id,
    enabled,
    props.canManageConnection,
    props.canManageCustomModels,
    hasCatalogConnection,
  ]);

  const connection = useMemo(() => {
    const providerConnections = connections.filter((candidate) =>
      isProviderConnection(candidate, config),
    );
    return (
      providerConnections.find((candidate) => candidate.status === "active") ??
      providerConnections[0] ??
      null
    );
  }, [config, connections]);
  const connected =
    props.catalogConnection?.connected ??
    (props.canManageConnection ? connection?.status === "active" : readOnlyConnected);

  const modelSlugValid =
    modelSlug.length <= WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH &&
    /^[!-{}-~]+$/.test(modelSlug);
  const modelSlugExists = customModels.some((model) => model.upstreamModelId === modelSlug);
  const modelSlugInvalid = modelSlug.length > 0 && (!modelSlugValid || modelSlugExists);
  const modelSlugHelp = modelSlugExists
    ? "That slug is already configured for this workspace."
    : modelSlug && !modelSlugValid
      ? "Use the exact printable slug with no spaces or |."
      : connected
        ? config.customModelConnectedHelp
        : config.customModelDisconnectedHelp;

  const refreshCustomModels = useCallback(async (): Promise<
    WorkspaceProviderCustomModel[] | null
  > => {
    if (!enabled) return null;
    await invalidateSharedQueries(client, customModelsKey);
    const result = peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey);
    return result?.error ? null : (result?.data ?? null);
  }, [client, customModelsKey, enabled]);

  // Mutation receipts update the provider's own rows, but catalogs, access
  // choices and organization summaries also depend on them. Invalidate these
  // even after navigation; the old page's callback no longer owns any UI.
  // Keep unrelated live provider usage and the authoritative saved rows intact.
  const invalidateDependentReads = useCallback(
    () =>
      Promise.all([
        invalidateSharedQueries(client, catalogKey),
        invalidateSharedQueries(client, [
          "model-settings",
          "access",
          "workspaces",
          props.workspaceId,
        ]),
        invalidateSharedQueries(client, ["model-settings", "workspace-snapshots"]),
      ]),
    [client, catalogKey, props.workspaceId],
  );

  const refreshConnection = useCallback(async (): Promise<ConnectionMetadata[] | null> => {
    if (!enabled || hasCatalogConnection) return null;
    if (props.canManageConnection) {
      await invalidateSharedQueries(client, connectionsKey);
      const result = peekSharedQuery<ConnectionMetadata[]>(client, connectionsKey);
      return result?.error ? null : (result?.data ?? null);
    }
    await invalidateSharedQueries(client, catalogKey);
    const result = peekSharedQuery(client, catalogKey);
    return result?.data && !result.error ? [] : null;
  }, [
    client,
    connectionsKey,
    catalogKey,
    props.canManageConnection,
    enabled,
    hasCatalogConnection,
  ]);

  const claudeUsage = useClaudeUsage({
    client,
    scope: "workspace",
    scopeId: props.workspaceId,
    enabled: enabled && !props.catalogConnection && config.provider === "claude_subscription",
    connected: Boolean(connected),
    credentialVersion: props.canManageConnection ? connection?.version : undefined,
    credentialId: props.canManageConnection ? connection?.id : undefined,
    canManage: props.canManageConnection,
    onCredentialChanged: refreshConnection,
  });

  useEffect(() => {
    if (modelBusy || !restoreModelInputFocusRef.current) return;
    restoreModelInputFocusRef.current = false;
    const activeElement = document.activeElement;
    if (
      activeElement === null ||
      activeElement === document.body ||
      (activeElement instanceof HTMLElement && addWorkflowRef.current?.contains(activeElement))
    ) {
      modelInputRef.current?.focus();
    }
  }, [modelBusy]);

  useEffect(() => {
    if (modelPendingRemoval !== null || !restoreRemovalFocusRef.current) return;
    restoreRemovalFocusRef.current = false;
    const target = removeFocusTargetRef.current;
    if (target?.isConnected) target.focus();
    else modelInputRef.current?.focus();
  }, [customModels, modelPendingRemoval]);

  /** Connects or replaces the key. Resolves true once it's saved; toasts on failure. */
  async function saveKey(apiKey: string): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    const token = apiKey.trim();
    if (!token || !enabled || props.catalogConnection || !props.canManageConnection || busy)
      return false;
    const value = token;
    const recordOutcome =
      config.id === "openrouter" || config.id === "opper" || config.id === "vercel-ai-gateway"
        ? trackModelConnection(
            config.id === "vercel-ai-gateway" ? "ai-gateway" : config.id,
            props.workspaceId,
          )
        : beginModelConnectJourney(config.id, "api_key");
    const operationId = crypto.randomUUID();
    const write = sharedQueryWriter(client);
    setBusy(true);
    const metadata = {
      credentialRole: config.credentialRole,
      credentialLabel: config.credentialLabel,
    };
    const saveConnection = async () =>
      connection && connection.status !== "revoked"
        ? await client.updateConnection(props.workspaceId, connection.id, {
            status: "active",
            credential: { apiKey: value },
            metadata,
            expectedVersion: connection.version,
            operationId,
          })
        : await client.createConnection(props.workspaceId, {
            providerDomain: config.providerDomain,
            kind: "api_key",
            subjectId: null,
            credential: { apiKey: value },
            grantedScopes: [],
            metadata,
            operationId,
          });
    const commitSavedConnection = (saved: ConnectionMetadata) => {
      recordOutcome("connected");
      const current = peekSharedQuery<ConnectionMetadata[]>(client, connectionsKey)?.data ?? [];
      write(connectionsKey, [
        saved,
        ...current.filter((item) => !isProviderConnection(item, config)),
      ]);
      void invalidateDependentReads();
      if (!isCurrent()) return;
      props.onConnectionChange?.();
      toast.success(`${config.credentialLabel} connected`);
    };
    try {
      const saved = await saveConnection();
      commitSavedConnection(saved);
      return isCurrent();
    } catch (caught) {
      if (!isCurrent()) {
        void invalidateSharedQueries(client, connectionsKey);
        void invalidateDependentReads();
        return false;
      }
      let finalError = caught;
      const outcomeUnknown =
        caught instanceof OpenGeniApiError ? caught.outcomeUnknown : caught instanceof Error;
      if (outcomeUnknown) {
        try {
          const replayed = await saveConnection();
          commitSavedConnection(replayed);
          return isCurrent();
        } catch (retryError) {
          finalError = retryError;
        }
      }
      void invalidateDependentReads();
      await refreshConnection();
      if (!isCurrent()) return false;
      recordOutcome("outcome_unknown");
      toast.error(`Couldn't save ${config.credentialLabel} key`, {
        description: userErrorText(finalError),
      });
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  /** Resolves true once no active key remains; toasts either way. */
  async function disconnect(): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || props.catalogConnection || !props.canManageConnection || busy) return false;
    if (!connection) return false;
    setBusy(true);
    try {
      await client.deleteConnection(props.workspaceId, connection.id);
      void invalidateDependentReads();
      const reconciled = await refreshConnection();
      if (!isCurrent()) return false;
      const committed =
        reconciled !== null &&
        !reconciled.some(
          (candidate) => isProviderConnection(candidate, config) && candidate.status === "active",
        );
      if (!committed) {
        toast.error(`Couldn't confirm ${config.credentialLabel} disconnect`, {
          description:
            reconciled === null
              ? "Reload the page before trying again."
              : `A newer ${config.credentialLabel} key is still connected.`,
        });
        return false;
      }
      props.onConnectionChange?.();
      toast.success(`${config.credentialLabel} disconnected`);
      return true;
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshConnection();
      if (!isCurrent()) return false;
      const committed =
        reconciled !== null &&
        !reconciled.some(
          (candidate) => isProviderConnection(candidate, config) && candidate.status === "active",
        );
      if (committed) {
        props.onConnectionChange?.();
        toast.success(`${config.credentialLabel} disconnected`);
        return true;
      }
      toast.error(`Couldn't disconnect ${config.credentialLabel}`, {
        description: userErrorText(caught),
      });
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function addCustomModel(upstreamModelId?: string) {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || !props.canManageCustomModels || modelBusy) return;
    const submittedSlug = upstreamModelId ?? modelSlug;
    if (
      !submittedSlug ||
      submittedSlug.length > WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH ||
      !/^[!-{}-~]+$/.test(submittedSlug) ||
      customModels.some((model) => model.upstreamModelId === submittedSlug)
    )
      return;
    const pending = pendingModelCreateRef.current;
    const operationId =
      pending?.upstreamModelId === submittedSlug ? pending.operationId : crypto.randomUUID();
    pendingModelCreateRef.current = {
      upstreamModelId: submittedSlug,
      operationId,
    };
    const write = sharedQueryWriter(client);
    restoreModelInputFocusRef.current = true;
    setModelBusy(true);
    const confirmAdded = (saved: WorkspaceProviderCustomModel) => {
      const current =
        peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey)?.data ?? [];
      write(customModelsKey, [
        ...current.filter(
          (candidate) =>
            candidate.id !== saved.id && candidate.upstreamModelId !== saved.upstreamModelId,
        ),
        saved,
      ]);
      void invalidateDependentReads();
      if (!isCurrent()) return;
      pendingModelCreateRef.current = null;
      setModelSlug((draft) => (draft === submittedSlug ? "" : draft));
      props.onConnectionChange?.();
      toast.success(`${config.modelToastName} added`, {
        description: connected
          ? "It can now appear in this workspace's model picker."
          : `It can be picked once ${config.credentialLabel} is connected.`,
      });
    };
    try {
      const create = () =>
        config.createCustomModel(client, props.workspaceId, {
          operationId,
          upstreamModelId: submittedSlug,
          ...((config.provider === "anthropic" || config.provider === "claude_subscription") &&
          claudeModelLabel(submittedSlug) !== submittedSlug
            ? { label: claudeModelLabel(submittedSlug) }
            : {}),
        });
      let saved: WorkspaceProviderCustomModel;
      try {
        saved = await create();
      } catch {
        saved = await create();
      }
      confirmAdded(saved);
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshCustomModels();
      if (!isCurrent()) return;
      const committed = reconciled?.find(
        (candidate) => candidate.upstreamModelId === submittedSlug,
      );
      if (committed) {
        confirmAdded(committed);
        return;
      }
      toast.error(`Couldn't confirm ${config.modelToastName} add`, {
        description: userErrorText(caught),
      });
    } finally {
      if (isCurrent()) setModelBusy(false);
    }
  }

  async function removeCustomModel(model: WorkspaceProviderCustomModel): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || !props.canManageCustomModels) return false;
    const modelIndex = customModels.findIndex((candidate) => candidate.id === model.id);
    const focusModelId =
      customModels[modelIndex + 1]?.id ?? customModels[modelIndex - 1]?.id ?? null;
    setRemovingModelId(model.id);
    const operationId =
      pendingModelDeleteOperationsRef.current.get(model.id) ?? crypto.randomUUID();
    pendingModelDeleteOperationsRef.current.set(model.id, operationId);
    const write = sharedQueryWriter(client);
    const confirmRemoved = () => {
      const current =
        peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey)?.data ?? [];
      write(
        customModelsKey,
        current.filter((candidate) => candidate.id !== model.id),
      );
      void invalidateDependentReads();
      if (!isCurrent()) return;
      pendingModelDeleteOperationsRef.current.delete(model.id);
      removeFocusTargetRef.current = focusModelId
        ? (removeButtonRefs.current.get(focusModelId) ?? modelInputRef.current)
        : modelInputRef.current;
      props.onConnectionChange?.();
      toast.success(`${config.modelToastName} removed`);
    };
    try {
      const remove = () =>
        config.deleteCustomModel(client, props.workspaceId, model.id, {
          expectedVersion: model.version,
          operationId,
        });
      try {
        await remove();
      } catch {
        await remove();
      }
      confirmRemoved();
      return true;
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshCustomModels();
      if (!isCurrent()) return false;
      if (reconciled !== null) {
        const originalStillPresent = reconciled.some((candidate) => candidate.id === model.id);
        if (!originalStillPresent) {
          const replacement = reconciled.find(
            (candidate) => candidate.upstreamModelId === model.upstreamModelId,
          );
          if (!replacement) {
            confirmRemoved();
            return true;
          }
          pendingModelDeleteOperationsRef.current.delete(model.id);
          setModelPendingRemoval(replacement);
        }
      }
      toast.error(`Couldn't confirm ${config.modelToastName} removal`, {
        description: userErrorText(caught),
      });
      return false;
    } finally {
      if (isCurrent()) setRemovingModelId(null);
    }
  }

  const connectionLoaded = props.catalogConnection?.loaded ?? loaded;
  const connectionError = props.catalogConnection?.error ?? error;
  const settled = connectionLoaded && customModelsLoaded;
  // Hide an empty provider only when the caller can manage neither the
  // credential nor custom models. Read-only members still see an existing
  // connection or catalog, and either authority can reach its own controls.
  const hidden =
    !props.canManageConnection &&
    !props.canManageCustomModels &&
    (!settled || (!error && !customModelsError && !connected && customModels.length === 0));

  return {
    config,
    scopeLabel: "Workspace",
    organization: false,
    accessTarget: {
      client,
      workspaceId: props.workspaceId,
      kind: config.provider === "vercel" ? "vercel_gateway" : config.provider,
      connectionId: "current",
    },
    canManageConnection: enabled && !props.catalogConnection && props.canManageConnection,
    canManageCustomModels: enabled && props.canManageCustomModels,
    canManageAccess: enabled && (props.canManageAccess ?? props.canManageCustomModels),
    connection,
    connected,
    loaded: connectionLoaded,
    customModelsLoaded,
    claudeUsage: config.provider === "claude_subscription" ? claudeUsage : undefined,
    settled: !enabled || settled,
    hidden: !enabled || Boolean(props.catalogConnection) || hidden,
    error: connectionError,
    customModelsError,
    customModels,
    busy,
    modelSlug,
    setModelSlug,
    modelBusy,
    modelSlugValid,
    modelSlugExists,
    modelSlugInvalid,
    modelSlugHelp,
    removingModelId,
    modelPendingRemoval,
    modelInputRef,
    addWorkflowRef,
    removeButtonRefs,
    removeFocusTargetRef,
    restoreRemovalFocusRef,
    refreshConnection,
    refreshCustomModels,
    saveKey,
    disconnect,
    addCustomModel,
    removeCustomModel: (model) =>
      removeCustomModel(
        customModels.find((candidate) => candidate.id === model.id) ??
          (model as WorkspaceProviderCustomModel),
      ),
    setModelPendingRemoval: (model) =>
      setModelPendingRemoval(model as WorkspaceProviderCustomModel | null),
  };
}
