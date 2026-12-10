/**
 * One agent as a job card (docs/agents.md), in one column: what it does in
 * one line, what it still needs (only when something is missing), When it works (each trigger as a sentence, with whose access it
 * runs and when it last ran) and its recent work. Its setup (Instructions,
 * Can use, Memory, who can use and edit it, Skills) is on its Settings page,
 * one click away. The host renders the Slack rows (`renderSlack`), which need
 * the Slack integration's pieces.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DownloadIcon, MessageSquareIcon, PencilIcon, SettingsIcon } from "lucide-react";
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_INSTRUCTIONS_SOFT_LIMIT,
  AGENT_NAME_MAX_LENGTH,
  slackAgentOpenDisclosure,
  slackAgentCallText,
  type Agent,
  type AgentChat,
  type AgentChatsFilter,
  type AgentVisibility,
  type UpdateAgentRequest,
} from "@opengeni/contracts";

import { apiErrorDetails, userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { DetailPage, DetailPageBody, DetailPageHeader } from "../../../ui/detail-page";
import { Section } from "../../../ui/section";
import { StatusBadge } from "../../../ui/status-badge";
import { DetailSection, DetailSkeleton } from "../../../ui/detail-sheet";
import { ErrorMessage } from "../../../ui/error-message";
import { Field, FieldStack, TextArea, TextInput } from "../../../ui/field";
import { IconButton } from "../../../ui/icon-button";
import { inAppClick } from "../../../ui/in-app-click";
import { ListRow, ListRowSkeleton, RowList } from "../../../ui/list-row";
import { MetaChip } from "../../../ui/meta-chip";
import { RelativeTime } from "../../../ui/relative-time";
import { SegmentedControl } from "../../../ui/segmented-control";
import { ContentSwap, useHeldWhileLoading } from "../../../ui/content-swap";
import { SettingDangerRow, SettingRow } from "../../../ui/setting-row";
import { RowSelect } from "../settings/row-select";
import { Switch } from "../../../ui/switch";
import { useAppContext } from "../../app-context";
import { agentAvatar } from "../../lib/agent-avatar";
import { agentErrorCode, downloadAgentFile, useAgent, useAgentChats } from "../../lib/agents";
import { useNavigate } from "../../lib/navigation";
import { orgName } from "../../lib/org";
import { forgetSessionAgent } from "../../lib/session-agent";
import { toast } from "../../lib/toast";
import { canAdministerOrganization } from "../../lib/workspaces";
import { slackLogo } from "../new-session-starter-logos";
import { SessionAvatar, sessionAvatarFallbackHue } from "../session/session-avatar";
import {
  SessionAvatarPickerButton,
  sessionAvatarDraft,
  sessionAvatarDraftErrors,
  sessionAvatarFromDraft,
  sessionAvatarSeedHue,
  type SessionAvatarDraft,
} from "../session/session-avatar-picker";
import { DestructiveConfirm } from "../ui/destructive-confirm";
import { AgentModel } from "./agent-model";
import { agentRepositoriesShown } from "./agent-repositories";
import {
  AgentCanUse,
  AgentMemoryEntries,
  AgentRepositories,
  AgentSkills,
  AgentWhenItWorks,
  useAgentTriggerTasks,
} from "./agent-setup-sections";
import { type AgentReadinessItem, type AgentReadinessSummary } from "./agent-status";
import { agentReadinessItems, useAgentsReadiness } from "./agent-readiness";

export type AgentSlackSlot = (props: {
  agent: Agent;
  /** Show a change the Slack part saved (a new version, availability). */
  onAgentChange: (agent: Agent) => void;
}) => ReactNode;

const CHAT_FILTERS = [
  { value: "yours", label: "Yours" },
  { value: "everyone", label: "Everyone's" },
] as const satisfies readonly { value: AgentChatsFilter; label: string }[];

export const AGENT_VERSION_CONFLICT =
  "Someone else changed this agent. Reload to see their change, then try again.";

/** "People in Platform", the shared choice of Who can use it. */
export function workspacePeopleLabel(workspaceName: string | null | undefined): string {
  const name = workspaceName?.trim();
  return name ? `People in ${name}` : "People in this workspace";
}

/** "Who can use it: Anyone in <organization>". */
export function organizationPeopleLabel(organizationName: string | null | undefined): string {
  const name = organizationName?.trim();
  return name ? `Anyone in ${name}` : "Anyone in the organization";
}

/** Who can use an agent, in words. */
export function agentAudienceLabel(
  visibility: Agent["visibility"],
  names: { workspaceName: string | null | undefined; organizationName: string | null | undefined },
): string {
  if (visibility === "private") return "Only me";
  if (visibility === "organization") return organizationPeopleLabel(names.organizationName);
  return workspacePeopleLabel(names.workspaceName);
}

/** "Who can edit": the two choices, as the agent page offers them. */
export const AGENT_EDIT_ACCESS_OPTIONS = [
  { value: "creator_and_admins", label: "Creator and admins" },
  { value: "everyone", label: "Everyone in workspace" },
] as const satisfies readonly { value: Agent["editAccess"]; label: string }[];

/** Who may change who can use or edit it, and delete it; older servers said `canEdit`. */
export function agentViewerCanManage(agent: Pick<Agent, "viewer">): boolean {
  return agent.viewer.canManage ?? agent.viewer.canEdit;
}

