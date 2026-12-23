// The chat's Details, a tool in the session panel: where it runs and what it
// reads (environment), how much usage is left, and its context. Rows without
// data are left out rather than guessed, except Usage, which is always shown:
// empty while loading, then the subscription's % left, the allowance, the org
// credit, or "Not available". Numbers come from data the app reads anyway
// (the chat, its machine, the model catalog, usage) and the chat's cached
// summary (its context and connection health), never behind a spinner.
import type {
  SessionContextPartId,
  SessionDetailsKnowledgeScope,
  SessionDetailsResponse,
  SessionEvent,
} from "@opengeni/sdk";
import {
  BookOpenIcon,
  ChevronRightIcon,
  FileTextIcon,
  GaugeIcon,
  GitBranchIcon,
  PlugIcon,
  ScanTextIcon,
  ServerIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useSharedQuery } from "../../../hooks/shared-query";
import { findPickerRow } from "../../../model-policy";
import { useLastStartedTurnPolicy } from "../../../hooks/use-last-started-turn-policy";
import { UsageMeterView } from "../../../usage";
import { useAppContext } from "../../app-context";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { latestTurnEndSequence } from "../../lib/session-active-turn";
import { formatCreditAmount } from "../../lib/onboarding-use-case";
import { hasAccountPermission, hasWorkspacePermission } from "../../lib/permissions";
import { useNextTurnModel } from "../../lib/next-turn-model";
import {
  subscriptionAccountProvider,
  subscriptionProviderPresentation,
} from "../../lib/subscription-provider";
import { cn } from "../../lib/utils";
import type { Session } from "../../types";
import { useCreditBalance, type CreditBalance } from "../credits/use-credit-balance";
import { useOwnUsageState } from "../usage/usage-entry";
import { useSessionRunsOn } from "./sandbox-switcher";
import { SubscriptionUsageLeft } from "./subscription-account-indicator";

export type ChatDetailsRow = {
  id: string;
  icon: ReactNode;
  label: ReactNode;
  /** Right-aligned value: "main", "Custom", "62% left". */
  detail?: ReactNode | undefined;
  /** Needs the person: the detail reads in the waiting tone. */
  attention?: boolean | undefined;
  /** Opens the row's own page or control; rows without it are read-only. */
  onOpen?: (() => void) | undefined;
};

/** A repository resource's short name: `owner/repo` from its address. */
export function repositoryName(uri: string): string {
  const path = uri
    .replace(/^[a-z]+:\/\/[^/]+\//i, "")
    .replace(/^git@[^:]+:/i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = path.split("/").filter(Boolean);
  return parts.slice(-2).join("/") || uri;
}

/** "Codex · 62% left", or "Codex subscription" until the account reports its windows. */
export function subscriptionUsageDetail(provider: string, left: number | null): string {
  return left === null ? `${provider} subscription` : `${provider} · ${left}% left`;
}

/** "128k": a token count at a glance. */
export function formatTokens(tokens: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })
    .format(tokens)
    .toLowerCase();
}

/** The share of the context window in use, 0–100, or null without a known window. */
export function contextPercentUsed(
  context: Pick<NonNullable<SessionDetailsResponse["context"]>, "usedTokens" | "windowTokens">,
): number | null {
  if (!context.windowTokens || context.windowTokens <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((context.usedTokens / context.windowTokens) * 100)));
}

/** Where the chat compacts, as % of its window; none unless it lies inside the window. */
export function contextCompactPercent(
  context: Pick<NonNullable<SessionDetailsResponse["context"]>, "windowTokens" | "compactAtTokens">,
): number | null {
  const { windowTokens, compactAtTokens } = context;
  if (!windowTokens || !compactAtTokens || compactAtTokens <= 0 || compactAtTokens >= windowTokens)
    return null;
  return Math.min(99, Math.max(1, Math.round((compactAtTokens / windowTokens) * 100)));
}

/**
 * The Instructions row's value: the server's count of the layers in force
 * (the workspace's and the person's from the chat's latest request, plus the
 * chat's own), else "Custom" for a chat with its own when the server can't say.
 */
