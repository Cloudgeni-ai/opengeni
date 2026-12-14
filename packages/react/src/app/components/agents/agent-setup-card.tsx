/**
 * Set up an agent: when it runs, what it uses, and optionally where it
 * posts updates. Everything a job needs is up front: when it runs is one
 * segmented choice with its details open (the job's own events listed, so a
 * pull request opening is one click), and what it uses lists the job's own
 * connections, its repositories right under GitHub, then one group per kind
 * of data the job reads (cloud costs, logs and traces, query analytics,
 * alerts) with the providers that have it and the workspace's cloud
 * identities. Other tools are their own section. Where events don't run,
 * Event shows why instead of disappearing. The same card opens again from
 * the chat's review with the choices kept.
 */
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { AGENT_SETUP_TOOLS_MAX, type AgentRepository, type SetupSource } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import type { CadenceValue } from "../../../ui/cadence-model";
import { CadencePicker } from "../../../ui/cadence-picker";
import { ChoiceCard, ChoiceCards } from "../../../ui/choice-cards";
import { Input } from "../../../ui/input";
import { ListRow, RowList } from "../../../ui/list-row";
import { LogoTile } from "../../../ui/logo-tile";
import { SegmentedControl } from "../../../ui/segmented-control";
import { SelectMenu, filterSelectOptions } from "../../../ui/select-menu";
import { StatusBadge } from "../../../ui/status-badge";
import { Switch } from "../../../ui/switch";
import {
  AgentSetupCloudRows,
  useAgentSetupClouds,
  type AgentSetupCloud,
} from "./agent-setup-clouds";
import {
  AGENT_SETUP_GITHUB,
  AGENT_SETUP_OTHER_EVENT,
  AGENT_SETUP_SLACK,
  agentSetupChannel,
  agentSetupEventTools,
  rankToolMatches,
  type AgentSetupChoice,
  type AgentSetupEvent,
  type AgentSetupTool,
  type AgentSetupUpdates,
  type AgentSetupWhen,
} from "./agent-setup-model";
import { AgentRepositoryPicker } from "./agent-repositories";

type Kind = AgentSetupWhen["kind"];

/** Why Event can't be picked where this server doesn't run event triggers. */
export const AGENT_SETUP_EVENTS_OFF =
  "Events aren't on for this server. Whoever runs it can turn them on.";

const NO_SUGGESTIONS: readonly string[] = [];
const NO_SOURCES: readonly SetupSource[] = [];
/** A source group shows this many providers before its Add menu, when none is connected. */
const SOURCE_PREVIEW = 2;

function ToolLogo({ tool }: { tool: AgentSetupTool }) {
  return <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />;
}

/** One kind of data the job reads, with the providers the viewer's catalog offers for it. */
interface SourceGroup {
  source: SetupSource;
  /** Its providers this workspace offers, in the template's order. */
  providers: string[];
  /** The clouds shown in this group: each cloud once, in the first group naming it. */
  clouds: AgentSetupCloud[];
}