/** Who can use it stays with whoever made the agent and admins. */
export const SHARING_MANAGERS_ONLY = "Only whoever made it, or a workspace admin, can change this.";
export const ONLY_ME_UNAVAILABLE = "Only me chats aren't available here.";
export const ORGANIZATION_ACCESS_ADMIN_ONLY = "Only an organization admin can choose this.";

/** The count beside a field once it is near its limit. */
export function lengthCount(value: string, max: number): string | undefined {
  // The same measure as lengthError: what is saved, without outer spaces.
  const length = value.trim().length;
  return length >= max * 0.9
    ? `${length.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`
    : undefined;
}

/** Why a field is too long, in words; undefined when it fits. */
export function lengthError(value: string, max: number): string | undefined {
  const length = value.trim().length;
  return length > max
    ? `Shorten it to ${max.toLocaleString("en-US")} characters. It has ${length.toLocaleString("en-US")}.`
    : undefined;
}

export const INSTRUCTIONS_HINT =
  "What it does and how. Applies in every chat. Put long reference material in Memory.";
export const INSTRUCTIONS_LONG_HINT =
  "Long instructions slow every reply. Move reference material to Memory.";
/** An older agent whose First message joined its Instructions can be over the limit. */
export const INSTRUCTIONS_OVER_LIMIT_HINT = `Over ${AGENT_INSTRUCTIONS_MAX_LENGTH.toLocaleString("en-US")} characters, so they stay as they are until you shorten them. Other changes save as usual.`;

/**
 * After an in-place editor closes, focus goes back to the pencil that opened
 * it, so keyboard and screen-reader users keep their place; once the pencil
 * is usable again when a save on the page is still finishing.
 */
function useReturnFocus(editing: boolean, disabled = false) {
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  const owed = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) owed.current = true;
    if (editing) owed.current = false;
    wasEditing.current = editing;
    if (owed.current && !disabled) {
      owed.current = false;
      pencil.current?.focus();
    }
  }, [editing, disabled]);
  return pencil;
}

/** What a refusal means here, in words; null for errors the form shows as they come. */
export function agentSaveErrorText(error: unknown): string | null {
  switch (agentErrorCode(error)) {
    case "agent_version_conflict":
      return AGENT_VERSION_CONFLICT;
    case "agent_limit_reached":
      return "This workspace has as many agents as it can keep. Delete one, then try again.";
    default:
      return null;
  }
}

/** Its name is how people ask it in Slack: a refusal of the name, said at the name. */
export function slackNameError(error: unknown): string | null {
  const code = agentErrorCode(error);
  return code === "agent_slack_name_taken" || code === "agent_slack_name_invalid"
    ? userErrorText(error)
    : null;
}