export function instructionsDetail(own: boolean, active: number | null | undefined): string | null {
  if (active && active > 0) return `${active} active`;
  return own ? "Custom" : null;
}

/**
 * A context read that has the token count but not yet the request's summary
 * (window, compaction point and parts all missing, as the server marks it):
 * the server fills it in moments later.
 */
export function contextIsPartial(details: SessionDetailsResponse | null): boolean {
  const context = details?.context;
  return Boolean(
    context &&
    context.usedTokens > 0 &&
    context.windowTokens === null &&
    context.compactAtTokens === null &&
    context.parts === null,
  );
}

/** How often, and how many times, Details re-reads a partial context summary. */
const PARTIAL_CONTEXT_RETRY_MS = 3_000;
const PARTIAL_CONTEXT_RETRIES = 3;

const CONTEXT_PART_LABEL: Record<SessionContextPartId, string> = {
  instructions: "Instructions",
  tools: "Tools",
  skills: "Skills",
  conversation: "Conversation",
  tool_results: "Tool results",
  files: "Files",
  other: "Other",
};

/** "Conversation 62%", one entry per part, largest first, as the server orders them. */
export function contextBreakdown(
  context: Pick<NonNullable<SessionDetailsResponse["context"]>, "usedTokens" | "parts">,
): { id: SessionContextPartId; label: string; share: number }[] {
  if (!context.parts || context.usedTokens <= 0) return [];
  return context.parts.map((part) => ({
    id: part.id,
    label: CONTEXT_PART_LABEL[part.id] ?? CONTEXT_PART_LABEL.other,
    share: part.tokens / context.usedTokens,
  }));
}

const KNOWLEDGE_SCOPE_LABEL: Record<SessionDetailsKnowledgeScope, string> = {
  organization: "Organization",
  workspace: "Workspace",
  personal: "Personal",
};

/** "Workspace, Personal": the Knowledge scopes the chat can search, or "Off". */
export function knowledgeDetail(scopes: readonly SessionDetailsKnowledgeScope[]): string {
  return scopes.length === 0
    ? "Off"
    : scopes.map((scope) => KNOWLEDGE_SCOPE_LABEL[scope]).join(", ");
}

/** "3", or "1 to reconnect" when an account needs signing in again. */
export function connectionsDetail(
  total: number,
  needsReconnect: number,
): { detail: string; attention: boolean } {
  return needsReconnect > 0
    ? { detail: `${needsReconnect} to reconnect`, attention: true }
    : { detail: String(total), attention: false };
}

/**
 * Without a subscription or a limited allowance: the organization's credit
 * where billing is on, else "No limit" when nothing limits usage (an
 * unlimited allowance, or billing off for this deployment), else nothing.
 */
export function creditUsageDetail(
  balance: Pick<CreditBalance, "billingEnabled" | "balanceMicros" | "currency"> | null,
  unlimited: boolean,
): string | null {
  if (balance?.billingEnabled)
    return `${formatCreditAmount(balance.balanceMicros, balance.currency)} credit`;
  return unlimited || balance?.billingEnabled === false ? "No limit" : null;
}

/**
 * The settled Usage row without a subscription or a limited allowance. The
 * row is always present: when this person can read nothing (no allowance, no
 * billing access) it says so plainly rather than disappearing.
 */
export function fallbackUsageDetail(
  balance: Pick<CreditBalance, "billingEnabled" | "balanceMicros" | "currency"> | null,
  unlimited: boolean,
): string {
  return creditUsageDetail(balance, unlimited) ?? "Not available";
}

