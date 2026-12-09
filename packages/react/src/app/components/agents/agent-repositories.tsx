/**
 * Repositories on an agent's page (docs/agents.md): each repository GitHub
 * shares with Opengeni, under an "All repositories" row for the shared
 * triggers. A row's cog opens its setup in place: every shared trigger with a
 * switch (off leaves this repository out of it), the repository's own
 * triggers, Reset to default and Add trigger. A repository that is set up
 * differently says how on its row; the rest say nothing.
 */
import { useState } from "react";
import { SettingsIcon } from "lucide-react";
import type { ScheduledTask } from "@opengeni/sdk";

import { userErrorText } from "../../../ui/api-error";
import { Button } from "../../../ui/button";
import { RowButton } from "../../../ui/page-actions";
import { Section } from "../../../ui/section";
import { SettingRow, SettingRowSkeleton } from "../../../ui/setting-row";
import { Switch } from "../../../ui/switch";
import { useAppContext } from "../../app-context";
import { githubConnectHref } from "../../lib/github-connect";
import { useNavigate } from "../../lib/navigation";
import { toast } from "../../lib/toast";
import {
  AGENT_REPOSITORIES_LEFT_OUT_MAX,
  agentRepositoriesSharedNote,
  agentRepositorySetups,
  agentTriggerCanLeaveOut,
  agentTriggerEventsWith,
  agentTriggerIsShared,
  agentTriggerLeftOutAnywhere,
  agentTriggerOnGitHub,
  type AgentRepositoryChange,
  type AgentRepositorySetup,
} from "./agent-repository-setup";

/** One of the agent's triggers as the Repositories section shows it. */
export interface AgentRepositoriesTrigger {
  task: ScheduledTask;
  /** Its GitHub events in a word or two ("mentions"): all, or the ones that reach one repository. */
  short: (fullName?: string) => string;
  /**
   * Its GitHub events as a sentence, without repositories ("When a pull
   * request opens"): all, or the ones that reach one repository.
   */
  sentence: (fullName?: string) => string;
  /** Whether this viewer may switch it, and change which repositories it covers. */
  access: { canToggle: boolean; canChange: boolean; reason: string | null };
}

/** A long list folds to this many rows, with the rest one click away. */
const AGENT_REPOSITORIES_FOLD_AT = 8;
/** The "All repositories" row's key among the open rows. */
const ALL = "*";
const CHANGE_REASON = "Only whoever added this trigger can change where it works.";
/** The trigger was narrowed to chosen repositories since the page loaded; its row was refreshed. */
class TriggerNarrowedError extends Error {
  constructor() {
    super("This trigger now covers chosen repositories only. Check its setup here and try again.");
  }
}
const LEFT_OUT_FULL = `This trigger can't leave out more repositories (at most ${AGENT_REPOSITORIES_LEFT_OUT_MAX} in a list). Narrow it to chosen repositories instead.`;

