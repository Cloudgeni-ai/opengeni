/**
 * Set up an agent: when it runs, what it uses, and optionally where it
 * posts updates. When it runs reads as one sentence; its details open only
 * on Change. Tools are optional and searchable; with none, the setup chat
 * is an ordinary chat. The same card opens again from the chat's review
 * with the choices kept.
 */
import { useId, useMemo, useState, type ReactNode } from "react";
import { CalendarClockIcon, HandIcon, ZapIcon } from "lucide-react";
import type { AgentRepository } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import type { CadenceValue } from "../../../ui/cadence-model";
import { CadencePicker } from "../../../ui/cadence-picker";
import { Input } from "../../../ui/input";
import { ListRow, RowList } from "../../../ui/list-row";
import { LogoTile } from "../../../ui/logo-tile";
import { SegmentedControl } from "../../../ui/segmented-control";
import { SelectMenu, filterSelectOptions } from "../../../ui/select-menu";
import { StatusBadge } from "../../../ui/status-badge";
import { Switch } from "../../../ui/switch";
import {
  AGENT_SETUP_GITHUB,
  AGENT_SETUP_SLACK,
  agentSetupChannel,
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

const WHEN_ICON = {
  manual: HandIcon,
  schedule: CalendarClockIcon,
  event: ZapIcon,
} as const;

/** The provider domain an event's source is, so listening to an app also uses it. */
const SOURCE_TOOL: Record<string, string> = {
  github: "github.com",
  slack: AGENT_SETUP_SLACK,
  linear: "linear.app",
};

function eventTools(event: AgentSetupEvent | undefined): string[] {
  return [
    ...new Set(
      (event?.suggestion?.triggers ?? []).flatMap((trigger) => {
        const tool = SOURCE_TOOL[trigger.source.kind];
        return tool ? [tool] : [];
      }),
    ),
  ];
}

const NO_SUGGESTIONS: readonly string[] = [];

function ToolLogo({ tool }: { tool: AgentSetupTool }) {
  return <LogoTile size="sm" src={tool.logo ?? undefined} name={tool.name} />;
}

export function AgentSetupCard({
  agentName,
  initial,
  events,
  tools,
  defaultCadence,
  suggested = NO_SUGGESTIONS,
  busy = false,
  disabled = false,
  footer,
  onContinue,
}: {
  agentName: string;
  initial: AgentSetupChoice;
  events: readonly AgentSetupEvent[];
  tools: readonly AgentSetupTool[];
  /** Where Schedule starts when the choice has none. */
  defaultCadence: CadenceValue;
  /** Tools shown first, switched off unless chosen (a template's suggestions). */
  suggested?: readonly string[] | undefined;
  busy?: boolean | undefined;
  /** Continue can't run yet (the footer says why). */
  disabled?: boolean | undefined;
  /** Quiet words beside Continue (the model the chat uses). */
  footer?: ReactNode | undefined;
  onContinue: (choice: AgentSetupChoice) => void;
}) {
  const headingId = useId();
  const [kind, setKind] = useState<Kind>(initial.when.kind);
  const [cadence, setCadence] = useState<CadenceValue>(
    initial.when.kind === "schedule" ? initial.when.cadence : defaultCadence,
  );
  const [eventKey, setEventKey] = useState<string | null>(
    initial.when.kind === "event" ? initial.when.key : (events[0]?.key ?? null),
  );
  const [editingWhen, setEditingWhen] = useState(false);
  const [chosen, setChosen] = useState<string[]>(initial.tools);
  // Suggestions first, then what they added by search, in the order added.
  const [shown, setShown] = useState<string[]>(() => [
    ...new Set([...suggested, ...initial.tools]),
  ]);
  const [updatesOn, setUpdatesOn] = useState(initial.updates !== null);
  const [channel, setChannel] = useState(initial.updates?.channel ?? "");
  const [repositories, setRepositories] = useState<AgentRepository[]>(initial.repositories);

  const byKey = useMemo(() => new Map(tools.map((tool) => [tool.key, tool])), [tools]);
  const toolOf = (key: string): AgentSetupTool =>
    byKey.get(key) ?? {
      key,
      name: key,
      logo: null,
      why: null,
      connected: false,
    };
  const toggle = (key: string, on: boolean) =>
    setChosen((current) =>
      on
        ? [...current.filter((entry) => entry !== key), key]
        : current.filter((entry) => entry !== key),
    );
  const add = (key: string) => {
    setShown((current) => (current.includes(key) ? current : [...current, key]));
    toggle(key, true);
  };
  const pickEvent = (key: string) => {
    setEventKey(key);
    // Listening to an app means using it.
    for (const tool of eventTools(events.find((event) => event.key === key))) add(tool);
  };

  const kinds: { value: Kind; label: string }[] = [
    { value: "manual", label: "When asked" },
    { value: "schedule", label: "Schedule" },
    ...(events.length > 0 ? [{ value: "event" as const, label: "Event" }] : []),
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
  const WhenIcon = WHEN_ICON[when.kind];
  const ordered = shown.filter((key) => chosen.includes(key));
  const searchable = tools.filter((tool) => !shown.includes(tool.key));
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
            {kind === "manual" ? (
              <p className="m-0 text-xs leading-[18px] text-fg-muted">
                It runs when you ask in its chat, or mention it in another.
              </p>
            ) : kind === "schedule" ? (
              <CadencePicker
                aria-labelledby={headingId}
                value={cadence}
                onChange={setCadence}
                frequencies={["daily", "weekdays", "weekly", "monthly"]}
                previewCount={1}
              />
            ) : (
              <SelectMenu
                aria-label="Event"
                size="sm"
                className="w-full sm:w-auto sm:min-w-72"
                value={event?.key ?? null}
                options={events.map((entry) => ({
                  value: entry.key,
                  label: entry.name,
                }))}
                onValueChange={pickEvent}
              />
            )}
            {kind === "event" && event && !event.suggestion ? (
              <p className="m-0 text-xs leading-[18px] text-fg-muted">
                You pick its source, event and filters when you turn it on.
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-setup-when-done=""
                className="pointer-coarse:h-11"
                onClick={() => setEditingWhen(false)}
              >
                Done
              </Button>
            </div>
          </>
        ) : (
          <div className="flex min-w-0 items-center gap-2.5">
            <WhenIcon aria-hidden="true" className="size-4 shrink-0 text-fg-subtle" />
            <p className="m-0 min-w-0 flex-1 text-sm leading-5 text-fg" data-setup-when-summary="">
              {agentSetupWhenSentence(when, events)}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-setup-when-change=""
              className="pointer-coarse:h-11"
              onClick={() => setEditingWhen(true)}
            >
              Change
            </Button>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1 border-t border-border px-4 pt-3.5 pb-3">
        <h3 className="m-0 text-xs font-medium text-fg-muted">What it uses</h3>
        {shown.length > 0 ? (
          <RowList label="What it uses" flush>
            {shown.map((key) => {
              const tool = toolOf(key);
              return (
                <ListRow
                  key={key}
                  leading={<ToolLogo tool={tool} />}
                  title={tool.name}
                  description={tool.why ?? undefined}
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
            })}
          </RowList>
        ) : null}
        {ordered.length === 0 ? (
          <p className="m-0 py-1 text-xs leading-[18px] text-fg-muted" data-setup-no-tools="">
            No tools: it works from what you share in its chat.
          </p>
        ) : null}
        {chosen.includes(AGENT_SETUP_GITHUB) ? (
          <div className="flex flex-col gap-1.5 py-2" data-setup-repositories="">
            <h4 className="m-0 text-xs font-medium text-fg-muted">Repositories</h4>
            {toolOf(AGENT_SETUP_GITHUB).connected ? (
              <AgentRepositoryPicker value={repositories} onChange={setRepositories} />
            ) : (
              <p className="m-0 text-xs leading-[18px] text-fg-muted">
                Once GitHub is connected, pick them here or in the review.
              </p>
            )}
          </div>
        ) : null}
        {searchable.length > 0 ? (
          <SelectMenu<string>
            variant="combobox"
            aria-label="Add a tool"
            placeholder="Add a tool"
            searchPlaceholder="Search tools"
            size="sm"
            className="mt-1 w-full sm:w-64"
            value={null}
            // Filtered here so names that start with the search come first.
            filterLocally={false}
            onSearchChange={setToolQuery}
            options={toolOptions}
            onValueChange={add}
          />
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
