import { NativeMenu, type MenuAction } from "@/native-menu";
import {
  defaultRepositoryMountPath,
  normalizeRepositoryTransportUri,
} from "@opengeni/contracts/repository-paths";
import type {
  Channel,
  GitHubRepository,
  MachineView,
  ResourceRef,
  SandboxBackend,
  SessionVisibility,
  WorkspaceDefaultExecutionTarget,
} from "@opengeni/sdk";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import {
  fontStyle,
  Icon,
  useNativeTimelineTheme,
  type NativeIconName,
} from "@opengeni/react-native/timeline";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useAccount } from "@/account";
import {
  defaultRunsOn,
  managedSandboxOffered,
  runsOnAttention,
  runsOnMenu,
  runsOnRequest,
  type RunsOn,
} from "@/runs-on";
import { openOnWeb, webPaths } from "@/web-links";

/** The repository resource web's composer attaches for a workspace GitHub repository. */
export function gitHubRepositoryResource(repo: GitHubRepository): ResourceRef {
  const uri = normalizeRepositoryTransportUri(repo.cloneUrl);
  return {
    kind: "repository",
    uri,
    ref: repo.defaultBranch,
    provider: "github",
    mountPath: defaultRepositoryMountPath(uri, "github"),
    githubRepositoryId: repo.id,
    githubInstallationId: repo.installationId,
  };
}

/** A machine this person can run a new chat on (web's "Runs on" machines). */
function selectableMachine(machine: MachineView): boolean {
  return machine.kind === "selfhosted" && !machine.isSessionGroup;
}

/** Built-in tool servers the workspace manages; the composer lists connectors only. */
const BUILT_IN_TOOL_SERVERS = new Set(["opengeni", "files", "docs"]);

export interface NewSessionConnector {
  id: string;
  name: string;
}

/** The choices a new chat carries, as the server-synced draft stores them. */
export interface NewSessionChoices {
  visibility: SessionVisibility;
  repositoryIds: number[];
  /** Where the person chose to run it; null follows the default placement. */
  runsOn: RunsOn | null;
  /** The project (workspace channel); null is Default. */
  channelId: string | null;
  /** Connectors turned off for this chat; the rest follow the workspace defaults. */
  excludedConnectorIds: string[];
}

const EMPTY_CHOICES: NewSessionChoices = {
  visibility: "workspace",
  repositoryIds: [],
  runsOn: null,
  channelId: null,
  excludedConnectorIds: [],
};

export interface NewSessionOptions {
  visibility: SessionVisibility;
  /** True once the person (or their restored draft) picked who can see the chat. */
  visibilityChosen: boolean;
  canCreatePrivate: boolean;
  setVisibility(next: SessionVisibility): void;
  repositories: GitHubRepository[];
  selectedRepositoryIds: number[];
  toggleRepository(id: number): void;
  machines: MachineView[];
  /** The deployment's managed sandbox backend, when known. */
  sandboxBackend: SandboxBackend | undefined;
  /**
   * Where the chat runs: the person's choice, else the default placement the
   * server applies (their own default machine, then the workspace's). Null
   * means the deployment default.
   */
  runsOn: RunsOn | null;
  setRunsOn(next: RunsOn): void;
  /** The person's own default placement, from the new-session draft (only while usable). */
  setMemberDefault(next: WorkspaceDefaultExecutionTarget | null): void;
  /** Why Send is held for where the chat would run (its machine is offline), or null. */
  runsOnAttention: string | null;
  projects: Channel[];
  channelId: string | null;
  setChannelId(next: string | null): void;
  connectors: NewSessionConnector[];
  excludedConnectorIds: string[];
  toggleConnector(id: string): void;
  /** True once this workspace's lists have loaded (a restored draft can apply). */
  ready: boolean;
  /** The current choices, for the synced draft. */
  choices: NewSessionChoices;
  /** Apply choices restored from the synced draft. */
  apply(next: Partial<NewSessionChoices>): void;
  /** Fields for `createSession` (resources excludes attachments). */
  request(): {
    visibility?: SessionVisibility;
    targetSandboxId?: string;
    sandboxBackend?: SandboxBackend;
    channelId?: string;
    excludedMcpServerIds?: string[];
    resources: ResourceRef[];
  };
  reset(): void;
}