/** Whether this workspace can start Only me chats; undefined until known. */
export function usePrivateChatsAvailable(workspaceId: string): boolean | undefined {
  const { client } = useAppContext();
  const [available, setAvailable] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let live = true;
    client.getSessionTenancyCreateCapabilities(workspaceId).then(
      (capabilities) => {
        if (live) setAvailable(capabilities.canCreatePrivate);
      },
      // Unknown: the server says so if it refuses.
      () => {
        if (live) setAvailable(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return available;
}

/** What Who can use it offers in an agent's workspace, for the form and Settings. */
export function useAgentSharing(workspaceId: string) {
  const context = useAppContext();
  const { workspaces, accessContext } = context;
  const privateChats = usePrivateChatsAvailable(workspaceId);
  const workspace = workspaces.find((row) => row.id === workspaceId);
  return {
    privateChats,
    workspaceName: workspace?.name ?? null,
    // Only shared agents of an organization's workspaces reach its people.
    organizationOption: workspace !== undefined && workspace.kind !== "personal",
    organizationName: workspace ? orgName(workspace.accountId, accessContext.accountGrants) : null,
    // The organization's owner or one of its admins, as the API decides it.
    organizationAdmin:
      workspace !== undefined &&
      canAdministerOrganization({
        accessContext,
        clientConfig: context.clientConfig,
        accountId: workspace.accountId,
      }),
  };
}

/** Who can use it: its choices, each disabled with the reason when it isn't open. */
export function agentVisibilityOptions(input: {
  visibility: AgentVisibility;
  /** Someone who may edit the agent but not manage it keeps who can use it. */
  locked: boolean;
  privateChats: boolean | undefined;
  organizationOption: boolean;
  organizationAdmin: boolean;
  workspaceName: string | null;
  organizationName: string | null;
}) {
  const { visibility } = input;
  const lockedOut = (value: AgentVisibility) => input.locked && value !== visibility;
  return [
    {
      value: "private",
      label: "Only me",
      disabled: lockedOut("private") || (visibility !== "private" && input.privateChats === false),
      disabledReason: lockedOut("private") ? SHARING_MANAGERS_ONLY : ONLY_ME_UNAVAILABLE,
    },
    {
      value: "workspace",
      label: workspacePeopleLabel(input.workspaceName),
      disabled: lockedOut("workspace"),
      disabledReason: SHARING_MANAGERS_ONLY,
    },
    ...(input.organizationOption || visibility === "organization"
      ? [
          {
            value: "organization",
            label: organizationPeopleLabel(input.organizationName),
            disabled:
              lockedOut("organization") ||
              (visibility !== "organization" && !input.organizationAdmin),
            disabledReason: lockedOut("organization")
              ? SHARING_MANAGERS_ONLY
              : ORGANIZATION_ACCESS_ADMIN_ONLY,
          },
        ]
      : []),
  ];
}

/** "Who can edit" a shared agent: its creator and admins, or everyone in the workspace. */
function EditAccessRow({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
  const [pending, setPending] = useState<Agent["editAccess"] | null>(null);
  const canManage = agentViewerCanManage(agent);
  return (
    <SettingRow
      label="Who can edit"
      controlWidth="select"
      data-agent-edit-access=""
      control={
        <RowSelect
          options={AGENT_EDIT_ACCESS_OPTIONS}
          value={pending ?? agent.editAccess}
          disabled={!canManage || pending !== null}
          {...(canManage
            ? {}
            : { disabledReason: "Only whoever made it, or a workspace admin, can change this." })}
          onValueChange={(next) => {
            if (next === agent.editAccess) return;
            setPending(next);
            client
              .updateAgent(workspaceId, agent.id, {
                expectedVersion: agent.version,
                editAccess: next,
              })
              .then(
                (saved) => onSaved(saved),
                (error: unknown) =>
                  toast.error("Couldn't change who can edit it", {
                    description:
                      agentErrorCode(error) === "agent_version_conflict"
                        ? AGENT_VERSION_CONFLICT
                        : userErrorText(error),
                  }),
              )
              .finally(() => setPending(null));
          }}
        />
      }
    />
  );
}

function SourceIcon({ chat }: { chat: Pick<AgentChat, "source"> }) {
  return chat.source === "slack" ? (
    <img
      src={slackLogo}
      alt="Started in Slack"
      title="Started in Slack"
      className="size-4 rounded-[3px]"
      data-agent-chat-source="slack"
    />
  ) : (
    <MessageSquareIcon
      aria-label="Started in the app"
      className="size-4 text-fg-subtle"
      data-agent-chat-source="app"
    />
  );
}

function Prose({ text, empty }: { text: string; empty: string }) {
  return text.trim() ? (
    <p className="m-0 max-h-72 overflow-y-auto text-sm leading-5 break-words whitespace-pre-wrap text-fg">
      {text}
    </p>
  ) : (
    <p className="m-0 text-sm text-fg-muted">{empty}</p>
  );
}

/**
 * Instructions, read and changed in one place: Edit turns the text into a
 * field with Save and Cancel, so nobody leaves Settings to change them.
 */
function InstructionsSection({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
  const lock = useContext(AgentSaveLockContext);
  const [draft, setDraft] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const editing = draft !== null;
  const pencil = useReturnFocus(editing);
  const hintId = useId();
  // Unchanged Instructions are never sent, so only changed ones must fit.
  const changed = draft !== null && draft.trim() !== agent.instructions;
  const overLimitAsStored =
    draft !== null && !changed && lengthError(draft, AGENT_INSTRUCTIONS_MAX_LENGTH) !== undefined;
  const long = draft !== null && draft.length > AGENT_INSTRUCTIONS_SOFT_LIMIT;
  const save = () => {
    if (draft === null || lock.busy) return;
    const tooLong = lengthError(draft, AGENT_INSTRUCTIONS_MAX_LENGTH);
    if (tooLong) {
      setLimitError(tooLong);
      return;
    }
    setSaving(true);
    lock
      .track(
        client.updateAgent(workspaceId, agent.id, {
          expectedVersion: agent.version,
          instructions: draft.trim(),
        }),
      )
      .then(
        (saved) => {
          onSaved(saved);
          setDraft(null);
        },
        (error: unknown) =>
          toast.error("Couldn't save Instructions", {
            description: agentSaveErrorText(error) ?? userErrorText(error),
          }),
      )
      .finally(() => setSaving(false));
  };
  const count = draft === null ? undefined : lengthCount(draft, AGENT_INSTRUCTIONS_MAX_LENGTH);
  return (
    <DetailSection
      title="Instructions"
      actionWidth="icon"
      action={
        agent.viewer.canEdit && !editing ? (
          <IconButton
            ref={pencil}
            label="Edit instructions"
            data-agent-instructions-edit=""
            onClick={() => {
              setLimitError(undefined);
              setDraft(agent.instructions);
            }}
          >
            <PencilIcon />
          </IconButton>
        ) : undefined
      }
    >
      {editing ? (
        <div className="flex flex-col gap-3" data-agent-instructions-editor="">
          <div className="flex flex-col gap-1.5">
            <TextArea
              aria-label="Instructions"
              aria-describedby={hintId}
              aria-invalid={limitError ? true : undefined}
              rows={8}
              autoFocus
              // Fixed while saving, so nothing typed after Save is dropped.
              readOnly={saving}
              value={draft}
              placeholder="What it does and how. Applies in every chat."
              onChange={(event) => {
                setDraft(event.target.value);
                setLimitError(undefined);
              }}
            />
            <div className="flex items-start justify-between gap-3 text-sm">
              <p
                id={hintId}
                className={limitError ? "text-danger" : "text-fg-muted"}
                data-agent-instructions-hint={
                  limitError
                    ? "error"
                    : overLimitAsStored
                      ? "over-limit"
                      : long
                        ? "long"
                        : undefined
                }
              >
                {limitError ??
                  (overLimitAsStored
                    ? INSTRUCTIONS_OVER_LIMIT_HINT
                    : long
                      ? INSTRUCTIONS_LONG_HINT
                      : INSTRUCTIONS_HINT)}
              </p>
              {count ? <span className="shrink-0 text-fg-muted tabular-nums">{count}</span> : null}
            </div>
          </div>
          <InlineEditActions
            saving={saving}
            // Waits for another save here, then saves against its new version.
            unchanged={!changed || lock.busy}
            onCancel={() => {
              setDraft(null);
              setLimitError(undefined);
            }}
            onSave={save}
          />
        </div>
      ) : (
        <Prose text={agent.instructions} empty="None. It works like an ordinary chat." />
      )}
    </DetailSection>
  );
}

/** Cancel and Save under a part of Settings edited where it is shown. */
function InlineEditActions({
  saving,
  unchanged,
  onCancel,
  onSave,
}: {
  saving: boolean;
  unchanged: boolean;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <div className="flex items-center justify-end gap-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="pointer-coarse:h-11"
        disabled={saving}
        onClick={onCancel}
      >
        Cancel
      </Button>
      <Button
        type="button"
        size="sm"
        className="pointer-coarse:h-11"
        disabled={saving || unchanged}
        onClick={onSave}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

/**
 * One save at a time across the parts of agent Settings edited in place.
 * Each saves against the agent's current version, so a second save waits
 * for the first to return the new one instead of failing as if someone else
 * had changed the agent.
 */
type AgentSaveLock = { busy: boolean; track: <T>(save: Promise<T>) => Promise<T> };

const AgentSaveLockContext = createContext<AgentSaveLock>({
  busy: false,
  track: (save) => save,
});

function useAgentSaveLock(): AgentSaveLock {
  const [pending, setPending] = useState(0);
  const track = useCallback(<T,>(save: Promise<T>) => {
    setPending((count) => count + 1);
    return save.finally(() => setPending((count) => count - 1));
  }, []);
  return useMemo(() => ({ busy: pending > 0, track }), [pending, track]);
}

/**
 * Its icon as the picker edits it: an image it has stays until another is
 * picked, and an agent without one shows its initials, as everywhere else.
 */
function agentIconDraft(agent: Agent): SessionAvatarDraft {
  return sessionAvatarDraft(
    agent.avatar,
    sessionAvatarSeedHue(sessionAvatarFallbackHue(agent.id)),
    "letters",
  );
}

/**
 * The top of Settings: its icon, name and description, each changed where it
 * is shown. The icon saves when its picker closes; the pencil turns name and
 * description into fields with Cancel and Save, like Instructions.
 */
function AgentIdentitySection({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
  const canEdit = agent.viewer.canEdit;
  const [draft, setDraft] = useState<{ name: string; description: string } | null>(null);
  const [errors, setErrors] = useState<{ name?: string; description?: string }>({});
  const [saving, setSaving] = useState(false);
  const image = agent.avatar?.kind === "image" ? agent.avatar : null;
  const [icon, setIcon] = useState(() => agentIconDraft(agent));
  const [iconErrors, setIconErrors] = useState<{ emoji?: string; letters?: string }>({});
  const [iconOpen, setIconOpen] = useState(false);
  const [iconSaving, setIconSaving] = useState(false);
  // What the picker showed when it opened: closing it unchanged saves nothing.
  const iconAtOpen = useRef(icon);
  const editing = draft !== null;
  // One save at a time on Settings, so two of your own never look like someone else's.
  const lock = useContext(AgentSaveLockContext);
  const busy = saving || iconSaving || lock.busy;
  const pencil = useReturnFocus(editing, busy);

  const update = (change: Omit<UpdateAgentRequest, "expectedVersion">) =>
    lock.track(
      client.updateAgent(workspaceId, agent.id, { expectedVersion: agent.version, ...change }),
    );
  const failed = (title: string, error: unknown) =>
    toast.error(title, { description: agentSaveErrorText(error) ?? userErrorText(error) });

  const save = () => {
    // Never alongside an icon save: both would send the same version.
    if (!draft || busy) return;
    const name = draft.name.trim();
    const description = draft.description.trim();
    const nameError = name ? lengthError(name, AGENT_NAME_MAX_LENGTH) : "Give it a name.";
    const descriptionError = lengthError(description, AGENT_DESCRIPTION_MAX_LENGTH);
    setErrors({
      ...(nameError ? { name: nameError } : {}),
      ...(descriptionError ? { description: descriptionError } : {}),
    });
    if (nameError || descriptionError) return;
    const change: Omit<UpdateAgentRequest, "expectedVersion"> = {
      ...(name !== agent.name ? { name } : {}),
      ...(description !== agent.description ? { description } : {}),
    };
    setSaving(true);
    update(change)
      .then(
        (saved) => {
          onSaved(saved);
          setDraft(null);
        },
        (error: unknown) => {
          // The text stays, so nothing typed is lost.
          const atName = slackNameError(error);
          if (atName) setErrors({ name: atName });
          else failed("Couldn't save", error);
        },
      )
      .finally(() => setSaving(false));
  };

  const closeIcon = () => {
    const problems = sessionAvatarDraftErrors(icon, agent.name, image);
    setIconOpen(false);
    setIconErrors({});
    // Nothing else to back out to here: an icon that can't be saved is
    // dropped and the saved one stays.
    if (problems.emoji || problems.letters) {
      setIcon(agentIconDraft(agent));
      return;
    }
    const avatar = sessionAvatarFromDraft(icon, agent.name, image);
    const before = sessionAvatarFromDraft(iconAtOpen.current, agent.name, image);
    if (JSON.stringify(avatar) === JSON.stringify(before)) return;
    setIconSaving(true);
    update({ avatar })
      .then(onSaved, (error: unknown) => {
        setIcon(agentIconDraft(agent));
        failed("Couldn't change its icon", error);
      })
      .finally(() => setIconSaving(false));
  };

  return (
    <div className="flex min-w-0 items-start gap-4 py-8" data-agent-identity="">
      {canEdit ? (
        <SessionAvatarPickerButton
          label="Icon"
          badge="quiet"
          // Closed, it shows the saved icon, never a draft that is still saving.
          draft={iconOpen ? icon : agentIconDraft(agent)}
          onChange={(next) => {
            setIcon(next);
            setIconErrors({});
          }}
          name={agent.name}
          image={image}
          errors={iconErrors}
          workspaceId={workspaceId}
          seed={agent.id}
          open={iconOpen}
          onOpenChange={(open) => {
            if (open) {
              if (busy) return;
              const current = agentIconDraft(agent);
              iconAtOpen.current = current;
              setIcon(current);
              setIconOpen(true);
            } else {
              closeIcon();
            }
          }}
        />
      ) : (
        <SessionAvatar
          avatar={agentAvatar(agent)}
          name={agent.name}
          workspaceId={workspaceId}
          seed={agent.id}
          size="lg"
        />
      )}
      <DetailSection
        className="flex-1 py-0"
        title={editing ? undefined : agent.name}
        description={editing ? undefined : agent.description || undefined}
        actionWidth="icon"
        action={
          canEdit && !editing ? (
            <IconButton
              ref={pencil}
              label="Edit name and description"
              data-agent-identity-edit=""
              disabled={busy}
              onClick={() => {
                setErrors({});
                setDraft({ name: agent.name, description: agent.description });
              }}
            >
              <PencilIcon />
            </IconButton>
          ) : undefined
        }
      >
        {draft ? (
          <div className="flex flex-col gap-3" data-agent-identity-editor="">
            <FieldStack>
              <Field
                label="Name"
                error={errors.name}
                aside={lengthCount(draft.name, AGENT_NAME_MAX_LENGTH)}
              >
                <TextInput
                  value={draft.name}
                  readOnly={saving}
                  autoFocus
                  autoComplete="off"
                  placeholder="Release manager"
                  onChange={(event) => {
                    setDraft({ ...draft, name: event.target.value });
                    setErrors(({ name: _drop, ...rest }) => rest);
                  }}
                />
              </Field>
              <Field
                label="What it helps with"
                optional
                error={errors.description}
                aside={lengthCount(draft.description, AGENT_DESCRIPTION_MAX_LENGTH)}
              >
                <TextInput
                  value={draft.description}
                  readOnly={saving}
                  autoComplete="off"
                  placeholder="Plans and checks our weekly releases"
                  onChange={(event) => {
                    setDraft({ ...draft, description: event.target.value });
                    setErrors(({ description: _drop, ...rest }) => rest);
                  }}
                />
              </Field>
            </FieldStack>
            <InlineEditActions
              saving={saving}
              // Waits for another save here, then saves against its new version.
              unchanged={
                busy ||
                (draft.name.trim() === agent.name && draft.description.trim() === agent.description)
              }
              onCancel={() => {
                setDraft(null);
                setErrors({});
              }}
              onSave={save}
            />
          </div>
        ) : null}
      </DetailSection>
    </div>
  );
}

/** Who can use it, chosen in place; Only me asks first when it is in Slack. */
function AgentAudienceChoice({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
  const sharing = useAgentSharing(agent.workspaceId);
  const [pending, setPending] = useState<AgentVisibility | null>(null);
  const [confirming, setConfirming] = useState(false);
  const visibility = pending ?? agent.visibility;
  const change = (next: AgentVisibility) => {
    setPending(next);
    client
      .updateAgent(workspaceId, agent.id, { expectedVersion: agent.version, visibility: next })
      .then(onSaved, (error: unknown) =>
        toast.error("Couldn't change who can use it", {
          description: agentSaveErrorText(error) ?? userErrorText(error),
        }),
      )
      .finally(() => setPending(null));
  };
  return (
    <>
      <SegmentedControl
        size="sm"
        aria-label="Who can use it"
        data-agent-visibility=""
        options={agentVisibilityOptions({
          visibility: agent.visibility,
          locked: !agentViewerCanManage(agent),
          ...sharing,
        })}
        value={visibility}
        onValueChange={(next) => {
          const chosen = next as AgentVisibility;
          if (chosen === agent.visibility || pending) return;
          if (chosen === "private" && agent.slack.length > 0) setConfirming(true);
          else change(chosen);
        }}
      />
      {agent.visibility === "organization" ? (
        <p className="m-0 text-xs text-fg-muted">
          {slackAgentOpenDisclosure(agent.name, sharing.workspaceName ?? "")}
        </p>
      ) : null}
      <DestructiveConfirm
        open={confirming}
        onOpenChange={setConfirming}
        title="Make it Only me?"
        consequences={["Only me agents stay in the app, so it stops answering in Slack."]}
        confirmLabel="Make it Only me"
        pendingLabel="Saving…"
        onConfirm={async () => {
          change("private");
          return true;
        }}
      />
    </>
  );
}

function AgentChats({
  agent,
  workspaceId,
  title = "Chats",
}: {
  agent: Agent;
  workspaceId: string;
  title?: string | undefined;
}) {
  const navigate = useNavigate();
  // Recent work shows everyone's runs of a shared agent; its triggers run as their owners.
  const [filter, setFilter] = useState<AgentChatsFilter>(
    title === "Chats" || agent.visibility === "private" ? "yours" : "everyone",
  );
  const chats = useAgentChats(workspaceId, agent.id, filter);
  // Switching Yours and Everyone's keeps the old list, dimmed, until the new one is in.
  const listed = useHeldWhileLoading(chats.chats, filter, `${workspaceId}:${agent.id}`);
  // An Only me agent's chats are all its owner's.
  const shared = agent.visibility !== "private";
  return (
    <DetailSection
      title={title}
      action={
        shared ? (
          <SegmentedControl
            size="sm"
            aria-label="Whose chats"
            options={CHAT_FILTERS}
            value={filter}
            onValueChange={setFilter}
          />
        ) : undefined
      }
    >
      <ContentSwap swapKey={listed.key} stale={listed.stale}>
        {listed.value === undefined ? (
          <RowList label="Chats" flush busy>
            <ListRowSkeleton count={2} />
          </RowList>
        ) : chats.error && listed.value.length === 0 ? (
          <ErrorMessage
            variant="inline"
            title="Couldn't load chats"
            {...apiErrorDetails(chats.error)}
            action={
              <Button type="button" variant="outline" size="sm" onClick={chats.reload}>
                Try again
              </Button>
            }
          >
            {userErrorText(chats.error)}
          </ErrorMessage>
        ) : listed.value.length === 0 ? (
          <p className="text-sm text-fg-muted">
            {listed.key === "yours" ? "You haven't chatted with it yet." : "No chats yet."}
          </p>
        ) : (
          <>
            <RowList label="Chats" flush>
              {listed.value.map((chat) => {
                const href = `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(chat.sessionId)}`;
                return (
                  <ListRow
                    key={chat.sessionId}
                    leading={<SourceIcon chat={chat} />}
                    title={chat.title?.trim() || "Untitled chat"}
                    meta={[<RelativeTime key="time" date={chat.updatedAt} />]}
                    href={href}
                    linkProps={{ onClick: inAppClick(() => void navigate({ href })) }}
                  />
                );
              })}
            </RowList>
            {chats.loadMore || chats.loadingMore ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                disabled={chats.loadingMore}
                onClick={() => chats.loadMore?.()}
              >
                {chats.loadingMore ? "Loading…" : "Show more"}
              </Button>
            ) : null}
          </>
        )}
      </ContentSwap>
    </DetailSection>
  );
}

function MemoryRow({
  agent,
  workspaceId,
  onSaved,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
}) {
  const { client } = useAppContext();
  const [pending, setPending] = useState<boolean | null>(null);
  const enabled = pending ?? agent.memory.enabled;
  return (
    <SettingRow
      label="Learn from chats"
      description={
        enabled
          ? agent.memory.reviewFirst
            ? "It keeps what it learns, after someone approves it."
            : "It keeps what it learns and uses it in later chats."
          : "Each chat starts fresh."
      }
      control={
        <Switch
          aria-label="Learn from chats"
          checked={enabled}
          pending={pending !== null}
          disabled={!agent.viewer.canEdit}
          disabledReason="Only whoever made it, or a workspace admin, can change this."
          onCheckedChange={(next) => {
            setPending(next);
            client
              .updateAgent(workspaceId, agent.id, {
                expectedVersion: agent.version,
                memoryEnabled: next,
              })
              .then(
                (saved) => onSaved(saved),
                (error: unknown) =>
                  toast.error("Couldn't change Memory", {
                    description:
                      agentErrorCode(error) === "agent_version_conflict"
                        ? AGENT_VERSION_CONFLICT
                        : userErrorText(error),
                  }),
              )
              .finally(() => setPending(null));
          }}
        />
      }
    />
  );
}

/** The page's frame while the agent loads or can't be read. */
function useAgentOrFallback(
  workspaceId: string,
  agentId: string,
  backLabel: string,
  onBack: () => void,
) {
  const state = useAgent(workspaceId, agentId);
  const back = { label: backLabel, onClick: onBack };
  const agent = state.agent;
  let fallback: ReactNode = null;
  if (agent === undefined) {
    fallback = (
      <DetailPage back={back}>
        <DetailSkeleton sections={3} />
      </DetailPage>
    );
  } else if (agent === null) {
    fallback = (
      <DetailPage back={back}>
        {state.error ? (
          <ErrorMessage
            title="Couldn't load this agent"
            {...apiErrorDetails(state.error)}
            action={
              <Button type="button" variant="outline" size="sm" onClick={state.reload}>
                Try again
              </Button>
            }
          >
            {userErrorText(state.error)}
          </ErrorMessage>
        ) : (
          <ErrorMessage title="This agent isn't available">
            It was deleted, or you can't use it.
          </ErrorMessage>
        )}
      </DetailPage>
    );
  }
  return { state, agent: agent ?? null, back, fallback };
}

export type { AgentReadinessItem } from "./agent-status";

/**
 * Ready to work: what the server's readiness check says is still missing.
 * Shown only while something required is; the setup page finishes it.
 */
export function AgentReadinessSection({
  items,
  onFinish,
}: {
  items: readonly AgentReadinessItem[];
  onFinish?: (() => void) | undefined;
}) {
  const missing = items.filter((item) => item.required && !item.ready);
  if (missing.length === 0) return null;
  const done = items.filter((item) => item.required && item.ready).length;
  const required = items.filter((item) => item.required).length;
  return (
    <Section
      title="Ready to work"
      description={`${done} of ${required} required ready. Its automations stay off until all are.`}
      variant="group"
      className="py-8"
      data-agent-readiness=""
      action={
        onFinish ? (
          <Button type="button" size="sm" onClick={onFinish}>
            Finish setup
          </Button>
        ) : undefined
      }
    >
      {items.map((item) => (
        <SettingRow
          key={item.key}
          data-agent-readiness-item={item.key}
          label={item.label}
          description={
            item.ready ? (item.required ? "Required" : "Optional") : (item.reason ?? "Required")
          }
          control={
            <StatusBadge
              variant="dot"
              status={item.ready ? "ready" : item.required ? "incomplete" : "not_connected"}
            >
              {item.ready ? "Ready" : item.required ? "Missing" : "Not set up"}
            </StatusBadge>
          }
        />
      ))}
    </Section>
  );
}

/**
 * Whether its ready-made template needs a repository ("required") or can use
 * one ("optional"). Undefined while the templates are read.
 */
function useTemplateRepository(
  workspaceId: string,
  templateKey: string | null,
): "required" | "optional" | null | undefined {
  const { client } = useAppContext();
  const [facts, setFacts] = useState<{
    key: string;
    repository: "required" | "optional" | null;
  } | null>(null);
  useEffect(() => {
    if (!templateKey) return;
    let live = true;
    client.listAgentTemplates(workspaceId).then(
      (list) => {
        const template = list.find((entry) => entry.key === templateKey);
        if (live) setFacts({ key: templateKey, repository: template?.setup?.repository ?? null });
      },
      () => live && setFacts({ key: templateKey, repository: null }),
    );
    return () => {
      live = false;
    };
  }, [client, templateKey, workspaceId]);
  if (!templateKey) return null;
  return facts?.key === templateKey ? facts.repository : undefined;
}

export function AgentPage({
  workspaceId,
  agentId,
  readinessItems,
  onFinishSetup,
}: {
  workspaceId: string;
  agentId: string;
  /** Unused since the page is one column; kept so existing hosts compile. */
  readiness?: AgentReadinessSummary | null | undefined;
  /** Its readiness check, item by item. */
  readinessItems?: readonly AgentReadinessItem[] | undefined;
  /** Unused since the page is one column; kept so existing hosts compile. */
  worksWellWith?: string | null | undefined;
  /** Opens its setup page (Enable) to finish what is missing. */
  onFinishSetup?: ((agent: Agent) => void) | undefined;
}) {
  const { githubRepos } = useAppContext();
  const navigate = useNavigate();
  const toList = () =>
    void navigate({ to: "/workspaces/$workspaceId/agents", params: { workspaceId } });
  const { state, agent, back, fallback } = useAgentOrFallback(
    workspaceId,
    agentId,
    "Agents",
    toList,
  );
  const triggers = useAgentTriggerTasks(workspaceId, agentId);
  // The server's readiness check, unless the host passed its own.
  const checked = useAgentsReadiness(workspaceId, agent ? [agent] : undefined).get(agentId);
  const templateRepository = useTemplateRepository(workspaceId, agent?.templateKey ?? null);
  if (!agent) return <>{fallback}</>;
  // One column: what it does, when it works and its recent work. Who can use
  // and edit it, its model and what it cost are on Settings and Usage; what it
  // still needs shows once, as the readiness list, not again as a badge.
  const items = readinessItems ?? (checked ? agentReadinessItems(checked) : undefined);
  const saved = (next: Agent) => {
    state.set(next);
    forgetSessionAgent(workspaceId, next.id);
  };
  const chat = () =>
    void navigate({
      to: "/workspaces/$workspaceId/sessions",
      params: { workspaceId },
      search: { agent: agent.id },
    });
  const settings = () =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId/settings",
      params: { workspaceId, agentId: agent.id },
    });
  return (
    <DetailPage back={back}>
      <DetailPageHeader
        inlineActions
        leading={
          <SessionAvatar
            avatar={agentAvatar(agent)}
            name={agent.name}
            workspaceId={workspaceId}
            seed={agent.id}
            size="lg"
          />
        }
        title={agent.name}
        chips={agent.visibility === "private" ? <MetaChip variant="soft">Only me</MetaChip> : null}
        meta={agent.description ? [agent.description] : undefined}
        actions={
          <>
            <IconButton label="Settings" onClick={settings} data-agent-settings="">
              <SettingsIcon />
            </IconButton>
            <Button type="button" size="sm" className="pointer-coarse:h-11" onClick={chat}>
              Chat
            </Button>
          </>
        }
      />
      <DetailPageBody>
        {items ? (
          <AgentReadinessSection
            items={items}
            onFinish={onFinishSetup ? () => onFinishSetup(agent) : undefined}
          />
        ) : null}
        <AgentWhenItWorks
          agent={agent}
          workspaceId={workspaceId}
          tasks={triggers.tasks}
          setTasks={triggers.setTasks}
        />
        {agentRepositoriesShown({
          agent,
          catalogSize: githubRepos?.length ?? 0,
          templateRepository,
        }) ? (
          <AgentRepositories
            agent={agent}
            workspaceId={workspaceId}
            onSaved={saved}
            required={templateRepository === "required"}
          />
        ) : null}
        <AgentChats agent={agent} workspaceId={workspaceId} title="Recent work" />
      </DetailPageBody>
    </DetailPage>
  );
}

/**
 * An agent's Settings: its icon, name and description, Instructions, Can use,
 * Memory, who can use and edit it (with Slack), Skills, export and delete.
 * Each part is changed where it is shown and saves on its own.
 */
export function AgentSettingsPage({
  workspaceId,
  agentId,
  renderSlack,
}: {
  workspaceId: string;
  agentId: string;
  /** Where it is available in Slack, rendered under the app row. */
  renderSlack?: AgentSlackSlot | undefined;
}) {
  const { client, workspaces, accessContext } = useAppContext();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const saveLock = useAgentSaveLock();
  const toAgent = () =>
    void navigate({
      to: "/workspaces/$workspaceId/agents/$agentId",
      params: { workspaceId, agentId },
    });
  const { state, agent, back, fallback } = useAgentOrFallback(
    workspaceId,
    agentId,
    "Agent",
    toAgent,
  );
  if (!agent) return <>{fallback}</>;
  const workspace = workspaces.find((row) => row.id === agent.workspaceId);
  const workspaceName = workspace?.name ?? null;
  const organizationName = workspace
    ? orgName(workspace.accountId, accessContext.accountGrants)
    : null;
  const saved = (next: Agent) => {
    state.set(next);
    forgetSessionAgent(workspaceId, next.id);
  };
  return (
    <DetailPage back={{ ...back, label: agent.name }}>
      <DetailPageHeader
        inlineActions
        title="Settings"
        actions={
          <IconButton label="Export" onClick={() => downloadAgentFile(agent)}>
            <DownloadIcon />
          </IconButton>
        }
      />
      <DetailPageBody>
        <AgentSaveLockContext.Provider value={saveLock}>
          <AgentIdentitySection agent={agent} workspaceId={workspaceId} onSaved={saved} />
          <InstructionsSection agent={agent} workspaceId={workspaceId} onSaved={saved} />
        </AgentSaveLockContext.Provider>
        <AgentModel agent={agent} workspaceId={workspaceId} onSaved={saved} />
        <AgentCanUse agent={agent} workspaceId={workspaceId} onSaved={saved} />
        <DetailSection title="Memory">
          <MemoryRow agent={agent} workspaceId={workspaceId} onSaved={saved} />
          <AgentMemoryEntries agent={agent} workspaceId={workspaceId} />
        </DetailSection>
        <DetailSection title="Who can use it">
          {agent.viewer.canEdit ? (
            <AgentAudienceChoice agent={agent} workspaceId={workspaceId} onSaved={saved} />
          ) : (
            <p className="m-0 text-sm text-fg">
              {agentAudienceLabel(agent.visibility, {
                workspaceName,
                organizationName,
              })}
            </p>
          )}
          {agent.visibility !== "private" ? (
            <EditAccessRow agent={agent} workspaceId={workspaceId} onSaved={saved} />
          ) : null}
          {/* The host's Slack rows name the app as each Slack workspace knows it. */}
          {agent.slack.length > 0 && !renderSlack ? (
            <p className="m-0 text-sm text-fg-muted" data-agent-slack-line="">
              Ask in Slack:{" "}
              <code className="rounded-[4px] bg-muted px-1 py-0.5 text-xs text-fg">
                {slackAgentCallText(agent.name)}
              </code>
            </p>
          ) : null}
          {renderSlack ? renderSlack({ agent, onAgentChange: saved }) : null}
        </DetailSection>
        <AgentSkills agent={agent} workspaceId={workspaceId} onSaved={saved} />
        {agentViewerCanManage(agent) ? (
          <SettingDangerRow
            label="Delete agent"
            description="Its chats stay as ordinary chats."
            onClick={() => setDeleting(true)}
          />
        ) : null}
      </DetailPageBody>
      <DestructiveConfirm
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${agent.name}?`}
        consequences={[
          "Its chats stay and continue as ordinary chats.",
          ...(agent.slack.length > 0 ? ["It stops answering in Slack."] : []),
          ...(agent.memory.collectionId ? ["Its Memory stays in Knowledge."] : []),
        ]}
        confirmLabel="Delete agent"
        pendingLabel="Deleting…"
        onConfirm={async () => {
          try {
            await client.deleteAgent(workspaceId, agent.id);
            forgetSessionAgent(workspaceId, agent.id);
            toast.success(`Deleted ${agent.name}`);
            void navigate({ to: "/workspaces/$workspaceId/agents", params: { workspaceId } });
            return true;
          } catch (error) {
            toast.error(`Couldn't delete ${agent.name}`, { description: userErrorText(error) });
            return false;
          }
        }}
      />
    </DetailPage>
  );
}