export function AgentRepositories({
  workspaceId,
  triggers,
  busy,
  canAdd,
  onSetOn,
  onChanged,
  onAddFor,
}: {
  workspaceId: string;
  triggers: readonly AgentRepositoriesTrigger[];
  /** The trigger being switched on or off, by its id. */
  busy: string | null;
  /** The viewer may add triggers. */
  canAdd: boolean;
  onSetOn: (task: ScheduledTask, on: boolean) => void;
  /** A trigger was saved with different repositories. */
  onChanged: (task: ScheduledTask) => void;
  /** Add a trigger for one repository (`owner/name`). */
  onAddFor: (fullName: string) => void;
}) {
  const context = useAppContext();
  const { client } = context;
  const navigate = useNavigate();
  const [showAll, setShowAll] = useState(false);
  // The row whose setup is open: "*" for all repositories, or an `owner/name`.
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const onGitHub = triggers.filter(({ task }) => agentTriggerOnGitHub(task));
  if (onGitHub.length === 0) return null;
  const shared = onGitHub.filter(({ task }) => agentTriggerIsShared(task));
  const setups = agentRepositorySetups(context.githubRepos ?? [], onGitHub);
  const loading = context.githubCatalogReady === false && setups.length === 0;
  const shown = showAll ? setups : setups.slice(0, AGENT_REPOSITORIES_FOLD_AT);
  /**
   * The shared triggers Reset would change: the ones this viewer may change
   * that exclude the repository (any repository, for null) from at least one
   * event. Reset is offered only when there is one.
   */
  const resets = (fullName: string | null) =>
    shared.filter(({ task, access }) => {
      const leftOut = agentTriggerLeftOutAnywhere(task);
      return (
        access.canChange && (fullName === null ? leftOut.length > 0 : leftOut.includes(fullName))
      );
    });

  /**
   * Saves one trigger with one repository left out or put back; only its
   * triggers are sent. The change is applied to the trigger as the server has
   * it now, not as this page loaded it, so another tab's or person's change
   * to a different repository since then is kept. A trigger narrowed to
   * chosen repositories since then is not changed: leaving one out of it could
   * exclude the only repository it covers, so the row shows it as it is now.
   */
  const change = async (task: ScheduledTask, how: AgentRepositoryChange) => {
    const current = await client.getScheduledTask(workspaceId, task.id);
    if (!agentTriggerIsShared(current)) {
      onChanged(current);
      throw new TriggerNarrowedError();
    }
    if (
      typeof how === "object" &&
      "leaveOut" in how &&
      !agentTriggerCanLeaveOut(current, how.leaveOut)
    ) {
      throw new Error(LEFT_OUT_FULL);
    }
    const saved = await client.updateScheduledTask(workspaceId, task.id, {
      events: agentTriggerEventsWith(current, how),
    });
    onChanged(saved);
  };
  const run = async (key: string, work: () => Promise<void>) => {
    setSaving(key);
    try {
      await work();
    } catch (error) {
      toast.error("Couldn't change where it works", { description: userErrorText(error) });
    } finally {
      setSaving(null);
    }
  };
  const setHere = (trigger: AgentRepositoriesTrigger, fullName: string, on: boolean) => {
    if (!on && !agentTriggerCanLeaveOut(trigger.task, fullName)) {
      toast.error("Couldn't change where it works", { description: LEFT_OUT_FULL });
      return;
    }
    void run(`${trigger.task.id} ${fullName}`, () =>
      change(trigger.task, on ? { putBack: fullName } : { leaveOut: fullName }),
    );
  };
  /** Puts one repository, or every repository, back into each shared trigger the viewer may change. */
  const reset = (fullName: string | null) =>
    void run(`reset ${fullName ?? ALL}`, async () => {
      // Every trigger gets its turn: one that fails doesn't keep the rest
      // excluded. A trigger narrowed since the page loaded has nothing to put
      // back (its row is refreshed), so it is passed over without a word.
      let failure: unknown;
      for (const { task } of resets(fullName)) {
        try {
          await change(task, fullName === null ? "put_back_all" : { putBack: fullName });
        } catch (error) {
          if (!(error instanceof TriggerNarrowedError)) failure ??= error;
        }
      }
      if (failure !== undefined) throw failure;
    });

  const cog = (key: string, name: string, note: string, different: boolean) => (
    <div className="flex items-center gap-2">
      {note ? (
        <span
          data-agent-repository-note=""
          className="inline-flex items-center gap-1.5 text-xs text-fg-muted"
        >
          {different ? (
            <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
          ) : null}
          {note}
        </span>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Set up ${name}`}
        aria-expanded={open === key}
        onClick={() => setOpen(open === key ? null : key)}
      >
        <SettingsIcon />
      </Button>
    </div>
  );

  const repositorySetup = (setup: AgentRepositorySetup<AgentRepositoriesTrigger>) => {
    const rows = setup.shared.map(({ trigger: row, leftOut }) => {
      const offEverywhere = row.task.status !== "active";
      return (
        <SettingRow
          key={row.task.id}
          data-agent-repository-trigger={row.task.id}
          label={row.sentence()}
          description={offEverywhere ? "Off for all repositories" : undefined}
          control={
            <Switch
              aria-label={`${row.sentence()} in ${setup.fullName}`}
              checked={!leftOut && !offEverywhere}
              pending={saving === `${row.task.id} ${setup.fullName}`}
              disabled={offEverywhere || !row.access.canChange || saving !== null}
              disabledReason={offEverywhere || row.access.canChange ? undefined : CHANGE_REASON}
              onCheckedChange={(on) => setHere(row, setup.fullName, on)}
            />
          }
        />
      );
    });
    const own = setup.own.map((row) => {
      const href = `/workspaces/${encodeURIComponent(workspaceId)}/automations/${encodeURIComponent(row.task.id)}`;
      return (
        <SettingRow
          key={row.task.id}
          data-agent-repository-own-trigger={row.task.id}
          label={row.sentence(setup.fullName)}
          description={
            row.task.status === "active"
              ? "Only in chosen repositories"
              : "Only in chosen repositories · off"
          }
          control={<RowButton onClick={() => void navigate({ href })}>Open</RowButton>}
        />
      );
    });
    return (
      <>
        {rows}
        {own}
        {rows.length + own.length === 0 ? <SettingRow label="Nothing starts it here" /> : null}
        <SettingRow
          label={
            <span className="flex flex-wrap gap-2">
              <RowButton
                data-agent-repository-reset=""
                disabled={resets(setup.fullName).length === 0 || saving !== null}
                onClick={() => reset(setup.fullName)}
              >
                Reset to default
              </RowButton>
              {canAdd ? (
                <RowButton onClick={() => onAddFor(setup.fullName)}>Add trigger</RowButton>
              ) : null}
            </span>
          }
        />
      </>
    );
  };

  return (
    <Section
      title="Repositories"
      description="What starts it in each repository GitHub shares with Opengeni. Nothing in any other repository reaches it."
      variant="group"
      className="py-8"
      data-agent-repositories=""
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void navigate({ href: githubConnectHref(workspaceId) })}
        >
          Change repositories
        </Button>
      }
    >
      <SettingRow
        data-agent-repository={ALL}
        label="All repositories"
        control={cog(ALL, "all repositories", agentRepositoriesSharedNote(onGitHub), false)}
      >
        {open === ALL ? (
          <>
            {shared.map((row) => (
              <SettingRow
                key={row.task.id}
                data-agent-repository-trigger={row.task.id}
                label={row.sentence()}
                control={
                  <Switch
                    aria-label={`${row.sentence()} in all repositories`}
                    checked={row.task.status === "active"}
                    pending={busy === row.task.id}
                    disabled={!row.access.canToggle}
                    disabledReason={row.access.reason ?? undefined}
                    onCheckedChange={(on) => onSetOn(row.task, on)}
                  />
                }
              />
            ))}
            {shared.length === 0 ? <SettingRow label="No trigger covers every repository" /> : null}
            <SettingRow
              label={
                <RowButton
                  data-agent-repository-reset=""
                  disabled={resets(null).length === 0 || saving !== null}
                  onClick={() => reset(null)}
                >
                  Reset every repository to default
                </RowButton>
              }
            />
          </>
        ) : null}
      </SettingRow>
      {loading ? (
        <SettingRowSkeleton />
      ) : setups.length === 0 ? (
        <SettingRow
          label="GitHub shares no repositories with Opengeni"
          description="Nothing on GitHub can start it until a repository is shared."
        />
      ) : null}
      {shown.map((setup) => (
        <SettingRow
          key={setup.fullName}
          data-agent-repository={setup.fullName}
          label={setup.fullName}
          control={cog(setup.fullName, setup.fullName, setup.note, setup.different)}
        >
          {open === setup.fullName ? repositorySetup(setup) : null}
        </SettingRow>
      ))}
      {setups.length > shown.length ? (
        <SettingRow
          label={
            <RowButton onClick={() => setShowAll(true)}>
              Show all {setups.length} repositories
            </RowButton>
          }
        />
      ) : null}
    </Section>
  );
}