/**
 * The new chat's options behind the composer's +: its project, who can see
 * it, which repositories and connectors it uses, and where it
 * runs. A list without entries is simply not offered. Choices reset with the
 * workspace.
 */
export function useNewSessionOptions(workspaceId: string | null): NewSessionOptions {
  const t = useOpenGeniText();
  const { client, config, workspace } = useAccount();
  const sandboxBackend = config?.defaultSandboxBackend;
  const workspaceSettings = workspace?.id === workspaceId ? workspace?.settings : undefined;
  const [state, setState] = useState<
    NewSessionChoices & {
      workspaceId: string | null;
      visibilityChosen: boolean;
      memberDefault: WorkspaceDefaultExecutionTarget | null;
    }
  >({
    workspaceId,
    visibilityChosen: false,
    memberDefault: null,
    ...EMPTY_CHOICES,
  });
  const [catalog, setCatalog] = useState<{
    workspaceId: string | null;
    canCreatePrivate: boolean;
    defaultVisibility: SessionVisibility;
    repositories: GitHubRepository[];
    machines: MachineView[];
    machinesLoaded: boolean;
    projects: Channel[];
    connectors: NewSessionConnector[];
  }>({
    workspaceId: null,
    canCreatePrivate: false,
    defaultVisibility: "workspace",
    repositories: [],
    machines: [],
    machinesLoaded: false,
    projects: [],
    connectors: [],
  });

  useEffect(() => {
    if (!workspaceId) return;
    let current = true;
    // Each list is optional: a deployment without GitHub, machines, projects
    // or connectors simply omits that choice.
    void Promise.all([
      client
        .getSessionTenancyCreateCapabilities(workspaceId)
        .then((caps) => ({
          canCreatePrivate: caps.canCreatePrivate,
          defaultVisibility: caps.defaultVisibility ?? ("workspace" as const),
        }))
        .catch(() => ({ canCreatePrivate: false, defaultVisibility: "workspace" as const })),
      client
        .listGitHubRepositories(workspaceId)
        .then((response) => response.repositories.filter((repo) => !repo.archived))
        .catch(() => [] as GitHubRepository[]),
      client
        .listMachines(workspaceId)
        .then((response) => ({
          machines: response.machines.filter(selectableMachine),
          machinesLoaded: true,
        }))
        .catch(() => ({ machines: [] as MachineView[], machinesLoaded: false })),
      client.listChannels(workspaceId).catch(() => [] as Channel[]),
      client
        .listCapabilities(workspaceId)
        .then((capabilities) =>
          capabilities.items.flatMap((item) =>
            item.kind === "mcp" &&
            item.enabled &&
            item.runtime.available &&
            item.runtime.mcpServerId &&
            !BUILT_IN_TOOL_SERVERS.has(item.runtime.mcpServerId)
              ? [{ id: item.runtime.mcpServerId, name: item.name }]
              : [],
          ),
        )
        .catch(() => [] as NewSessionConnector[]),
    ]).then(([tenancy, repositories, fleet, projects, connectors]) => {
      if (current) {
        setCatalog({
          workspaceId,
          ...tenancy,
          repositories,
          ...fleet,
          projects,
          connectors,
        });
      }
    });
    return () => {
      current = false;
    };
  }, [client, workspaceId]);

  const own =
    state.workspaceId === workspaceId
      ? state
      : { workspaceId, ...EMPTY_CHOICES, visibilityChosen: false, memberDefault: null };
  const ready = catalog.workspaceId === workspaceId;
  const repositories = ready ? catalog.repositories : [];
  const machines = ready ? catalog.machines : [];
  const machinesLoaded = ready && catalog.machinesLoaded;
  const projects = ready ? catalog.projects : [];
  const connectors = ready ? catalog.connectors : [];
  const canCreatePrivate = ready && catalog.canCreatePrivate;
  const patch = useCallback(
    (
      next: Partial<NewSessionChoices> & { memberDefault?: WorkspaceDefaultExecutionTarget | null },
    ) =>
      setState((current) => ({
        ...(current.workspaceId === workspaceId
          ? current
          : { workspaceId, ...EMPTY_CHOICES, visibilityChosen: false, memberDefault: null }),
        ...next,
        ...(next.visibility !== undefined ? { visibilityChosen: true } : {}),
        workspaceId,
      })),
    [workspaceId],
  );
  // Match the web: show the server's actual default until the person chooses.
  const visibility = canCreatePrivate
    ? own.visibilityChosen
      ? own.visibility
      : catalog.defaultVisibility
    : "workspace";
  // Only a choice the person made is sent; otherwise the server's default
  // applies, so a failed capability read can never widen a private default.
  const visibilityChosen = canCreatePrivate && own.visibilityChosen;
  // A chosen machine stays chosen even when it is offline or gone, so the
  // composer can say so instead of quietly running the chat somewhere else.
  // A managed choice on a deployment without managed sandboxes is no choice.
  const chosenRunsOn =
    own.runsOn?.kind === "managed" && !managedSandboxOffered(sandboxBackend) ? null : own.runsOn;
  const runsOn = chosenRunsOn ?? defaultRunsOn(own.memberDefault, workspaceSettings);
  const attention = ready ? runsOnAttention(t, { machines, machinesLoaded, runsOn }) : null;
  const selectedRepositoryIds = own.repositoryIds.filter((id) =>
    repositories.some((repo) => repo.id === id),
  );
  const channelId = projects.some((project) => project.id === own.channelId) ? own.channelId : null;
  const excludedConnectorIds = own.excludedConnectorIds.filter((id) =>
    connectors.some((connector) => connector.id === id),
  );
  const toggle = <T,>(list: T[], value: T) =>
    list.includes(value) ? list.filter((each) => each !== value) : [...list, value];
  const choices: NewSessionChoices = ready
    ? {
        visibility,
        repositoryIds: selectedRepositoryIds,
        runsOn: chosenRunsOn,
        channelId,
        excludedConnectorIds,
      }
    : own;

  return {
    visibility,
    visibilityChosen,
    canCreatePrivate,
    setVisibility: (next) => patch({ visibility: next }),
    repositories,
    selectedRepositoryIds,
    toggleRepository: (id) => patch({ repositoryIds: toggle(own.repositoryIds, id) }),
    machines,
    sandboxBackend,
    runsOn,
    setRunsOn: (next) => patch({ runsOn: next }),
    setMemberDefault: (next) => patch({ memberDefault: next }),
    runsOnAttention: attention,
    projects,
    channelId,
    setChannelId: (next) => patch({ channelId: next }),
    connectors,
    excludedConnectorIds,
    toggleConnector: (id) =>
      patch({ excludedConnectorIds: toggle(own.excludedConnectorIds, id).sort() }),
    ready,
    choices,
    apply: (next) => patch(next),
    request: () => ({
      // An explicit Workspace must not silently fall back to an Only me default.
      ...(visibilityChosen ? { visibility } : {}),
      ...runsOnRequest(chosenRunsOn, sandboxBackend),
      ...(channelId ? { channelId } : {}),
      ...(excludedConnectorIds.length > 0 ? { excludedMcpServerIds: excludedConnectorIds } : {}),
      resources: repositories
        .filter((repo) => selectedRepositoryIds.includes(repo.id))
        .map(gitHubRepositoryResource),
    }),
    // A new chat starts in the same project, as web keeps the selected project.
    // Who can see it returns to the server's default.
    reset: () =>
      setState((current) => ({
        ...(current.workspaceId === workspaceId
          ? current
          : { workspaceId, ...EMPTY_CHOICES, memberDefault: null }),
        repositoryIds: [],
        excludedConnectorIds: [],
        visibility: EMPTY_CHOICES.visibility,
        visibilityChosen: false,
        workspaceId,
      })),
  };
}

