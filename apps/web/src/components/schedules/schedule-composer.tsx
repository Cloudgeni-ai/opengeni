/**
 * "What should the agent do?", shaped like the chat composer: what the runs
 * work with on top (repositories, environment), the instructions, then one
 * Connectors control (logos and a count; its menu lists every connected app to
 * turn on or off) and the model with who pays for it. The textarea takes the
 * enclosing Field's label, hint and error.
 */
import { useEffect, useId, useMemo, useRef, type ReactNode } from "react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  ContainerIcon,
  FolderOpenIcon,
  GitBranchIcon,
  PlugIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";

import { CapabilityLogo } from "@opengeni/react/app/components/capabilities/capability-logo";
import { connectorLogoSources } from "@opengeni/react/app/lib/composer-connectors";
import { modelPayerHint } from "@opengeni/react/app/lib/model-payer";
import { ModelPicker, type PickerModelRow } from "@opengeni/react/app/components/pickers";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { useFieldControlProps } from "@opengeni/react/ui/field";
import { SelectMenu, type SelectOption } from "@opengeni/react/ui/select-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@opengeni/react/ui/tooltip";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import {
  gitHubRepositoryResource,
  isRepositoryResourceForGitHubRepo,
} from "@opengeni/react/app/lib/session-tools";
import { useWorkspaceRigs } from "@opengeni/react/app/lib/use-workspace-rigs";
import { cn } from "@opengeni/react/app/lib/utils";
import type { ResourceRef } from "@opengeni/react/app/types";
import type { DefaultModelSelection } from "@opengeni/sdk";

import type { ScheduleDraft } from "./schedule-model";

/** 28px pills (32px on touch screens), with a 44px touch target drawn by a pseudo-element. */
const TOUCH_TARGET =
  "relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5 pointer-coarse:after:content-['']";
const CHIP = cn(
  "h-7 w-auto max-w-full shrink-0 gap-1 rounded-full pr-2 pl-2.5 text-xs pointer-coarse:h-8 [&>svg]:size-3.5",
  TOUCH_TARGET,
);
const CHIP_EMPTY = "border-dashed text-fg-muted hover:text-fg";
const NONE = "__none__";

type RepositoryResource = Extract<ResourceRef, { kind: "repository" }>;

function repositoryName(resource: RepositoryResource): string {
  const clean = resource.uri.replace(/\.git$/, "").replace(/\/+$/, "");
  return /[:/]([^/:]+\/[^/]+)$/.exec(clean)?.[1] ?? clean;
}

const BUILT_IN_SERVER_COPY = {
  files: {
    name: "Uploaded files",
    needs: "Read files uploaded to the workspace. Needs Workspace files on.",
    icon: <FolderOpenIcon />,
  },
  docs: {
    name: "Knowledge library",
    needs: "Search the workspace's documents. Needs Knowledge on.",
    icon: <BookOpenIcon />,
  },
} as const;

function builtInCopy(id: string) {
  return Object.hasOwn(BUILT_IN_SERVER_COPY, id)
    ? BUILT_IN_SERVER_COPY[id as keyof typeof BUILT_IN_SERVER_COPY]
    : undefined;
}

type ServerRow = {
  id: string;
  name: string;
  detail?: string | undefined;
  /** Chosen for the automation, but no longer one of the workspace's connected apps. */
  unavailable?: true | undefined;
};

/** A connector's real logo, its built-in glyph, or a monogram. */
function ServerLogo({
  server,
  logo,
  className,
}: {
  server: ServerRow;
  logo: string | null;
  className?: string;
}) {
  return (
    <CapabilityLogo
      src={logo}
      name={server.name}
      size="sm"
      fallback={builtInCopy(server.id)?.icon ?? (server.unavailable ? <PlugIcon /> : undefined)}
      className={cn("size-4 rounded-[4px] [&_img]:p-px [&_svg]:size-3", className)}
    />
  );
}

const STACK_SIZE = 3;

/**
 * One control for the connected apps a run gets, like the chat composer's
 * Connectors: up to three logos and a count, so a long list stays one line.
 * Its menu lists every connected app to turn on or off, and keeps a chosen app
 * that is no longer connected visible so it can be removed; the chip flags it.
 */