export function AgentSetupCard({
  workspaceId,
  agentName,
  initial,
  events,
  eventsEnabled = true,
  tools,
  defaultCadence,
  suggested = NO_SUGGESTIONS,
  sources = NO_SOURCES,
  busy = false,
  disabled = false,
  footer,
  onContinue,
}: {
  workspaceId: string;
  agentName: string;
  initial: AgentSetupChoice;
  events: readonly AgentSetupEvent[];
  /** False where this server doesn't run event triggers: Event shows why, and can't be picked. */
  eventsEnabled?: boolean | undefined;
  tools: readonly AgentSetupTool[];
  /** Where Schedule starts when the choice has none. */
  defaultCadence: CadenceValue;
  /** Its job's own connections (a template's), shown first, switched off unless chosen. */
  suggested?: readonly string[] | undefined;
  /** The kinds of data its job reads (a template's `setup.sources`). */
  sources?: readonly SetupSource[] | undefined;
  busy?: boolean | undefined;
  /** Continue can't run yet (the footer says why). */
  disabled?: boolean | undefined;
  /** Quiet words beside Continue (the model the chat uses). */
  footer?: ReactNode | undefined;
  onContinue: (choice: AgentSetupChoice) => void;
}) {
  const headingId = useId();
  const [kind, setKind] = useState<Kind>(
    initial.when.kind === "event" && !eventsEnabled ? "manual" : initial.when.kind,
  );
  const [cadence, setCadence] = useState<CadenceValue>(
    initial.when.kind === "schedule" ? initial.when.cadence : defaultCadence,
  );
  const [eventKey, setEventKey] = useState<string | null>(
    initial.when.kind === "event" ? initial.when.key : (events[0]?.key ?? null),
  );
  const [chosen, setChosen] = useState<string[]>(initial.tools);

  const byKey = useMemo(() => new Map(tools.map((tool) => [tool.key, tool])), [tools]);
  const toolOf = (key: string): AgentSetupTool =>
    byKey.get(key) ?? {
      key,
      name: key,
      logo: null,
      why: null,
      connected: false,
    };

  // Each source's providers this workspace offers; a provider it doesn't
  // offer isn't shown. Each cloud shows once, in the first group naming it.
  const groups = useMemo<SourceGroup[]>(() => {
    const seenProviders = new Set<string>(suggested);
    const seenClouds = new Set<AgentSetupCloud>();
    return sources.map((source) => {
      const providers = source.providers
        .map((provider) => provider.trim().toLowerCase())
        .filter((provider) => byKey.has(provider) && !seenProviders.has(provider));
      for (const provider of providers) seenProviders.add(provider);
      const clouds = (source.clouds ?? []).filter((cloud) => !seenClouds.has(cloud));
      for (const cloud of clouds) seenClouds.add(cloud);
      return { source, providers, clouds };
    });
  }, [byKey, sources, suggested]);
  const groupOf = (key: string) => groups.find((group) => group.providers.includes(key));
  const clouds = useAgentSetupClouds(
    workspaceId,
    groups.some((group) => group.clouds.length > 0),
  );

  // Its own connections first, then what was added by search, in the order added.
  const [shown, setShown] = useState<string[]>(() => [
    ...new Set([...suggested, ...initial.tools.filter((key) => !groupOf(key))]),
  ]);
  // Per source: its connected and chosen providers, else the first few.
  const [groupShown, setGroupShown] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(
      groups.map((group) => {
        const ready = group.providers.filter(
          (key) => initial.tools.includes(key) || byKey.get(key)?.connected,
        );
        return [
          group.source.label,
          ready.length > 0 ? ready : group.providers.slice(0, SOURCE_PREVIEW),
        ];
      }),
    ),
  );
  const [updatesOn, setUpdatesOn] = useState(initial.updates !== null);
  const [channel, setChannel] = useState(initial.updates?.channel ?? "");
  const [repositories, setRepositories] = useState<AgentRepository[]>(initial.repositories);

  const toggle = (key: string, on: boolean) =>
    setChosen((current) =>
      on
        ? [...current.filter((entry) => entry !== key), key]
        : current.filter((entry) => entry !== key),
    );
  const add = (key: string) => {
    const group = groupOf(key);
    if (group) {
      setGroupShown((current) => {
        const list = current[group.source.label] ?? [];
        return list.includes(key) ? current : { ...current, [group.source.label]: [...list, key] };
      });
    } else {
      setShown((current) => (current.includes(key) ? current : [...current, key]));
    }
    toggle(key, true);
  };
  const pickEvent = (key: string) => {
    setEventKey(key);
    // Listening to an app means using it.
    for (const tool of agentSetupEventTools(events.find((event) => event.key === key))) add(tool);
  };

  const kinds = [
    {
      value: "event" as const,
      label: "Event",
      ...(eventsEnabled ? {} : { disabled: true, disabledReason: AGENT_SETUP_EVENTS_OFF }),
    },
    { value: "schedule" as const, label: "Schedule" },
    { value: "manual" as const, label: "When asked" },
  ];
  const event = events.find((entry) => entry.key === eventKey) ?? events[0];
  const when: AgentSetupWhen =
    kind === "manual"
      ? { kind }
      : kind === "schedule"
        ? { kind, cadence }
        : event
          ? { kind, key: event.key }
          : { kind: "manual" };
  // The job's own event (a pull request opening), said when events can't run here.
  const jobEvent = events.find((entry) => entry.key.startsWith("template:")) ?? null;

  const displayed = [...shown, ...groups.flatMap((group) => groupShown[group.source.label] ?? [])];
  const ordered = [...new Set([...displayed, ...chosen])]
    .filter((key) => chosen.includes(key))
    .slice(0, AGENT_SETUP_TOOLS_MAX);
  const own = shown.filter((key) => suggested.includes(key));
  const others = shown.filter((key) => !suggested.includes(key));
  const jobSections = suggested.length > 0 || groups.length > 0;
  const searchable = tools.filter((tool) => !displayed.includes(tool.key));
  const [toolQuery, setToolQuery] = useState("");
  const toolOptions = rankToolMatches(
    filterSelectOptions(
      searchable.map((tool) => ({
        value: tool.key,
        label: tool.name,
        meta: tool.connected ? "Connected" : undefined,
        keywords: [tool.key],
        leading: <ToolLogo tool={tool} />,
      })),
      toolQuery,
    ),
    toolQuery,
  );
  const runsOnItsOwn = when.kind !== "manual";
  const updatesChannel = runsOnItsOwn && updatesOn ? agentSetupChannel(channel) : "";
  // The same channel keeps its stored Slack bot details; another one starts fresh.
  const updates: AgentSetupUpdates | null = !updatesChannel
    ? null
    : initial.updates?.channel === updatesChannel
      ? initial.updates
      : { channel: updatesChannel };
  const blocked =
    runsOnItsOwn && updatesOn && !updatesChannel ? "Name the Slack channel for updates." : null;
  const slack = toolOf(AGENT_SETUP_SLACK);

  const toolRow = (key: string, describe: boolean) => {
    const tool = toolOf(key);
    return (
      <ListRow
        leading={<ToolLogo tool={tool} />}
        title={tool.name}
        description={describe ? (tool.why ?? undefined) : undefined}
        status={
          tool.connected ? (
            <StatusBadge variant="dot" tone="success">
              Connected
            </StatusBadge>
          ) : undefined
        }
        control={
          <Switch
            size="sm"
            aria-label={`Use ${tool.name}`}
            data-setup-tool={key}
            checked={chosen.includes(key)}
            onCheckedChange={(next) => toggle(key, next)}
          />
        }
      />
    );
  };
  const repositoriesRow = chosen.includes(AGENT_SETUP_GITHUB) ? (
    // Repositories belong to GitHub: right under its row, on its text column.
    <li className="col-span-full min-w-0 pb-2.5 pl-9" data-setup-repositories="">
      {toolOf(AGENT_SETUP_GITHUB).connected ? (
        <AgentRepositoryPicker value={repositories} onChange={setRepositories} />
      ) : (
        <p className="m-0 text-xs leading-[18px] text-fg-muted">
          Once GitHub is connected, pick its repositories here or in the review.
        </p>
      )}
    </li>
  ) : null;
  const rows = (keys: readonly string[], describe: boolean) =>
    keys.map((key) => (
      <Fragment key={key}>
        {toolRow(key, describe)}
        {key === AGENT_SETUP_GITHUB ? repositoriesRow : null}
      </Fragment>
    ));
  const addTool = (label: string, className: string) =>
    searchable.length > 0 ? (
      <SelectMenu<string>
        variant="combobox"
        aria-label={label}
        placeholder={label}
        searchPlaceholder="Search tools"
        size="sm"
        className={className}
        value={null}
        // Filtered here so names that start with the search come first.
        filterLocally={false}
        onSearchChange={setToolQuery}
        options={toolOptions}
        onValueChange={add}
      />
    ) : null;
  const noTools =
    ordered.length === 0 ? (
      <p className="m-0 py-1 text-xs leading-[18px] text-fg-muted" data-setup-no-tools="">
        No tools: it works from what you share in its chat.
      </p>
    ) : null;

  return (
    <section
      aria-label={`Set up ${agentName}`}
      data-agent-setup-card=""
      className="overflow-hidden rounded-[14px] border border-border bg-surface"
    >
      <div className="flex flex-col gap-3 px-4 pt-3.5 pb-4" data-setup-when-section="">
        <h3 id={headingId} className="m-0 text-xs font-medium text-fg-muted">
          When it runs
        </h3>
        <SegmentedControl<Kind>
          aria-labelledby={headingId}
          size="sm"
          fullWidth
          options={kinds}
          value={kind}
          onValueChange={(next) => {
            setKind(next);
            if (next === "event" && event) pickEvent(event.key);
          }}
          data-setup-when=""
        />
        {kind === "event" ? (
          <div data-setup-events="">
            <ChoiceCards
              variant="list"
              aria-label="Event"
              value={event?.key ?? ""}
              onValueChange={pickEvent}
            >
              {events.map((entry) => (
                <ChoiceCard
                  key={entry.key}
                  value={entry.key}
                  title={entry.name}
                  description={
                    entry.key === AGENT_SETUP_OTHER_EVENT
                      ? "Pick its source, event and filters when you turn it on."
                      : undefined
                  }
                />
              ))}
            </ChoiceCards>
          </div>
        ) : kind === "schedule" ? (
          <CadencePicker
            aria-labelledby={headingId}
            value={cadence}
            onChange={setCadence}
            frequencies={["daily", "weekdays", "weekly", "monthly"]}
            previewCount={1}
          />
        ) : (
          <p className="m-0 text-xs leading-[18px] text-fg-muted">
            It runs when you ask in its chat, or mention it in another.
          </p>
        )}
        {!eventsEnabled && jobEvent ? (
          <p className="m-0 text-xs leading-[18px] text-fg-muted" data-setup-events-off="">
            {`Events aren't on for this server, so it can't start ${lowerFirst(jobEvent.name)}. Whoever runs it can turn them on.`}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border px-4 pt-3.5 pb-3">
        <h3 className="m-0 text-xs font-medium text-fg-muted">What it uses</h3>
        {(jobSections ? own : others).length > 0 ? (
          <RowList label="What it uses" flush>
            {rows(jobSections ? own : others, true)}
          </RowList>
        ) : null}
        {groups.map((group) => {
          const label = group.source.label;
          const visible = groupShown[label] ?? [];
          const more = group.providers.filter((key) => !visible.includes(key));
          // A group with no provider here shows only for its clouds, once they're read.
          const cloudsShown =
            group.clouds.length > 0 && !clouds.personal && clouds.identities !== null;
          if (visible.length === 0 && more.length === 0 && !cloudsShown) return null;
          return (
            <div key={label} className="flex flex-col pt-2.5" data-setup-source={label}>
              <div className="flex min-w-0 items-start gap-2">
                <div className="min-w-0 flex-1">
                  <h4 className="m-0 text-sm leading-5 font-medium text-fg">{label}</h4>
                  <p className="m-0 text-xs leading-[18px] text-fg-muted">{group.source.why}</p>
                </div>
                {more.length > 0 ? (
                  <SelectMenu<string>
                    variant="combobox"
                    trigger="icon"
                    align="end"
                    aria-label={`Add to ${label}`}
                    searchPlaceholder="Search"
                    size="sm"
                    value={null}
                    options={more.map((key) => {
                      const tool = toolOf(key);
                      return {
                        value: key,
                        label: tool.name,
                        meta: tool.connected ? "Connected" : undefined,
                        keywords: [key],
                        leading: <ToolLogo tool={tool} />,
                      };
                    })}
                    onValueChange={add}
                  />
                ) : null}
              </div>
              <RowList label={label} flush>
                <AgentSetupCloudRows clouds={group.clouds} state={clouds} />
                {rows(visible, false)}
              </RowList>
            </div>
          );
        })}
        {jobSections ? noTools : null}
        {!jobSections ? (
          <>
            {noTools}
            {addTool("Add a tool", "mt-1 w-full sm:w-64")}
          </>
        ) : null}
      </div>
      {jobSections && (others.length > 0 || searchable.length > 0) ? (
        <div
          className="flex flex-col gap-1 border-t border-border px-4 pt-3.5 pb-3"
          data-setup-other-tools=""
        >
          <h3 className="m-0 text-xs font-medium text-fg-muted">Other tools</h3>
          {others.length > 0 ? (
            <RowList label="Other tools" flush>
              {rows(others, true)}
            </RowList>
          ) : null}
          {addTool("Add a tool", "mt-1 w-full sm:w-64")}
        </div>
      ) : null}
      {runsOnItsOwn ? (
        <div
          className="flex flex-col gap-2 border-t border-border px-4 pt-2 pb-3"
          data-setup-updates=""
        >
          <RowList label="Updates" flush>
            <ListRow
              leading={<ToolLogo tool={{ ...slack, name: "Slack" }} />}
              title="Send updates to Slack"
              description="Optional. Each run also reports in its chat."
              status={
                updatesOn && slack.connected ? (
                  <StatusBadge variant="dot" tone="success">
                    Connected
                  </StatusBadge>
                ) : undefined
              }
              control={
                <Switch
                  size="sm"
                  aria-label="Send updates to Slack"
                  checked={updatesOn}
                  onCheckedChange={setUpdatesOn}
                />
              }
            />
          </RowList>
          {updatesOn ? (
            <Input
              aria-label="Slack channel"
              value={channel}
              placeholder="#channel"
              suppressAutofill
              onChange={(change) => setChannel(change.target.value)}
              className="h-8 w-full sm:w-64 pointer-coarse:h-11"
              data-setup-updates-channel=""
            />
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border px-4 py-3">
        {blocked ? (
          <p className="m-0 mr-auto text-xs text-fg-muted">{blocked}</p>
        ) : footer ? (
          <p className="m-0 mr-auto min-w-0 text-xs text-fg-muted">{footer}</p>
        ) : null}
        <Button
          type="button"
          size="sm"
          data-setup-continue=""
          className="pointer-coarse:h-11"
          disabled={busy || disabled || Boolean(blocked)}
          onClick={() =>
            onContinue({
              when,
              tools: ordered,
              updates,
              repositories: ordered.includes(AGENT_SETUP_GITHUB) ? repositories : [],
              scope: initial.scope,
              approvals: initial.approvals,
            })
          }
        >
          {busy ? "Starting…" : "Continue"}
        </Button>
      </div>
    </section>
  );
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
