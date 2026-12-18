/**
 * An agent's Repositories (docs/agents.md, "Repositories"): the GitHub
 * repositories it works on, chosen once on the agent. Every chat and run of
 * it opens all of them that are on, and its GitHub triggers start only in
 * those unless a trigger names its own. With none, its GitHub triggers start
 * in every repository, as before.
 *
 * `AgentRepositories` is the section on the agent's page, which saves each
 * change at once: a switch on each row, as the triggers above it have, and
 * Remove in the row's ⋯, and the same + on its title to add one.
 * `AgentRepositoriesField` is the same choice in a form (the agent form and a
 * ready-made agent's setup).
 */
import { useState } from "react";
import { GitBranchIcon, XIcon } from "lucide-react";
import {
  AGENT_REPOSITORIES_MAX,
  agentRepositoryOn,
  type Agent,
  type AgentRepository,
  type GitHubRepository,
} from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import { Field } from "../../../ui/field";
import { Section } from "../../../ui/section";
import { SelectMenu, type SelectOption } from "../../../ui/select-menu";
import { SettingRow, SettingRowLink } from "../../../ui/setting-row";
import { Switch } from "../../../ui/switch";
import { useAppContext } from "../../app-context";
import { githubConnectHref, githubConnectedOf } from "../../lib/github-connect";
import { lacksWorkspacePermission } from "../../lib/permissions";
import { useNavigate } from "../../lib/navigation";
import { AgentRowControls } from "./agent-row-controls";
import { useAgentSave } from "./agent-save-queue";

/** A repository from the GitHub catalog, as an agent keeps it. */
export function agentRepositoryOf(repo: GitHubRepository): AgentRepository {
  return {
    fullName: repo.fullName,
    githubRepositoryId: repo.id,
    githubInstallationId: repo.installationId,
    defaultBranch: repo.defaultBranch,
  };
}

/** The ids the API takes for a list of the agent's repositories, each on or off. */
export function agentRepositoriesRequest(repositories: readonly AgentRepository[]) {
  return repositories.map((repository) => ({
    githubRepositoryId: repository.githubRepositoryId,
    githubInstallationId: repository.githubInstallationId,
    fullName: repository.fullName,
    enabled: agentRepositoryOn(repository),
  }));
}

const FULL = `Up to ${AGENT_REPOSITORIES_MAX}: every chat and run opens each one.`;