function ConnectorsMenu({
  rows,
  selected,
  logos,
  onToggle,
  disabled,
}: {
  rows: ServerRow[];
  selected: string[];
  logos: ReadonlyMap<string, string>;
  onToggle: (id: string, on: boolean) => void;
  disabled?: boolean | undefined;
}) {
  const on = rows.filter((server) => selected.includes(server.id));
  const unavailable = on.filter((server) => server.unavailable).length;
  // Real logos first, so the stack doesn't open on monograms.
  const stack = [...on]
    .sort((a, b) => Number(logos.has(b.id)) - Number(logos.has(a.id)))
    .slice(0, STACK_SIZE);
  // Names are shown on hover; the menu lists them for everyone.
  const names = on
    .map((server) => (server.unavailable ? `${server.name} (unavailable)` : server.name))
    .join(", ");
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Connectors: ${on.length ? `${on.length} on` : "none on"}${
                unavailable ? `, ${unavailable} unavailable` : ""
              }. Change`}
              disabled={disabled}
              className={cn(
                "inline-flex h-7 max-w-full min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface pr-2 pl-1.5 text-xs text-fg transition-colors duration-[120ms] hover:border-border-strong data-[state=open]:border-border-strong disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-8",
                on.length === 0 && "pl-2.5 text-fg-muted hover:text-fg",
                TOUCH_TARGET,
              )}
            >
              {stack.length ? (
                <span aria-hidden="true" className="flex shrink-0 items-center">
                  {stack.map((server, index) => (
                    <span
                      key={server.id}
                      className={cn("flex rounded-[5px] ring-2 ring-surface", index > 0 && "-ml-1")}
                    >
                      <ServerLogo server={server} logo={logos.get(server.id) ?? null} />
                    </span>
                  ))}
                </span>
              ) : (
                <PlugIcon aria-hidden="true" className="size-3.5 shrink-0" />
              )}
              <span>Connectors</span>
              {on.length ? <span className="text-fg-muted tabular-nums">{on.length}</span> : null}
              {unavailable ? (
                <TriangleAlertIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-status-waiting"
                />
              ) : null}
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-fg-subtle" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {on.length ? <TooltipContent className="max-w-72">{names}</TooltipContent> : null}
      </Tooltip>
      <DropdownMenuContent align="start" className="max-h-96 w-80">
        <DropdownMenuLabel>Connected tools this automation can use</DropdownMenuLabel>
        {rows.length === 0 ? (
          <p className="px-2 pb-2 text-xs leading-4.5 text-fg-muted">
            No apps are connected to this workspace yet.
          </p>
        ) : null}
        {rows.map((server) => (
          <DropdownMenuCheckboxItem
            key={server.id}
            checked={selected.includes(server.id)}
            onCheckedChange={(checked) => onToggle(server.id, checked === true)}
            onSelect={(event) => event.preventDefault()}
          >
            <ServerLogo server={server} logo={logos.get(server.id) ?? null} />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{server.name}</span>
              {server.detail ? (
                <span className="block truncate text-xs leading-4.5 text-fg-muted">
                  {server.detail}
                </span>
              ) : null}
            </span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RemovableChip({
  icon,
  label,
  hint,
  onRemove,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  onRemove: () => void;
  disabled?: boolean;
}) {
  return (
    <span className="inline-flex h-7 max-w-full shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface pr-0.5 pl-2 text-xs text-fg pointer-coarse:h-8">
      <span aria-hidden="true" className="flex shrink-0 text-fg-subtle [&_svg]:size-3.5">
        {icon}
      </span>
      <span className="truncate">{label}</span>
      {hint ? <span className="shrink-0 text-fg-subtle">{hint}</span> : null}
      <button
        type="button"
        aria-label={`Remove ${label}`}
        onClick={onRemove}
        disabled={disabled}
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-fg-subtle transition-colors duration-[120ms] hover:bg-surface-2 hover:text-fg disabled:pointer-events-none",
          TOUCH_TARGET,
          "pointer-coarse:after:-inset-2.5",
        )}
      >
        <XIcon aria-hidden="true" className="size-3.5" />
      </button>
    </span>
  );
}

function ChipSelect({
  label,
  placeholder,
  options,
  value,
  onChange,
  searchPlaceholder,
  disabled,
  disabledReason,
  loading,
}: {
  label: string;
  placeholder: string;
  options: SelectOption[];
  value: string | null;
  onChange: (value: string) => void;
  searchPlaceholder?: string;
  disabled?: boolean;
  disabledReason?: ReactNode;
  loading?: boolean;
}) {
  const empty = value === null;
  // Its own id and no inherited description or error: the enclosing Field
  // belongs to the instructions, not to these chips.
  const id = useId();
  return (
    <SelectMenu
      id={id}
      aria-label={label}
      aria-describedby=""
      invalid={false}
      variant={options.length > 8 ? "combobox" : "menu"}
      options={options}
      value={value}
      onValueChange={onChange}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      disabled={disabled}
      disabledReason={disabledReason}
      loading={loading}
      className={cn(CHIP, empty && CHIP_EMPTY)}
      menuClassName="w-80"
    />
  );
}

export interface ComposerFieldProps {
  workspaceId: string;
  draft: ScheduleDraft;
  update: (patch: Partial<ScheduleDraft>) => void;
  disabled?: boolean;
  modelRows: PickerModelRow[];
  /** What a default-following automation runs on: its agent's model, or the workspace's. */
  defaultModelSelection: Pick<DefaultModelSelection, "model" | "reasoningEffort"> | null;
  modelsLoading: boolean;
  modelsError: string | null;
  /** The existing tools and attachments stay with the chat a run posts into. */
  existingChat: boolean;
  /** A materialized reusable chat also owns its execution settings. */
  inheritsChatSettings: boolean;
  /** Runs as the workspace: nobody's own Sandbox Environments. */
  workspaceRun?: boolean | undefined;
}

export function ComposerField({
  workspaceId,
  draft,
  update,
  disabled,
  modelRows,
  defaultModelSelection,
  modelsLoading,
  modelsError,
  existingChat,
  inheritsChatSettings,
  workspaceRun,
}: ComposerFieldProps) {
  const context = useAppContext();
  const { simplified } = useSimplifiedInterface();
  const fieldProps = useFieldControlProps();
  const invalid = Boolean(fieldProps["aria-invalid"]);

  const can = (permission: Parameters<typeof hasWorkspacePermission>[2]) =>
    hasWorkspacePermission(context.accessContext, workspaceId, permission);
  const canUseRigs = can("rigs:use");
  const rigs = useWorkspaceRigs({ enabled: canUseRigs && !inheritsChatSettings });

  /* ----- repositories */
  const repositories = draft.resources.filter(
    (resource): resource is RepositoryResource => resource.kind === "repository",
  );
  const otherResources = draft.resources.filter((resource) => resource.kind !== "repository");
  const unpicked = context.githubRepos.filter(
    (repo) => !repositories.some((resource) => isRepositoryResourceForGitHubRepo(resource, repo)),
  );
  const repositoryOptions: SelectOption[] = unpicked.map((repo) => ({
    value: String(repo.id),
    label: repo.fullName,
    meta: repo.private ? "Private" : undefined,
    leading: <GitBranchIcon className="size-3.5 text-fg-subtle" />,
  }));
  const addRepository = (id: string) => {
    const repo = context.githubRepos.find((candidate) => String(candidate.id) === id);
    if (!repo) return;
    update({
      resources: [
        ...repositories,
        gitHubRepositoryResource(repo, repo.defaultBranch),
        ...otherResources,
      ],
    });
  };
  const removeRepository = (resource: RepositoryResource) =>
    update({ resources: draft.resources.filter((candidate) => candidate !== resource) });

  /* ----- environment */
  const liveRigs = rigs.rigs.filter(
    (rig) => rig.status === "active" && !(workspaceRun && rig.scope === "user"),
  );
  // A personal Sandbox Environment can't come along to The workspace.
  const personalRigSelected =
    workspaceRun === true &&
    Boolean(draft.rigId) &&
    rigs.rigs.some((rig) => rig.id === draft.rigId && rig.scope === "user");
  // Kept so going back to You restores it, as the audience is.
  const clearedPersonalRig = useRef<string | null>(null);
  useEffect(() => {
    if (personalRigSelected) {
      clearedPersonalRig.current = draft.rigId ?? null;
      update({ rigId: null });
    } else if (!workspaceRun && clearedPersonalRig.current) {
      const restored = clearedPersonalRig.current;
      clearedPersonalRig.current = null;
      if (!draft.rigId) update({ rigId: restored });
    }
  }, [personalRigSelected, workspaceRun, draft.rigId, update]);
  const selectedRigKnown = liveRigs.some((rig) => rig.id === draft.rigId);
  const rigOptions: SelectOption[] = [
    ...liveRigs.map((rig) => ({
      value: rig.id,
      label: rig.name,
      description: rig.description ?? undefined,
      leading: <ContainerIcon className="size-3.5 text-fg-subtle" />,
      disabled: !rig.activeVersion,
      disabledReason: rig.activeVersion ? undefined : "It has no active version to run yet.",
    })),
    ...(draft.rigId && !selectedRigKnown
      ? [
          {
            value: draft.rigId,
            label: rigs.loading ? "Loading…" : "Attached Sandbox Environment",
            leading: <ContainerIcon className="size-3.5 text-fg-subtle" />,
          },
        ]
      : []),
    ...(draft.rigId ? [{ value: NONE, label: "No environment", group: " " }] : []),
  ];

  /* ----- tools */
  // Built-in tools follow "What the agent can do"; the menu only picks
  // connected apps.
  // The built-in "files" and "docs" servers share names with the Workspace
  // files and Knowledge capabilities. Name them for what they attach, and say
  // which capability they also need.
  const servers = context.toolMcpServers
    .filter((server) => server.id !== "opengeni")
    .map((server) => {
      const copy = builtInCopy(server.id);
      return copy ? { ...server, name: copy.name, detail: copy.needs } : server;
    });
  const selectedTools = draft.mcpServerIds ?? [];
  const toggleTool = (id: string, on: boolean) =>
    update({
      mcpServerIds: on
        ? [...selectedTools.filter((tool) => tool !== id), id]
        : selectedTools.filter((tool) => tool !== id),
    });
  // A chosen app that is no longer connected keeps its catalog name when the
  // catalog still knows it, so it can be recognized and removed. It is called
  // unavailable only once the workspace's connected apps have loaded.
  const known = new Set(servers.map((server) => server.id));
  const missing = [...new Set(selectedTools)].filter((id) => !known.has(id));
  const confirmedMissing = context.workspaceMcpCatalogLoadedSuccessfully;
  const rows: ServerRow[] = [
    ...servers,
    ...missing.map((id) => ({
      id,
      name:
        context.workspaceCapabilityCatalog.find((item) => item.runtime?.mcpServerId === id)?.name ??
        id,
      ...(confirmedMissing ? { detail: "Unavailable", unavailable: true as const } : {}),
    })),
  ];
  // The chat composer's logos: catalog entries the workspace shell already
  // loaded, also for chosen apps that are no longer connected.
  const missingKey = missing.join("\n");
  const logos = useMemo(
    () =>
      connectorLogoSources(
        [
          ...context.toolMcpServers,
          ...(missingKey ? missingKey.split("\n") : []).map((id) => ({ id, name: id })),
        ],
        context.workspaceCapabilityCatalog,
        (path) => context.client.catalogAssetUrl(path),
      ),
    [context.client, context.toolMcpServers, context.workspaceCapabilityCatalog, missingKey],
  );

  /* ----- model */
  const followed = draft.modelFollowsDefault ? defaultModelSelection : null;
  const selectedRow = modelRows.find((row) => row.id === (followed?.model ?? draft.model));
  const payer = selectedRow ? modelPayerHint(selectedRow) : null;
  const modelMeta = draft.modelFollowsDefault ? (payer ? `Default · ${payer}` : null) : payer;

  const showRigChip =
    !inheritsChatSettings && canUseRigs && (rigOptions.length > 0 || rigs.loading);
  const showContext =
    !existingChat && (repositories.length > 0 || repositoryOptions.length > 0 || showRigChip);
  return (
    <div
      className={cn(
        "min-w-0 rounded-[14px] border bg-surface transition-[border-color,box-shadow] duration-[120ms]",
        invalid
          ? "border-danger has-[textarea:focus]:ring-3 has-[textarea:focus]:ring-danger/15"
          : "border-border hover:border-border-strong has-[textarea:focus]:border-brand has-[textarea:focus]:ring-3 has-[textarea:focus]:ring-brand/15",
      )}
    >
      {showContext ? (
        <div
          role="group"
          aria-label="What the runs work with"
          className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-2.5 pointer-coarse:gap-y-2"
        >
          {repositories.map((resource) => (
            <RemovableChip
              key={`${resource.uri}@${resource.ref}`}
              icon={<GitBranchIcon />}
              label={repositoryName(resource)}
              onRemove={() => removeRepository(resource)}
              disabled={disabled}
            />
          ))}
          {repositoryOptions.length > 0 ? (
            <ChipSelect
              label={repositories.length ? "Add a repository" : "Repository"}
              placeholder={repositories.length ? "Add repository" : "Repository"}
              options={repositoryOptions}
              value={null}
              onChange={addRepository}
              searchPlaceholder="Search repositories"
              disabled={disabled}
            />
          ) : null}
          {showRigChip ? (
            <ChipSelect
              label="Environment"
              placeholder="Environment"
              options={rigOptions}
              value={draft.rigId}
              onChange={(value) => update({ rigId: value === NONE ? null : value })}
              searchPlaceholder="Search environments"
              disabled={disabled}
              loading={rigs.loading && liveRigs.length === 0}
            />
          ) : null}
        </div>
      ) : null}
      <textarea
        {...fieldProps}
        value={draft.prompt}
        onChange={(event) => update({ prompt: event.target.value })}
        rows={4}
        disabled={disabled}
        placeholder={
          simplified
            ? "e.g. Go through my inbox and list the emails that still need a reply"
            : "e.g. Summarize yesterday's AWS spend and flag anything unusual"
        }
        // The frame shows focus (border and glow); the global outline would draw a second ring.
        style={{ outline: "none" }}
        className={cn(
          "field-sizing-content block max-h-72 min-h-24 w-full min-w-0 resize-none bg-transparent px-4 pt-3 pb-2 text-sm leading-5 text-fg placeholder:text-fg-subtle pointer-coarse:text-base",
          !showContext && "rounded-t-[14px]",
        )}
      />
      <div className="flex min-w-0 items-center gap-2 px-3 pb-3">
        {!inheritsChatSettings ? (
          <ConnectorsMenu
            rows={rows}
            selected={selectedTools}
            logos={logos}
            onToggle={toggleTool}
            disabled={disabled}
          />
        ) : (
          <span className="text-xs leading-4.5 text-fg-muted">
            {simplified ? "Uses this chat's tools." : "Uses this chat's model, tools and machine."}
          </span>
        )}
        {/* The simplified interface has one model policy, so a schedule has no model to pick. */}
        {!inheritsChatSettings && !simplified ? (
          <div className="ml-auto flex min-w-0 items-center gap-1">
            {!draft.modelFollowsDefault ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="Use the workspace default model"
                    disabled={disabled}
                    onClick={() =>
                      update({
                        modelFollowsDefault: true,
                        ...(defaultModelSelection
                          ? {
                              model: defaultModelSelection.model,
                              reasoningEffort: defaultModelSelection.reasoningEffort,
                            }
                          : {}),
                      })
                    }
                    className={cn(
                      "grid size-7 shrink-0 place-items-center rounded-full text-fg-subtle transition-colors duration-[120ms] hover:bg-surface-2 hover:text-fg",
                      TOUCH_TARGET,
                    )}
                  >
                    <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Use the workspace default</TooltipContent>
              </Tooltip>
            ) : null}
            <ModelPicker
              rows={modelRows}
              // Following a default the client can't resolve to a runnable model:
              // name the policy instead of printing a raw model id.
              model={draft.modelFollowsDefault && !selectedRow ? "Workspace default" : draft.model}
              effort={draft.reasoningEffort}
              latencyMode="standard"
              allowLatencyMode={false}
              disabled={disabled}
              loading={modelsLoading}
              error={modelsError}
              messages={{ label: "Model and reasoning" }}
              triggerStyle="field"
              triggerMeta={modelMeta}
              className={cn(
                "inline-flex h-7 max-w-full min-w-0 shrink items-center gap-1.5 rounded-full border border-border bg-surface pr-2 pl-2.5 text-xs text-fg transition-colors duration-[120ms] hover:border-border-strong pointer-coarse:h-8",
                TOUCH_TARGET,
              )}
              onModelChange={(model) => update({ model, modelFollowsDefault: false })}
              onEffortChange={(reasoningEffort) =>
                update({ reasoningEffort, modelFollowsDefault: false })
              }
              onLatencyModeChange={() => {}}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