export function ChatDetailsPanel({
  session,
  events,
  onOpenSettings,
  onInspectContext,
}: {
  session: Session;
  events: readonly SessionEvent[];
  /** Opens the chat's settings (its instructions and connections). */
  onOpenSettings?: (() => void) | undefined;
  /** Opens the existing context inspector. */
  onInspectContext?: (() => void) | undefined;
}) {
  const runsOn = useSessionRunsOn(session.id, session.sandboxBackend);
  const instructions = useChatInstructions(session);
  const turnEnd = useMemo(() => latestTurnEndSequence(events), [events]);
  const details = useChatDetailsSummary(session, turnEnd);
  const instructionsValue = instructionsDetail(instructions, details?.instructions?.active);
  const repositories = session.resources.filter(
    (resource): resource is Extract<typeof resource, { kind: "repository" }> =>
      resource.kind === "repository",
  );
  // The server's count includes the connectors the chat reaches through its
  // workspace and which need signing in again; the chat's own list otherwise.
  const connections = details?.connections ?? {
    total: session.mcpServers?.length ?? 0,
    needsReconnect: 0,
  };
  // What the chat may read from Knowledge: the server's scopes, else the
  // chat's own setting; older servers say neither.
  const knowledge = details?.knowledge
    ? knowledgeDetail(details.knowledge.scopes)
    : session.memoryScope === "off"
      ? "Off"
      : session.memoryScope === "user"
        ? "Personal"
        : session.memoryScope === "workspace"
          ? "Workspace"
          : null;
  const environment: ChatDetailsRow[] = [
    {
      id: "machine",
      icon: <ServerIcon />,
      label: "Machine",
      detail: runsOn.activeName,
    },
    ...repositories.map((repository, index) => ({
      id: `repository:${index}`,
      icon: <GitBranchIcon />,
      label: repositoryName(repository.uri),
      detail: repository.ref,
    })),
    ...(instructionsValue
      ? [
          {
            id: "instructions",
            icon: <FileTextIcon />,
            label: "Instructions",
            // Read-only: no panel shows the instruction text yet.
            detail: instructionsValue,
          },
        ]
      : []),
    ...(knowledge
      ? [
          {
            id: "knowledge",
            icon: <BookOpenIcon />,
            label: "Knowledge",
            detail: knowledge,
            onOpen: onOpenSettings,
          },
        ]
      : []),
    ...(connections.total > 0
      ? [
          {
            id: "connections",
            icon: <PlugIcon />,
            label: "Connections",
            ...connectionsDetail(connections.total, connections.needsReconnect),
            onOpen: onOpenSettings,
          },
        ]
      : []),
  ];
  const context = details?.context ?? null;
  return (
    <div data-chat-details="" className="h-full overflow-y-auto px-3 py-4">
      <DetailsSection title="Environment">
        <ul className="flex flex-col">
          {environment.map((row) => (
            <li key={row.id}>
              <DetailsRow row={row} />
            </li>
          ))}
          <ChatUsageRow session={session} events={events} />
        </ul>
      </DetailsSection>
      {onInspectContext || context ? (
        <>
          <div className="mx-2 my-3 h-px bg-og-border" />
          <DetailsSection title="Context">
            {context ? <ContextUse context={context} /> : null}
            <ul className="flex flex-col">
              {onInspectContext ? (
                <li>
                  <DetailsRow
                    row={{
                      id: "inspect-context",
                      icon: <ScanTextIcon />,
                      label: "Inspect context",
                      onOpen: onInspectContext,
                    }}
                  />
                </li>
              ) : null}
            </ul>
          </DetailsSection>
        </>
      ) : null}
    </div>
  );
}

/**
 * The chat's own instructions. The chat view leaves them out, so they come
 * from the chat's configuration (the read the Settings tool makes, shared),
 * for someone who can read it; older servers still send them with the chat.
 */
// Whether a chat has instructions, as last read, so the row shows at once
// when Details opens again (a chat's instructions are set when it starts).
// Kept per person, for the most recent chats only.
const knownInstructions = new Map<string, boolean>();
const KNOWN_INSTRUCTIONS_LIMIT = 100;

function rememberInstructions(key: string, present: boolean): void {
  knownInstructions.delete(key);
  knownInstructions.set(key, present);
  if (knownInstructions.size > KNOWN_INSTRUCTIONS_LIMIT) {
    const oldest = knownInstructions.keys().next().value;
    if (oldest !== undefined) knownInstructions.delete(oldest);
  }
}