/**
 * The composer's "Runs on" submenu, or null when there is nothing to choose
 * (no Connected Machines, and the chat runs on the managed sandbox).
 */
export function runsOnMenuAction(
  t: OpenGeniText,
  options: Pick<NewSessionOptions, "machines" | "runsOn" | "sandboxBackend">,
): MenuAction | null {
  if (options.machines.length === 0 && options.runsOn?.kind !== "machine") return null;
  const menu = runsOnMenu(t, {
    machines: options.machines,
    runsOn: options.runsOn,
    backend: options.sandboxBackend,
  });
  return {
    id: "runs-on",
    title: `Runs on · ${menu.value}`,
    image: "desktopcomputer",
    subactions: menu.rows.map((row) => ({
      id: `runs-on:${row.id}`,
      title: row.title,
      state: row.on ? ("on" as const) : ("off" as const),
      attributes: { disabled: row.disabled },
    })),
  };
}

/**
 * The composer's + as a native menu (web's mobile + panel): camera, photos and videos, files,
 * then the new chat's repositories, where it runs and who can see it. Options
 * this app does not edit natively open on the web.
 */
export function ComposerPlusMenu(props: {
  /** Take a photo or video with the camera; the item shows only when this is given. */
  onTakePhoto?: (() => void) | undefined;
  onPickImages: () => void;
  onPickFiles: () => void;
  options?: NewSessionOptions | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const { account, workspace } = useAccount();
  const options = props.options;
  const actions: MenuAction[] = [
    {
      id: "attach",
      title: "",
      displayInline: true,
      subactions: [
        ...(props.onTakePhoto
          ? [{ id: "camera", title: "Camera", image: "camera" } satisfies MenuAction]
          : []),
        { id: "photos", title: "Photos & Videos", image: "photo.on.rectangle" },
        { id: "files", title: "Files", image: "folder" },
      ],
    },
  ];
  if (options) {
    const sessionActions: MenuAction[] = [];
    if (options.projects.length > 0) {
      const project = options.projects.find((each) => each.id === options.channelId);
      sessionActions.push({
        id: "project",
        title: `Project · ${project?.name ?? "Default"}`,
        image: "folder",
        subactions: [
          {
            id: "project:default",
            title: "Default",
            state: options.channelId === null ? "on" : "off",
          },
          ...options.projects.map((each) => ({
            id: `project:${each.id}`,
            title: each.name,
            state: each.id === options.channelId ? ("on" as const) : ("off" as const),
          })),
        ],
      });
    }
    if (options.repositories.length > 0) {
      sessionActions.push({
        id: "repositories",
        title:
          options.selectedRepositoryIds.length > 0
            ? `Repositories · ${options.selectedRepositoryIds.length}`
            : "Repositories",
        image: "arrow.triangle.branch",
        subactions: options.repositories.map((repo) => ({
          id: `repository:${repo.id}`,
          title: repo.fullName,
          state: options.selectedRepositoryIds.includes(repo.id) ? "on" : "off",
        })),
      });
    }
    const runsOn = runsOnMenuAction(t, options);
    if (runsOn) sessionActions.push(runsOn);
    if (options.connectors.length > 0) {
      const off = options.excludedConnectorIds.length;
      sessionActions.push({
        id: "connectors",
        title: off > 0 ? `Connectors · ${off} off` : "Connectors",
        image: "puzzlepiece.extension",
        subactions: options.connectors.map((each) => ({
          id: `connector:${each.id}`,
          title: each.name,
          state: options.excludedConnectorIds.includes(each.id)
            ? ("off" as const)
            : ("on" as const),
        })),
      });
    }
    if (options.canCreatePrivate) {
      sessionActions.push({
        id: "visibility",
        title: `Visibility · ${options.visibility === "private" ? "Only me" : "Workspace"}`,
        image: "eye",
        subactions: [
          {
            id: "visibility:workspace",
            title: "Workspace",
            state: options.visibility === "workspace" ? "on" : "off",
          },
          {
            id: "visibility:private",
            title: "Only me",
            image: "lock",
            state: options.visibility === "private" ? "on" : "off",
          },
        ],
      });
    }
    sessionActions.push({
      id: "more",
      title: "More options on the web",
      image: "safari",
    });
    actions.push({ id: "session", title: "", displayInline: true, subactions: sessionActions });
  }
  return (
    <NativeMenu
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const event = nativeEvent.event;
        const [kind, value] = event.split(/:(.*)/su);
        void Haptics.selectionAsync().catch(() => undefined);
        if (event === "camera") props.onTakePhoto?.();
        else if (event === "photos") props.onPickImages();
        else if (event === "files") props.onPickFiles();
        else if (kind === "repository" && value) options?.toggleRepository(Number(value));
        else if (kind === "project" && value)
          options?.setChannelId(value === "default" ? null : value);
        else if (kind === "connector" && value) options?.toggleConnector(value);
        else if (kind === "runs-on" && value)
          options?.setRunsOn(
            value === "managed" ? { kind: "managed" } : { kind: "machine", sandboxId: value },
          );
        else if (kind === "visibility" && (value === "private" || value === "workspace"))
          options?.setVisibility(value);
        else if (event === "more" && account && workspace)
          openOnWeb(account.baseUrl, webPaths.workspace(workspace.id));
      }}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel="Add photos, videos, files and options"
        style={{
          width: 36,
          height: 36,
          borderRadius: 18,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="plus" size={20} color={theme.colors["fg-muted"]} />
      </View>
    </NativeMenu>
  );
}

function OptionChip(props: {
  icon: NativeIconName;
  label: string;
  onRemove?: (() => void) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole={props.onRemove ? "button" : "text"}
      accessibilityLabel={props.onRemove ? `${props.label}, remove` : props.label}
      disabled={!props.onRemove}
      onPress={props.onRemove}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        // Grows with larger text sizes instead of clipping the label.
        minHeight: 28,
        paddingVertical: 4,
        paddingLeft: 10,
        paddingRight: props.onRemove ? 8 : 10,
        borderRadius: 14,
        backgroundColor: pressed ? c.hover : c["surface-2"],
      })}
    >
      <Icon name={props.icon} size={13} color={c["fg-muted"]} />
      <Text
        numberOfLines={1}
        style={{ ...fontStyle(theme, 500), fontSize: 13, color: c.fg, maxWidth: 180 }}
      >
        {props.label}
      </Text>
      {props.onRemove ? <Icon name="x" size={12} color={c["fg-subtle"]} /> : null}
    </Pressable>
  );
}