/** The add list: catalog repositories it doesn't have yet. */
function addOptions(
  catalog: readonly GitHubRepository[],
  chosen: readonly AgentRepository[],
): SelectOption[] {
  const taken = new Set(chosen.map((repo) => repo.githubRepositoryId));
  return catalog
    .filter((repo) => !taken.has(repo.id))
    .map((repo) => ({
      value: String(repo.id),
      label: repo.fullName,
      leading: <GitBranchIcon className="size-3.5 text-og-fg-subtle" />,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function AddRepository({
  chosen,
  onAdd,
  disabled,
  className,
  trigger = "field",
}: {
  chosen: readonly AgentRepository[];
  onAdd: (repository: AgentRepository) => void;
  disabled?: boolean | undefined;
  className?: string | undefined;
  /** `icon`: the + on the section title, as When it works adds. */
  trigger?: "field" | "icon" | undefined;
}) {
  const { githubRepos, githubCatalogReady } = useAppContext();
  const catalog = githubRepos ?? [];
  const options = addOptions(catalog, chosen);
  const full = chosen.length >= AGENT_REPOSITORIES_MAX;
  const icon = trigger === "icon";
  return (
    <SelectMenu
      variant="combobox"
      trigger={trigger}
      // An icon says why it can't add in its tooltip.
      aria-label={icon && full ? FULL : "Add a repository"}
      size="sm"
      className={icon ? className : (className ?? "w-full sm:w-80")}
      align={icon ? "end" : "start"}
      value={null}
      placeholder={full ? `Up to ${AGENT_REPOSITORIES_MAX} repositories` : "Add a repository"}
      searchPlaceholder="Search repositories"
      loading={githubCatalogReady === false && catalog.length === 0}
      loadingLabel="Loading repositories…"
      disabled={disabled || full}
      disabledReason={full ? FULL : undefined}
      emptyMessage="No other repositories are shared with Opengeni on GitHub."
      options={options}
      onValueChange={(value) => {
        const repo = catalog.find((entry) => String(entry.id) === value);
        if (repo) onAdd(agentRepositoryOf(repo));
      }}
    />
  );
}

/**
 * Whether the agent page shows the section: when it has some, or could. A
 * ready-made agent that needs a repository shows it to its editors even when
 * GitHub shares none yet, to say why it has nothing to work on.
 */
export function agentRepositoriesShown(input: {
  agent: Pick<Agent, "repositories" | "templateKey" | "viewer">;
  /** Repositories GitHub shares with Opengeni here. */
  catalogSize: number;
  /** Its ready-made template's `setup.repository`; undefined while it is read. */
  templateRepository: "required" | "optional" | null | undefined;
}): boolean {
  if ((input.agent.repositories ?? []).length > 0) return true;
  if (!input.agent.viewer.canEdit) return false;
  if (input.agent.templateKey && input.templateRepository === "required") return true;
  if (input.catalogSize === 0) return false;
  // A ready-made agent shows it only when its work is on code.
  if (input.agent.templateKey) return input.templateRepository != null;
  return true;
}

/** The Repositories section on an agent's page. Each change saves at once. */
export function AgentRepositories({
  agent,
  workspaceId,
  onSaved,
  onError,
  required = false,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
  onError: (error: unknown) => void;
  /** Its ready-made template needs at least one repository to work on. */
  required?: boolean | undefined;
}) {
  const { githubRepos, githubCatalogReady, githubStatus, githubStatusFailed, accessContext } =
    useAppContext();
  const saveAgent = useAgentSave(agent, workspaceId);
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  // The repository being switched on or off, and to which.
  const [toggling, setToggling] = useState<{ id: number; on: boolean } | null>(null);
  const repositories = agent.repositories ?? [];
  const onCount = repositories.filter(agentRepositoryOn).length;
  const canEdit = agent.viewer.canEdit;
  // GitHub has been read and shares no repository with Opengeni here.
  const noneShared = githubCatalogReady !== false && (githubRepos ?? []).length === 0;
  // Why there is nothing to choose, and the one action when there is one.
  // Unknown access counts as allowed; the server still checks.
  const canUseGitHub = !lacksWorkspacePermission(accessContext, workspaceId, "github:use");
  const canConnectGitHub = !lacksWorkspacePermission(accessContext, workspaceId, "github:manage");
  const githubConnected = githubConnectedOf(githubStatus?.status);
  const offerConnect =
    canEdit &&
    noneShared &&
    repositories.length === 0 &&
    canUseGitHub &&
    canConnectGitHub &&
    githubConnected === false;
  const noneSharedWords = `It needs a repository to work on. ${
    !canUseGitHub
      ? "You need GitHub access in this workspace to choose one."
      : githubStatus?.status === "disabled"
        ? "This server isn't set up for GitHub."
        : githubConnected === false && !canConnectGitHub
          ? "Ask an admin to connect GitHub."
          : offerConnect
            ? "Connect GitHub to choose one."
            : "GitHub doesn't share any with Opengeni yet."
  }`;
  // An edit of the newest saved list, made when the save runs.
  const save = async (
    edit: (list: AgentRepository[]) => AgentRepository[],
    toggle?: { id: number; on: boolean },
  ) => {
    setSaving(true);
    setToggling(toggle ?? null);
    try {
      onSaved(
        await saveAgent((current) => ({
          repositories: agentRepositoriesRequest(edit(current.repositories ?? [])),
        })),
      );
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
      setToggling(null);
    }
  };
  // Chats open a repository through the installation it was chosen with, so
  // it counts as shared only for that pair. Only someone who may read the
  // catalog sees this, so Reconnect needs no other check. After the GitHub App is
  // reinstalled, the same repository comes back under a new installation:
  // Reconnect saves that pair.
  const catalog = githubRepos ?? [];
  const pairOf = (repositoryId: number, installationId: number) =>
    `${repositoryId}:${installationId}`;
  const shared = new Set(catalog.map((repo) => pairOf(repo.id, repo.installationId)));
  // The catalog is known when it loaded for someone who may read it and the
  // App is connected, even when GitHub shares nothing; otherwise it says
  // nothing about what is shared.
  const catalogShown =
    githubCatalogReady !== false && !githubStatusFailed && canUseGitHub && githubConnected === true;
  const unshared = (repo: AgentRepository) =>
    catalogShown && !shared.has(pairOf(repo.githubRepositoryId, repo.githubInstallationId));
  const replacementOf = (repo: AgentRepository) =>
    unshared(repo) ? catalog.find((entry) => entry.id === repo.githubRepositoryId) : undefined;
  // Adding is the + on the title, as When it works adds; connecting GitHub
  // comes first when it isn't, and nothing is offered when there is nothing
  // to choose and the description says why.
  const canAdd = canEdit && !offerConnect && !(noneShared && repositories.length === 0 && required);
  return (
    <Section
      title="Repositories"
      action={
        canAdd ? (
          <AddRepository
            trigger="icon"
            chosen={repositories}
            disabled={saving}
            onAdd={(repo) =>
              void save((list) =>
                list.some((entry) => entry.githubRepositoryId === repo.githubRepositoryId)
                  ? list
                  : [...list, repo],
              )
            }
          />
        ) : undefined
      }
      description={
        repositories.length > 0
          ? onCount === 0
            ? required
              ? "All off. Turn one on: it needs a repository to work on."
              : "All off: new chats open none of them. Chats that already have one keep it."
            : onCount < repositories.length
              ? "New chats open the ones that are on. Chats that already have one keep it."
              : "Every new chat and run opens these."
          : required && noneShared
            ? noneSharedWords
            : required
              ? "Choose at least one: it needs a repository to work on."
              : "Choose what it works on. Every new chat and run opens them."
      }
      // A list: on the page, never in a box, with the same quiet dividers.
      variant="open"
      divided
      className="py-8"
      data-agent-repositories=""
    >
      {repositories.map((repo) => {
        const replacement = replacementOf(repo);
        // Shown at once while it saves (the switch's thumb spins meanwhile).
        const on = toggling?.id === repo.githubRepositoryId ? toggling.on : agentRepositoryOn(repo);
        return (
          <SettingRow
            key={repo.githubRepositoryId}
            data-agent-repository={repo.fullName}
            data-agent-repository-on={on ? "true" : "false"}
            label={repo.fullName}
            description={
              replacement
                ? "GitHub shares it again through a new installation."
                : unshared(repo)
                  ? "No longer shared with Opengeni on GitHub."
                  : undefined
            }
            hint={
              replacement && canEdit ? (
                <SettingRowLink
                  disabled={saving}
                  onClick={() =>
                    void save((list) =>
                      list.map((entry) =>
                        entry.githubRepositoryId === repo.githubRepositoryId
                          ? {
                              ...agentRepositoryOf(replacement),
                              ...(agentRepositoryOn(entry) ? {} : { enabled: false }),
                            }
                          : entry,
                      ),
                    )
                  }
                >
                  Reconnect
                </SettingRowLink>
              ) : undefined
            }
            control={
              <AgentRowControls
                name={repo.fullName}
                busy={saving}
                onRemove={
                  canEdit
                    ? () =>
                        void save((list) =>
                          list.filter(
                            (entry) => entry.githubRepositoryId !== repo.githubRepositoryId,
                          ),
                        )
                    : undefined
                }
                removeBlocked="Only people who can edit this agent can remove it."
              >
                <Switch
                  aria-label={`${repo.fullName} on`}
                  checked={on}
                  pending={toggling?.id === repo.githubRepositoryId}
                  disabled={!canEdit || (saving && toggling?.id !== repo.githubRepositoryId)}
                  disabledReason={
                    canEdit ? undefined : "Only people who can edit this agent can change this."
                  }
                  onCheckedChange={(next) =>
                    void save(
                      (list) =>
                        list.map((entry) =>
                          entry.githubRepositoryId === repo.githubRepositoryId
                            ? { ...entry, enabled: next }
                            : entry,
                        ),
                      { id: repo.githubRepositoryId, on: next },
                    )
                  }
                />
              </AgentRowControls>
            }
          />
        );
      })}
      {offerConnect ? (
        <SettingRow
          label={
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-agent-repositories-connect=""
              onClick={() => void navigate({ href: githubConnectHref(workspaceId) })}
            >
              Connect GitHub
            </Button>
          }
        />
      ) : null}
    </Section>
  );
}

/** The chosen repositories as chips, and one list to add another. */
export function AgentRepositoryPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: readonly AgentRepository[];
  onChange: (value: AgentRepository[]) => void;
  disabled?: boolean | undefined;
}) {
  return (
    <div data-agent-repository-picker="" className="flex min-w-0 flex-col gap-2">
      {value.length > 0 ? (
        <ul aria-label="Chosen repositories" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {value.map((repo) => (
            <li
              key={repo.githubRepositoryId}
              data-agent-repository-chip={repo.fullName}
              className="inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded-full border border-og-border bg-og-surface-2 pr-0.5 pl-2 text-xs font-medium text-og-fg"
            >
              <span className="min-w-0 truncate">{repo.fullName}</span>
              {agentRepositoryOn(repo) ? null : (
                // Turned off on the agent's page: kept, but no run opens it.
                <span data-agent-repository-chip-off="" className="shrink-0 text-og-fg-subtle">
                  off
                </span>
              )}
              {disabled ? null : (
                <button
                  type="button"
                  aria-label={`Remove ${repo.fullName}`}
                  onClick={() =>
                    onChange(
                      value.filter((each) => each.githubRepositoryId !== repo.githubRepositoryId),
                    )
                  }
                  className="grid size-5 shrink-0 place-items-center rounded-full opacity-70 transition-opacity hover:opacity-100 pointer-coarse:size-8"
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {disabled ? null : (
        <AddRepository
          chosen={value}
          className="w-full sm:w-80"
          onAdd={(repo) => onChange([...value, repo])}
        />
      )}
    </div>
  );
}

/** The same choice in a form field (the agent form). */
export function AgentRepositoriesField({
  value,
  onChange,
  note,
}: {
  value: readonly AgentRepository[];
  onChange: (value: AgentRepository[]) => void;
  /** Said instead of the usual hint, such as what was left out. */
  note?: string | undefined;
}) {
  return (
    <Field
      label="Repositories"
      optional
      hint={
        note ??
        (value.length >= AGENT_REPOSITORIES_MAX
          ? FULL
          : value.every(agentRepositoryOn)
            ? "Every new chat and run opens them."
            : "New chats open the ones that are on. Chats that already have one keep it.")
      }
    >
      <AgentRepositoryPicker value={value} onChange={onChange} />
    </Field>
  );
}