function useChatInstructions(session: Session): boolean {
  const context = useAppContext();
  const knownKey = `${context.accessContext.subjectId}:${session.id}`;
  const inline = typeof session.instructions === "string" ? session.instructions : null;
  const canRead = hasWorkspacePermission(
    context.accessContext,
    session.workspaceId,
    "sessions:control",
  );
  const [read, setRead] = useState<{ sessionId: string; instructions: string | null } | null>(null);
  useEffect(() => {
    if (inline !== null || !canRead) return;
    const abort = new AbortController();
    context.client
      .getSessionConfiguration(session.workspaceId, session.id, { signal: abort.signal })
      .then(
        (value) => {
          if (abort.signal.aborted) return;
          const instructions = value.instructions ?? null;
          rememberInstructions(knownKey, Boolean(instructions?.trim()));
          setRead({ sessionId: session.id, instructions });
        },
        // A row this panel can't read is left out.
        () => undefined,
      );
    return () => abort.abort();
  }, [canRead, context.client, inline, knownKey, session.id, session.workspaceId]);
  if (inline !== null) return Boolean(inline.trim());
  // Only someone who may read the chat's configuration learns whether it has any.
  if (!canRead) return false;
  if (read?.sessionId === session.id) return Boolean(read.instructions?.trim());
  return knownInstructions.get(knownKey) ?? false;
}

/**
 * Usage left: the subscription account's when the chat runs on one (as the
 * model picker and Settings > Models show it), otherwise the person's
 * Opengeni allowance in this workspace, or the organization's credit where
 * no allowance limits them. Every value is one the app has already read.
 */
function ChatUsageRow({ session, events }: { session: Session; events: readonly SessionEvent[] }) {
  const context = useAppContext();
  const lastStarted = useLastStartedTurnPolicy(session.id, {
    events: events as SessionEvent[],
    pollIntervalMs: 60_000,
    includeServingModel: true,
  });
  const lastModelId = (!lastStarted.loading && lastStarted.policy?.model) || session.model;
  // The same account as the header's menu: the next message's.
  const modelId = useNextTurnModel(session.id, lastModelId);
  const catalog = useWorkspaceModelCatalog(session.workspaceId);
  const provider = modelId
    ? subscriptionAccountProvider(modelId, findPickerRow(catalog.rows, modelId)?.catalog)
    : null;
  // Re-read after each turn, as the composer does, so the allowance stays current.
  const { summary: allowance, settled: allowanceSettled } = useOwnUsageState(
    session.workspaceId,
    session.status,
  );
  // Credit is the last resort: shown only once the chat's model, its
  // subscription and the person's allowance are known, so it never stands in
  // for a moment before one of them.
  const settled =
    allowanceSettled &&
    modelId !== null &&
    !lastStarted.loading &&
    (catalog.models.length > 0 || catalog.error !== null || !catalog.loading);
  const accountId =
    context.workspaces.find((candidate) => candidate.id === session.workspaceId)?.accountId ?? null;
  const limited = Boolean(allowance && allowance.state !== "unlimited");
  const { balance, settled: creditSettled } = useCreditBalance(
    context.client,
    provider || limited || !settled ? null : accountId,
    Boolean(accountId) &&
      hasAccountPermission(context.accessContext, accountId ?? "", "billing:read"),
  );
  if (provider) {
    const name = subscriptionProviderPresentation(provider).name;
    return (
      <SubscriptionUsageLeft
        workspaceId={session.workspaceId}
        sessionId={session.id}
        organizationId={accountId}
        provider={provider}
        servingTurnId={lastStarted.policy?.turnId}
        events={events as SessionEvent[]}
      >
        {(left) => (
          <li>
            <DetailsRow
              row={{
                id: "usage",
                icon: <GaugeIcon />,
                label: "Usage",
                // Until the account reports its windows, the subscription it runs on.
                detail: subscriptionUsageDetail(name, left),
                attention: left !== null && left <= 10,
              }}
            />
          </li>
        )}
      </SubscriptionUsageLeft>
    );
  }
  if (allowance && limited) {
    // Like credit, the allowance waits until the chat's subscription is
    // known; the row itself is always there, so nothing moves.
    if (!settled) return <UsageRow detail={null} />;
    return (
      <UsageRow
        detail={
          <UsageMeterView
            summary={allowance}
            density="compact"
            className="pointer-events-none [&>span:last-child]:w-10"
          />
        }
      />
    );
  }
  if (!settled || !creditSettled) return <UsageRow detail={null} />;
  const detail = fallbackUsageDetail(balance, allowance?.state === "unlimited");
  return (
    <UsageRow
      detail={detail}
      attention={Boolean(balance && balance.billingEnabled && !balance.someCredit)}
    />
  );
}