/** The new chat's chosen options as chips above the field, each removable. */
export function NewSessionOptionChips({ options }: { options: NewSessionOptions }) {
  const runsOn = options.runsOn;
  const machine =
    runsOn?.kind === "machine"
      ? options.machines.find((each) => each.sandboxId === runsOn.sandboxId)
      : undefined;
  // Removing the machine runs the chat on the managed sandbox, where there is one.
  const removeMachine = managedSandboxOffered(options.sandboxBackend)
    ? () => options.setRunsOn({ kind: "managed" })
    : undefined;
  const repos = useMemo(
    () => options.repositories.filter((repo) => options.selectedRepositoryIds.includes(repo.id)),
    [options.repositories, options.selectedRepositoryIds],
  );
  const project = options.projects.find((each) => each.id === options.channelId);
  const off = options.excludedConnectorIds.length;
  if (repos.length === 0 && !machine && !project && off === 0 && options.visibility !== "private")
    return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 6, paddingHorizontal: 12, paddingTop: 12 }}
    >
      {project ? (
        <OptionChip
          icon="folder"
          label={project.name}
          onRemove={() => options.setChannelId(null)}
        />
      ) : null}
      {options.visibility === "private" ? (
        <OptionChip
          icon="lock"
          label="Only me"
          onRemove={() => options.setVisibility("workspace")}
        />
      ) : null}
      {machine ? <OptionChip icon="server" label={machine.name} onRemove={removeMachine} /> : null}
      {off > 0 ? (
        <OptionChip icon="plug" label={`${off} connector${off === 1 ? "" : "s"} off`} />
      ) : null}
      {repos.map((repo) => (
        <OptionChip
          key={repo.id}
          icon="folder-git"
          label={repo.fullName}
          onRemove={() => options.toggleRepository(repo.id)}
        />
      ))}
    </ScrollView>
  );
}
