import { OpenGeniApiError } from "@opengeni/sdk";
import { LockIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { NewChatSavedDraftStatus } from "../../../hooks/use-file-attachments";
import { useVaults } from "../../../hooks/use-vaults";
import { MACHINES_COMPOSER_POLL_MS } from "../../../machines";
import { type AppContextValue, useLatestCallback } from "../../app-context";
import { draftSecretsRows } from "../../components/secrets/session-secrets-panel";
import { hasVisibilityChoice } from "../../components/session/new-session-settings-menu";
import { capabilityOn } from "../../lib/agent-capabilities";
import { hasWorkspacePermission } from "../../lib/permissions";
import {
  isPersonalAttachmentConflict,
  newSessionFixedResourceCatalogFailed,
  newSessionPersonalResourceAttachment,
  personalResourceSelectionIdentityKey,
  reconcileNewSessionFixedResources,
  recoverNewSessionPersonalResourceAttachment,
  resolvePersonalResourceOwnerScope,
} from "../../lib/personal-resource-attachments";
import { newSessionCreateVisibility } from "../../lib/session-create";
import { useSimplifiedInterface } from "../../lib/simplified-interface";
import { useWorkspaceMachines } from "../../lib/use-workspace-machines";
import { useWorkspaceRigs } from "../../lib/use-workspace-rigs";
import type { NewChatContext } from "./new-chat-context";

/** Where a new chat runs and which rigs, machines and secrets it may use. */
export function useNewChatResources({
  setup,
  workspaceId,
  context,
}: {
  setup: NewChatContext;
  workspaceId: string;
  context: AppContextValue;
}) {
  const {
    workspace,
    defaultSandboxBackend,
    selectedChannelId,
    selectionHistory,
    draft,
    setDraft,
    personalWorkspace,
    agentAvailability,
    composerAgentCapabilities,
  } = setup;

  // The simplified interface has no capability choice: a new chat always gets
  // the workspace's capabilities, so a choice made in the full console is dropped.
  const { simplified: simplifiedInterface } = useSimplifiedInterface();
  const draftHasOwnCapabilities = draft.agentCapabilities !== undefined;
  useEffect(() => {
    if (!simplifiedInterface || !draftHasOwnCapabilities) return;
    setDraft((current) => {
      const { agentCapabilities: _dropped, ...rest } = current;
      return rest;
    });
  }, [simplifiedInterface, draftHasOwnCapabilities, setDraft]);
  // "+" > Secrets: which vaults this chat may use. Shown only while its agent
  // can use secrets (the workspace default or this chat's own capabilities).
  const draftSecretsOn =
    agentAvailability.isAvailable("secrets") &&
    capabilityOn(composerAgentCapabilities.draft.values, "secrets");
  const canListSecrets = hasWorkspacePermission(context.accessContext, workspaceId, "secrets:list");
  const draftVaults = useVaults({
    client: context.client,
    workspaceId,
    enabled: canListSecrets && draftSecretsOn,
  });
  const draftVaultPolicy = draft.vaultPolicy ?? { mode: "all" as const };
  const draftVaultRows = draftVaults.vaults
    ? draftSecretsRows(draftVaults.vaults, draftVaultPolicy)
    : null;
  const fixedResourceCatalogEnabled = draft.compute.kind === "sandbox";
  const canUseRigs = hasWorkspacePermission(context.accessContext, workspaceId, "rigs:use");
  const rigs = useWorkspaceRigs({
    enabled: fixedResourceCatalogEnabled && canUseRigs,
  });
  const [tenancyCapabilities, setTenancyCapabilities] = useState<{
    activated: boolean;
    canCreatePrivate: boolean;
    reason: "available" | "not_activated" | "managed_session_required" | "unavailable";
    defaultVisibility?: "private" | "workspace" | undefined;
  } | null>(null);
  const tenancyCapabilityGeneration = useRef(0);
  // Whether the saved draft has been read (below; it restores the draft's
  // files and who can see the chat). A paste uploads on its own only after
  // that, so the restored files never drop it and it never uploads to a
  // guessed audience.
  const [savedDraftStatus, setSavedDraftStatus] = useState<NewChatSavedDraftStatus>("loading");
  // Who can see the chat is settled once the saved draft is shown in the form,
  // or once the person picks it. A reconnect that keeps edits made while
  // offline takes the saved draft only as a base for saving, not its audience.
  const [audienceSettled, setAudienceSettled] = useState(false);
  // Whether the person picked who can see this new chat. Until they do, it
  // starts with the organization's default.
  const visibilityChosenRef = useRef(false);
  useEffect(() => {
    const generation = ++tenancyCapabilityGeneration.current;
    visibilityChosenRef.current = false;
    setTenancyCapabilities(null);
    void context.client
      .getSessionTenancyCreateCapabilities(workspaceId)
      .then((capabilities) => {
        if (tenancyCapabilityGeneration.current !== generation) return;
        setTenancyCapabilities(capabilities);
        if (!capabilities.canCreatePrivate) {
          setDraft((current) =>
            current.visibility === "private" ? { ...current, visibility: "workspace" } : current,
          );
        } else if (capabilities.defaultVisibility === "private" && !visibilityChosenRef.current) {
          setDraft((current) =>
            current.visibility === "private" ? current : { ...current, visibility: "private" },
          );
        }
      })
      .catch(() => {
        if (tenancyCapabilityGeneration.current !== generation) return;
        setTenancyCapabilities({
          activated: false,
          canCreatePrivate: false,
          reason: "unavailable",
        });
        setDraft((current) =>
          current.visibility === "private" ? { ...current, visibility: "workspace" } : current,
        );
      });
  }, [context.client, personalWorkspace, workspaceId, setDraft]);
  const createVisibility = newSessionCreateVisibility(
    personalWorkspace,
    draft.visibility,
    tenancyCapabilities?.canCreatePrivate === true,
  );
  const canCreatePrivateChat = tenancyCapabilities?.canCreatePrivate === true;
  // A new project can be Only me wherever a new chat can.
  const projectAudienceOffered = hasVisibilityChoice({
    personalWorkspace,
    canCreatePrivate: canCreatePrivateChat,
  });
  const personalOwnerScope = resolvePersonalResourceOwnerScope({
    authMode: context.clientConfig.auth.mode,
    authSession: context.authSession,
    accessSubjectId: context.accessContext.subjectId,
    managedSelfContext: context.managedSelfContext,
    workspace,
  });
  const personalResourcesAvailable =
    personalOwnerScope !== null && (personalWorkspace || tenancyCapabilities?.activated === true);
  const personalResourceEligibilitySettled =
    personalWorkspace || personalOwnerScope === null || tenancyCapabilities !== null;
  // Sandbox Environments configure the managed sandbox; a deployment without
  // one has nothing for them to apply to.
  const noManagedSandbox = defaultSandboxBackend === "none";
  const selectableRigs = noManagedSandbox
    ? []
    : rigs.rigs.filter((rig) => rig.scope !== "user" || personalResourcesAvailable);
  const selectedRig = selectableRigs.find((candidate) => candidate.id === draft.rigId);
  const selectableRigIdsKey = selectableRigs.map((rig) => rig.id).join("\u0000");
  const fixedResourceSelection = reconcileNewSessionFixedResources({
    selectedRigId: draft.rigId,
    selectableRigIds: fixedResourceCatalogEnabled
      ? selectableRigs.map((rig) => rig.id)
      : draft.rigId
        ? [draft.rigId]
        : [],
    rigsSettled:
      !fixedResourceCatalogEnabled ||
      (personalResourceEligibilitySettled && !rigs.loading && rigs.error === null),
  });
  const fixedResourceCatalogError =
    draft.compute.kind === "sandbox" &&
    newSessionFixedResourceCatalogFailed({
      selectedRigId: draft.rigId,
      selectionResolved: fixedResourceSelection.selectionResolved,
      rigCatalogFailed: rigs.error !== null,
    });
  useEffect(() => {
    setDraft((current) => {
      if (current.compute.kind !== "sandbox") return current;
      const reconciled = reconcileNewSessionFixedResources({
        selectedRigId: current.rigId,
        selectableRigIds: selectableRigIdsKey ? selectableRigIdsKey.split("\u0000") : [],
        rigsSettled: personalResourceEligibilitySettled && !rigs.loading && rigs.error === null,
      });
      return reconciled.rigId === current.rigId ? current : { ...current, rigId: reconciled.rigId };
    });
  }, [
    draft.rigId,
    personalResourceEligibilitySettled,
    rigs.error,
    rigs.loading,
    selectableRigIdsKey,
    setDraft,
  ]);
  const [fleetPollMs, setFleetPollMs] = useState<number | undefined>(undefined);
  const fleet = useWorkspaceMachines({ pollIntervalMs: fleetPollMs });
  const machines = fleet.machines.filter((machine) => machine.kind === "selfhosted");
  // Runs on (a setup chip above the message): where the new chat runs and on
  // which environment or folder.
  const runsOnChoices = {
    draft,
    machines,
    rigs: selectableRigs,
    workspaceDefaultRigId: workspace?.defaultRigId ?? null,
    selfhostedPrimary: defaultSandboxBackend === "selfhosted",
    noManagedSandbox,
    // A 404 means Connected Machines are off here, not a failure.
    fleetLoadFailed:
      fleet.error != null &&
      !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404),
    selectedChannelId,
    selectionHistory,
  };
  const fleetEmpty = machines.length === 0;
  const fleetLoadFailed =
    fleet.error != null && !(fleet.error instanceof OpenGeniApiError && fleet.error.status === 404);
  useEffect(() => {
    if (fleet.loading) return;
    setFleetPollMs(!fleetEmpty || fleetLoadFailed ? MACHINES_COMPOSER_POLL_MS : undefined);
  }, [fleet.loading, fleetEmpty, fleetLoadFailed]);
  const selectedMachineSandboxId =
    draft.compute.kind === "machine" ? draft.compute.sandboxId : null;
  const selectedMachine = selectedMachineSandboxId
    ? (machines.find((machine) => machine.sandboxId === selectedMachineSandboxId) ?? null)
    : null;
  const personalMachineSelected = selectedMachine?.scope === "user";
  const selectedPersonalResourceNames =
    draft.compute.kind === "sandbox"
      ? selectedRig?.scope === "user"
        ? [selectedRig.name]
        : []
      : personalMachineSelected && selectedMachine
        ? [selectedMachine.name]
        : [];
  const personalResourceSelectionKey = personalResourceSelectionIdentityKey({
    rigId: selectedRig?.scope === "user" ? selectedRig.id : null,
    connectedMachineId:
      personalMachineSelected && selectedMachine ? selectedMachine.enrollmentId : null,
  });
  const selectedPersonalResourceCount = personalResourceSelectionKey
    ? personalResourceSelectionKey.split("\u0000").length
    : 0;
  const [personalResourceCatalogRefreshPending, setPersonalResourceCatalogRefreshPending] =
    useState(false);
  const personalResourceCatalogRefreshGeneration = useRef(0);
  const personalResourceAttachment = newSessionPersonalResourceAttachment({
    personalResourceCount: selectedPersonalResourceCount,
    visibility: createVisibility,
  });
  const refreshPersonalResourceCatalogs = useLatestCallback(async (): Promise<void> => {
    const generation = ++personalResourceCatalogRefreshGeneration.current;
    setPersonalResourceCatalogRefreshPending(true);
    try {
      if (canUseRigs) await rigs.refresh();
    } finally {
      if (personalResourceCatalogRefreshGeneration.current === generation) {
        setPersonalResourceCatalogRefreshPending(false);
      }
    }
  });
  const recoverPersonalResourceAttachment = useLatestCallback(
    (error: unknown, attemptedInput: Parameters<typeof isPersonalAttachmentConflict>[1]): void => {
      if (!isPersonalAttachmentConflict(error, attemptedInput)) return;
      void recoverNewSessionPersonalResourceAttachment({
        error,
        attemptedInput,
        refreshCatalogs: refreshPersonalResourceCatalogs,
      });
    },
  );
  const [toolSelectionExplicit, setToolSelectionExplicit] = useState(false);

  return {
    simplifiedInterface,
    draftSecretsOn,
    canListSecrets,
    draftVaults,
    draftVaultPolicy,
    draftVaultRows,
    fixedResourceCatalogEnabled,
    rigs,
    tenancyCapabilities,
    savedDraftStatus,
    setSavedDraftStatus,
    audienceSettled,
    setAudienceSettled,
    visibilityChosenRef,
    createVisibility,
    canCreatePrivateChat,
    projectAudienceOffered,
    personalResourceEligibilitySettled,
    selectableRigs,
    fixedResourceSelection,
    fixedResourceCatalogError,
    fleet,
    machines,
    runsOnChoices,
    selectedMachine,
    personalMachineSelected,
    selectedPersonalResourceNames,
    personalResourceCatalogRefreshPending,
    personalResourceAttachment,
    refreshPersonalResourceCatalogs,
    recoverPersonalResourceAttachment,
    toolSelectionExplicit,
    setToolSelectionExplicit,
  };
}

export type NewChatResources = ReturnType<typeof useNewChatResources>;

/** One quiet line on the new-chat page of a Personal workspace: its chats are private. */
export function PrivateWorkspaceNote() {
  return (
    <p className="mt-3 flex items-center gap-1.5 px-0.5 text-xs text-og-fg-muted">
      <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
      Private: only you can see chats here.
    </p>
  );
}