function UsageRow(props: { detail: ReactNode; attention?: boolean }) {
  return (
    <li>
      <DetailsRow
        row={{
          id: "usage",
          icon: <GaugeIcon />,
          label: "Usage",
          detail: props.detail,
          attention: props.attention ?? false,
        }}
      />
    </li>
  );
}

/**
 * The chat's summary from the server (`getSessionDetails`): its context and
 * connection health. Shared and cached, so reopening Details shows it at once;
 * it is read again after each turn. Null until read, or when it can't be.
 */
export function useChatDetailsSummary(
  session: Session,
  /** The newest turn-ending event's sequence: each one changes the context. */
  turnEnd: number | null = null,
): SessionDetailsResponse | null {
  const context = useAppContext();
  const load = useCallback(
    async () => await context.client.getSessionDetails(session.workspaceId, session.id),
    [context.client, session.id, session.workspaceId],
  );
  const summary = useSharedQuery(
    context.client,
    ["session-details", session.workspaceId, session.id],
    load,
    // A cached summary paints at once, but every opening reads again: a turn
    // that ended while Details was closed would otherwise count as seen.
    { staleTimeMs: 0 },
  );
  // A finished turn changes the context: read it again when one ends, even
  // when the next turn's start arrives with it and the chat stays running.
  // Ends up to the chat's read (or seen when Details opened) are history,
  // whenever its page arrives; anything later is new.
  const { refresh } = summary;
  // Opening joins a read still in flight from an earlier visit, which may
  // have started before a turn ended: queue one more read behind it. Noted
  // from the first render, before this reader starts a read of its own.
  const openedDuringRead = useRef<{ id: string; fetching: boolean } | null>(null);
  if (openedDuringRead.current?.id !== session.id) {
    openedDuringRead.current = { id: session.id, fetching: summary.fetching };
  }
  useEffect(() => {
    if (openedDuringRead.current?.fetching) void refresh();
  }, [refresh, session.id]);
  const seenFrom = (): number => Math.max(turnEnd ?? -1, session.lastSequence ?? -1);
  const previous = useRef({ id: session.id, status: session.status, seen: seenFrom() });
  useEffect(() => {
    const was = previous.current;
    // Switching chats reads the new one anyway.
    if (was.id !== session.id) {
      previous.current = { id: session.id, status: session.status, seen: seenFrom() };
      return;
    }
    previous.current = {
      id: session.id,
      status: session.status,
      seen: Math.max(was.seen, turnEnd ?? -1),
    };
    const settled = was.status === "running" && session.status !== "running";
    const ended = turnEnd !== null && turnEnd > was.seen;
    if (settled || ended) void refresh();
  }, [refresh, session.id, session.status, turnEnd]); // eslint-disable-line react-hooks/exhaustive-deps
  // A failed re-read keeps the last summary (an access refusal clears it).
  const data = summary.data;
  // Right after a reply the summary can lag the token count: read again a few
  // times, spaced past the server's short cache, until it arrives.
  const partial = contextIsPartial(data);
  const retries = useRef({ key: "", count: 0 });
  useEffect(() => {
    // Each turn's end gets its own few retries.
    const key = `${session.id}:${session.status}:${turnEnd ?? ""}`;
    if (retries.current.key !== key) retries.current = { key, count: 0 };
    if (!partial || retries.current.count >= PARTIAL_CONTEXT_RETRIES) return;
    const timer = setTimeout(() => {
      retries.current.count += 1;
      void refresh();
    }, PARTIAL_CONTEXT_RETRY_MS);
    return () => clearTimeout(timer);
  }, [
    partial,
    // Each read's outcome (new data, or a failure that keeps the old) re-arms it.
    data,
    summary.error,
    refresh,
    session.id,
    session.status,
    turnEnd,
  ]);
  return data;
}

