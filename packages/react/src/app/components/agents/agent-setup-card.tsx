/**
 * Set up an agent in two short questions. When should it run? One sentence
 * for the job's own start (a pull request opening, every Monday at 09:00 in
 * the person's time zone, an alert arriving), and Change opens the editor:
 * Event, Schedule or When asked, its events and its cadence. What should it
 * have access to? Only what matters for its job: its own connections (its
 * repositories right under GitHub), the tools already connected here that fit
 * its sources, and the clouds it reads through the workspace's default
 * identities. Everything else is one + away, grouped by the kind of data the
 * job reads (cloud costs, logs and traces, query analytics, alerts), then
 * other tools. Choosing a tool isn't connecting it: the chat connects what's
 * missing. Where events don't run, it says so instead of quietly running when
 * asked. The same card opens again from the chat's review with the choices
 * kept.
 */
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { PencilIcon } from "lucide-react";
import { AGENT_SETUP_TOOLS_MAX, type AgentRepository, type SetupSource } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import type { CadenceValue } from "../../../ui/cadence-model";
import { CadencePicker } from "../../../ui/cadence-picker";
import { ChoiceCard, ChoiceCards } from "../../../ui/choice-cards";
import { IconButton } from "../../../ui/icon-button";
import { Input } from "../../../ui/input";
import { ListRow, RowList } from "../../../ui/list-row";
import { LogoTile } from "../../../ui/logo-tile";
import { SegmentedControl } from "../../../ui/segmented-control";
import { SelectMenu, filterSelectOptions, type SelectOption } from "../../../ui/select-menu";
import { StatusBadge } from "../../../ui/status-badge";
import { Switch } from "../../../ui/switch";
import { timeZoneLabel } from "../../../ui/time-format";
import { AgentSetupCloudNotes, useAgentSetupClouds } from "./agent-setup-clouds";
import {
  AGENT_SETUP_GITHUB,
  AGENT_SETUP_OTHER_EVENT,
  AGENT_SETUP_SLACK,
  agentSetupChannel,
  agentSetupEventTools,
  agentSetupSourceMatches,
  agentSetupWhenSentence,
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
const MANUAL_NOTE = "It runs when you ask in its chat, or mention it in another.";
const OTHER_EVENT_NOTE = "Pick its source, event and filters when you turn it on.";
const WEBHOOK_NOTE =
  "Needs a webhook: you get its URL when you turn it on, to add in the tool that sends the alerts.";

function ToolLogo({ tool }: { tool: AgentSetupTool }) {
  return <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />;
}

/** One kind of data the job reads, with the tools here that have it. */
interface SourceGroup {
  source: SetupSource;
  /** Connected tools that fit it by name, then its catalog providers offered here. */
  keys: string[];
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
  // One sentence until Change opens the editor.
  const [editingWhen, setEditingWhen] = useState(false);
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

  // Each source's tools here; a tool shows in the first source naming it.
  const groups = useMemo<SourceGroup[]>(() => {
    const seen = new Set<string>(suggested);
    return sources.map((source) => {
      const keys = [
        ...new Set([
          ...agentSetupSourceMatches(source, tools),
          ...source.providers
            .map((provider) => provider.trim().toLowerCase())
            .filter((provider) => byKey.has(provider)),
        ]),
      ].filter((key) => !seen.has(key));
      for (const key of keys) seen.add(key);
      return { source, keys };
    });
  }, [byKey, sources, suggested, tools]);
  const groupOf = (key: string) => groups.find((group) => group.keys.includes(key));
  const sourceClouds = useMemo(
    () => [...new Set(sources.flatMap((source) => source.clouds ?? []))],
    [sources],
  );
  const clouds = useAgentSetupClouds(workspaceId, sourceClouds.length > 0);

  // Its own connections, then what's chosen, then what was added, in that order.
  const [shown, setShown] = useState<string[]>(() => [
    ...new Set([...suggested, ...initial.tools]),
  ]);
  const [updatesOn, setUpdatesOn] = useState(initial.updates !== null);
  const [channel, setChannel] = useState(initial.updates?.channel ?? "");
  const [repositories, setRepositories] = useState<AgentRepository[]>(initial.repositories);

  const full = chosen.length >= AGENT_SETUP_TOOLS_MAX;
  const toggle = (key: string, on: boolean) =>
    setChosen((current) =>
      on
        ? current.includes(key) || current.length >= AGENT_SETUP_TOOLS_MAX
          ? current
          : [...current, key]
        : current.filter((entry) => entry !== key),
    );
  const add = (key: string) => {
    setShown((current) => (current.includes(key) ? current : [...current, key]));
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
  const whenSentence =
    when.kind === "schedule"
      ? `${agentSetupWhenSentence(when, events)}, ${timeZoneLabel(when.cadence.timeZone)}`
      : agentSetupWhenSentence(when, events);
  const webhook =
    when.kind === "event" &&
    (event?.suggestion?.triggers ?? []).some((trigger) => trigger.source.kind === "webhook");
  const whenNote =
    when.kind === "manual"
      ? MANUAL_NOTE
      : webhook
        ? WEBHOOK_NOTE
        : when.kind === "event" && event?.key === AGENT_SETUP_OTHER_EVENT && !editingWhen
          ? OTHER_EVENT_NOTE
          : null;
  // The job's own event (a pull request opening), said when events can't run here.
  const jobEvent = events.find((entry) => entry.key.startsWith("template:")) ?? null;

  const ordered = [...new Set([...shown, ...chosen])]
    .filter((key) => chosen.includes(key))
    .slice(0, AGENT_SETUP_TOOLS_MAX);
  const [toolQuery, setToolQuery] = useState("");
  const optionOf = (tool: AgentSetupTool, group?: string): SelectOption<string> => ({
    value: tool.key,
    label: tool.name,
    meta: tool.connected ? "Connected" : undefined,
    keywords: [tool.key],
    leading: <ToolLogo tool={tool} />,
    group,
  });
  // More to add, on demand: each source's tools under its name, then the rest.
  const sourceOptions = groups.flatMap((group) =>
    group.keys
      .filter((key) => !shown.includes(key))
      .map((key) => optionOf(toolOf(key), group.source.label)),
  );
  const otherOptions = tools
    .filter((tool) => !shown.includes(tool.key) && !groupOf(tool.key))
    .map((tool) => optionOf(tool, sourceOptions.length > 0 ? "Other tools" : undefined));
  const addOptions = toolQuery.trim()
    ? // Searching: one list, names that start with the search first.
      rankToolMatches(
        filterSelectOptions(
          [...sourceOptions, ...otherOptions].map((option) => ({ ...option, group: undefined })),
          toolQuery,
        ),
        toolQuery,
      )
    : [...sourceOptions, ...otherOptions];
  const canAdd = !full && sourceOptions.length + otherOptions.length > 0;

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

  const toolRow = (key: string) => {
    const tool = toolOf(key);
    const on = chosen.includes(key);
    return (
      <ListRow
        leading={<ToolLogo tool={tool} />}
        title={tool.name}
        description={tool.why ?? groupOf(key)?.source.label ?? undefined}
        status={
          tool.connected ? (
            <StatusBadge variant="dot" tone="success">
              Connected
            </StatusBadge>
          ) : on ? (
            // Chosen, not connected: the chat connects it.
            <StatusBadge variant="dot" tone="neutral">
              Not connected
            </StatusBadge>
          ) : undefined
        }
        control={
          <Switch
            size="sm"
            aria-label={`Use ${tool.name}`}
            data-setup-tool={key}
            checked={on}
            disabled={!on && full}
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

  return (
    <section
      aria-label={`Set up ${agentName}`}
      data-agent-setup-card=""
      className="overflow-hidden rounded-[14px] border border-border bg-surface"
    >
      <div className="flex flex-col gap-3 px-4 pt-3.5 pb-4" data-setup-when-section="">
        <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1">
            <h3 id={headingId} className="m-0 text-xs font-medium text-fg-muted">
              When should it run?
            </h3>
            {editingWhen ? null : (
              <p
                className="m-0 pt-1 text-sm leading-5 font-medium text-fg"
                data-setup-when-summary=""
              >
                {whenSentence}
              </p>
            )}
          </div>
          {editingWhen ? null : (
            <IconButton
              label="Change when it runs"
              data-setup-when-change=""
              onClick={() => setEditingWhen(true)}
            >
              <PencilIcon />
            </IconButton>
          )}
        </div>
        {editingWhen ? (
          <>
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
                        entry.key === AGENT_SETUP_OTHER_EVENT ? OTHER_EVENT_NOTE : undefined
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
            ) : null}
          </>
        ) : null}
        {whenNote ? (
          <p className="m-0 text-xs leading-[18px] text-fg-muted" data-setup-when-note="">
            {whenNote}
          </p>
        ) : null}
        {!eventsEnabled && jobEvent ? (
          <p className="m-0 text-xs leading-[18px] text-fg-muted" data-setup-events-off="">
            {`Events aren't on for this server, so it can't start ${lowerFirst(jobEvent.name)}. Whoever runs it can turn them on.`}
          </p>
        ) : null}
      </div>
      <div
        className="flex flex-col gap-1 border-t border-border px-4 pt-3.5 pb-3"
        data-setup-access=""
      >
        <div className="flex min-h-8 min-w-0 items-center gap-2">
          <h3 className="m-0 min-w-0 flex-1 text-xs font-medium text-fg-muted">
            What should it have access to?
          </h3>
          {canAdd ? (
            <SelectMenu<string>
              variant="combobox"
              trigger="icon"
              align="end"
              aria-label="Add a tool"
              searchPlaceholder="Search tools"
              size="sm"
              value={null}
              // Filtered here so names that start with the search come first.
              filterLocally={false}
              onSearchChange={setToolQuery}
              options={addOptions}
              onValueChange={add}
            />
          ) : null}
        </div>
        {shown.length > 0 ? (
          <RowList label="What it has access to" flush>
            {shown.map((key) => (
              <Fragment key={key}>
                {toolRow(key)}
                {key === AGENT_SETUP_GITHUB ? repositoriesRow : null}
              </Fragment>
            ))}
          </RowList>
        ) : null}
        <AgentSetupCloudNotes clouds={sourceClouds} state={clouds} />
        {ordered.length === 0 ? (
          <p className="m-0 py-1 text-xs leading-[18px] text-fg-muted" data-setup-no-tools="">
            No tools: it works from what you share in its chat.
          </p>
        ) : null}
        {full ? (
          <p className="m-0 py-1 text-xs leading-[18px] text-fg-muted" data-setup-tools-full="">
            {`Up to ${AGENT_SETUP_TOOLS_MAX} tools. Turn one off to add another.`}
          </p>
        ) : null}
      </div>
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