/** "42% used" over a quiet bar, its parts, and where it compacts. */
function ContextUse({ context }: { context: NonNullable<SessionDetailsResponse["context"]> }) {
  const percent = contextPercentUsed(context);
  const parts = contextBreakdown(context);
  const compactAt = contextCompactPercent(context);
  return (
    <div data-chat-context="" className="flex flex-col gap-2 px-2 pb-2">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="text-og-fg">{percent === null ? "In use" : `${percent}% used`}</span>
        <span className="text-xs text-og-fg-muted tabular-nums">
          {formatTokens(context.usedTokens)}
          {context.windowTokens ? ` of ${formatTokens(context.windowTokens)}` : ""}
        </span>
      </div>
      {percent !== null ? (
        <div
          role="meter"
          aria-label="Context used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="relative h-1.5 overflow-hidden rounded-full bg-og-surface-2"
        >
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-og-fg-muted/60"
            style={{ width: `${percent}%` }}
          />
          {compactAt !== null ? (
            <div
              aria-hidden
              className="absolute inset-y-0 w-px bg-og-fg-subtle"
              style={{ left: `${compactAt}%` }}
            />
          ) : null}
        </div>
      ) : null}
      {parts.length > 0 ? (
        <ul aria-label="Context by part" className="flex flex-col gap-0.5 text-xs text-og-fg-muted">
          {parts.map((part) => (
            <li key={part.id} className="flex items-baseline justify-between gap-3">
              <span className="truncate">{part.label}</span>
              <span className="tabular-nums">{Math.max(1, Math.round(part.share * 100))}%</span>
            </li>
          ))}
        </ul>
      ) : null}
      {compactAt !== null ? (
        <p className="text-xs text-og-fg-subtle">Compacts automatically at {compactAt}%.</p>
      ) : null}
    </div>
  );
}

function DetailsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="px-2 pb-1.5 text-xs font-medium text-og-fg-muted">{title}</h3>
      {children}
    </section>
  );
}

function DetailsRow({ row }: { row: ChatDetailsRow }) {
  const body = (
    <>
      <span
        aria-hidden
        className="flex size-4 shrink-0 items-center justify-center text-og-fg-muted [&>svg]:size-4"
      >
        {row.icon}
      </span>
      {/* In a narrow panel the value gives way first, so "Instructions" stays whole. */}
      <span
        className={cn(
          "truncate text-left text-og-fg",
          // A row without a value keeps its chevron at the right edge, with the rest.
          row.detail ? "max-w-[70%] shrink-0 grow" : "min-w-0 flex-1",
        )}
      >
        {row.label}
      </span>
      {row.detail ? (
        <span
          className={cn(
            "min-w-0 max-w-[55%] truncate text-right text-xs",
            row.attention ? "font-medium text-og-status-waiting" : "text-og-fg-muted",
          )}
        >
          {row.detail}
        </span>
      ) : null}
      {row.onOpen ? (
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-og-fg-subtle" />
      ) : null}
    </>
  );
  const className =
    "flex min-h-9 w-full items-center gap-3 rounded-[10px] px-2 text-sm pointer-coarse:min-h-11";
  return row.onOpen ? (
    <button
      type="button"
      data-chat-details-row={row.id}
      onClick={row.onOpen}
      className={cn(
        className,
        "hover:bg-og-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40",
      )}
    >
      {body}
    </button>
  ) : (
    <div data-chat-details-row={row.id} className={className}>
      {body}
    </div>
  );
}
