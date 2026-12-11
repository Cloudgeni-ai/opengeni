// Shared state and small pieces for the Opengeni Console pages.
import type { ChatClient, ConsoleAuditEvent, ConsoleEndUser, ConsoleRange } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { Link } from "@tanstack/react-router";
import { LockIcon } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
  type ReactNode,
} from "react";

import { toast } from "sonner";

import { useOptionalBrowserAccounts } from "@opengeni/react/accounts";
import { useAppContext } from "@opengeni/react/app/app-context";
import { formatMoneyMicros } from "@opengeni/react/app/lib/format";
import {
  invalidateSharedQueries,
  isSharedQueryAccessRefusal,
  useSharedQuery,
  type SharedQueryKey,
} from "@opengeni/react/app/lib/shared-query";
import {
  apiErrorDetails,
  apiErrorFacts,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { LoadState, useHeldWhileLoading } from "@opengeni/react/ui/content-swap";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { consoleAccessCovers, type ConsoleAccessLevel } from "@/lib/console-access";
import { onConsoleHost } from "@/lib/console-route";
import { rememberConsoleSignedOut } from "@/lib/console-sign-in";
import { orgAgentsApi, useOrgAgentsFlag, type OrgAgentsApi } from "@/lib/organization-agents";

export type ConsoleClient = ChatClient<OpenGeniBrowserClient>;

export type ConsoleContextValue = {
  client: ConsoleClient;
  organizationId: string;
  organizationLabel: string;
  /** Keeps the organization in Console links: `search={consoleSearch}`. */
  search: { org: string };
  /** A workspace in this organization the person can open in the app, for links there. */
  appWorkspaceId: string | null;
  /**
   * What the person may do here (docs/opengeni-console.md, "Roles"): `full`
   * for owners and admins, else their Console role. The API checks every call.
   */
  access: Exclude<ConsoleAccessLevel, "none">;
};

export const ConsoleContext = createContext<ConsoleContextValue | null>(null);

/** Whether the person's Console access allows what needs `needed`. */
export function useConsoleCan(needed: Exclude<ConsoleAccessLevel, "none">): boolean {
  return consoleAccessCovers(useConsole().access, needed);
}

export function useConsole(): ConsoleContextValue {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("Console context is not ready");
  return value;
}

/** Console agents and tool servers calls for this organization. */
export function useOrgAgentsApi(): OrgAgentsApi {
  const { client, organizationId } = useConsole();
  return useMemo(() => orgAgentsApi(client, organizationId), [client, organizationId]);
}

/** Whether this organization has Console agents (the per-organization flag); null while unknown. */
export function useOrgAgentsEnabled(): boolean | null {
  const { client, organizationId } = useConsole();
  return useOrgAgentsFlag(client, organizationId);
}

/* -------------------------------------------------------------- loading */

export type ConsoleQuery<T> = {
  /** This view's data or, while it loads, the previous view's (`stale`). */
  data: T | null;
  error: unknown;
  /** True until this view's own data is known, also while `stale` data stands in. */
  loading: boolean;
  /** True while the previous view's data (another filter or period) stands in. */
  stale: boolean;
  reload: () => void;
};

/**
 * Loads once per dependency change, drops stale answers, and can reload. The
 * render that changes `deps` already reports `loading` (never the old view's
 * "loaded"), and the old data stays as `stale` until the new data arrives.
 * Uncached: for editors whose form starts from the read. Lists and panels use
 * `useConsoleRead`.
 */
export function useConsoleQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
): ConsoleQuery<T> {
  const [revision, setRevision] = useState(0);
  // One token per set of inputs, so the render that changes them already
  // knows the data it holds is for other inputs.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the caller names the inputs
  const token = useMemo(() => ({}), [...deps, revision]);
  const [state, setState] = useState<{ token: object | null; data: T | null; error: unknown }>({
    token: null,
    data: null,
    error: null,
  });
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const controller = new AbortController();
    loadRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ token, data, error: null });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ token, data: null, error });
      },
    );
    return () => controller.abort();
  }, [token]);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  const current = state.token === token;
  return {
    data: state.data,
    error: current ? state.error : null,
    loading: !current,
    stale: !current && state.data !== null,
    reload,
  };
}

function consoleReadKey(organizationId: string, name: string, parts: SharedQueryKey) {
  return ["console-read", organizationId, name, ...parts] as const;
}

// One id per API client (one per signed-in identity), so data held for one
// person is never shown, even dimmed, while another person's view loads.
const clientIds = new WeakMap<object, number>();
let nextClientId = 0;
function clientId(client: object): number {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = nextClientId += 1;
    clientIds.set(client, id);
  }
  return id;
}

export type ConsoleReadOptions = {
  /** How old cached data may be before a revisit or a return to the tab rechecks it. */
  staleTimeMs?: number;
  /**
   * The entity the read belongs to (an agent id): changing it never shows the
   * previous entity's data, not even dimmed. `parts` are views within it.
   */
  scope?: string;
};

/**
 * Whose data a Console read holds: the signed-in client, the organization,
 * the read and its entity. Data is kept across view switches only within one.
 */
function useConsoleScope(name: string, scope: string | undefined): string {
  const { client, organizationId } = useConsole();
  return `${clientId(client)}\n${organizationId}\n${name}\n${scope ?? ""}`;
}

/**
 * One cached Console read through the client's shared read layer: `name`
 * names what is read (one result shape per name) and `parts` every other
 * input of `load`, besides the organization. A revisit paints the cached data
 * at once and rechecks it quietly; mounted readers of one key share one
 * request. Switching `parts` (a filter or period) keeps the previous view's
 * data as `stale` until the new view's arrives. `reload()` rereads this
 * read's mounted views and forgets its other cached views.
 *
 * An error never shows the previous view's data, and an access refusal
 * forgets it. A failed quiet recheck keeps this view's own rows (the shared
 * layer drops them only on an access refusal) and the next recheck tries
 * again.
 */
export function useConsoleRead<T>(
  name: string,
  parts: SharedQueryKey,
  load: (signal: AbortSignal) => Promise<T>,
  options: ConsoleReadOptions = {},
): ConsoleQuery<T> {
  const { client, organizationId } = useConsole();
  const scope = useConsoleScope(name, options.scope);
  const read = useSharedQuery<T>(
    client,
    consoleReadKey(
      organizationId,
      name,
      options.scope === undefined ? parts : [options.scope, ...parts],
    ),
    load,
    options.staleTimeMs === undefined ? {} : { staleTimeMs: options.staleTimeMs },
  );
  // Each access refusal starts a new scope, so nothing held before it shows again.
  const [refusal, setRefusal] = useState<{ error: unknown; count: number }>({
    error: null,
    count: 0,
  });
  if (
    read.error !== null &&
    isSharedQueryAccessRefusal(read.error) &&
    refusal.error !== read.error
  ) {
    setRefusal({ error: read.error, count: refusal.count + 1 });
  }
  const held = useHeldWhileLoading(
    read.data ?? undefined,
    JSON.stringify(parts),
    `${scope}\n${refusal.count}`,
  );
  const reload = useCallback(
    () => void invalidateConsoleReads(client, organizationId, name),
    [client, organizationId, name],
  );
  if (read.error !== null) {
    // This view's own rows, still valid: a recheck failed, not the view.
    if (read.data !== null)
      return { data: read.data, error: null, loading: false, stale: false, reload };
    return { data: null, error: read.error, loading: false, stale: false, reload };
  }
  return {
    data: held.value ?? null,
    error: null,
    loading: read.data === null,
    stale: held.stale,
    reload,
  };
}

/**
 * After a change: rereads the named Console reads that are on screen and
 * forgets their other cached views, so no later visit shows them as they were.
 */
export function invalidateConsoleReads(
  client: object,
  organizationId: string,
  ...names: string[]
): Promise<void> {
  return Promise.all(
    names.map((name) => invalidateSharedQueries(client, consoleReadKey(organizationId, name, []))),
  ).then(() => undefined);
}

/** Every Console read that lists workspaces or counts them by kind. */
export const WORKSPACE_LIST_READS = [
  "workspaces",
  "summary",
  "team-workspace-names",
  "console-keys",
] as const;

/** `invalidateConsoleReads` for this organization's Console. */
export function useInvalidateConsoleReads(): (...names: string[]) => void {
  const { client, organizationId } = useConsole();
  return useCallback(
    (...names: string[]) => void invalidateConsoleReads(client, organizationId, ...names),
    [client, organizationId],
  );
}

export type ConsolePagedRead<P, R> = {
  /** The first page: a cached `useConsoleRead`, so a revisit paints at once. */
  first: ConsoleQuery<P>;
  /** The first page's items, then every page loaded after it. */
  items: R[];
  nextCursor: string | null;
  loadingMore: boolean;
  moreError: unknown;
  loadMore: () => Promise<void>;
};

/**
 * A paged Console list: the first page is a cached read (`useConsoleRead`).
 * Once more pages are loaded, the list stays as loaded (the first page it was
 * extended from, then its pages): a quiet recheck of the first page never
 * collapses it or shifts rows. Switching the view or `first.reload()` starts
 * over, and a load for another view is aborted and ignored.
 */
export function useConsolePagedRead<P, R>(
  name: string,
  parts: SharedQueryKey,
  load: (cursor: string | null, signal?: AbortSignal) => Promise<P>,
  page: { items: (page: P) => R[]; next: (page: P) => string | null },
  options: Pick<ConsoleReadOptions, "scope"> = {},
): ConsolePagedRead<P, R> {
  const first = useConsoleRead(name, parts, (signal) => load(null, signal), options);
  // Loaded pages belong to one client, organization, entity and view.
  const scope = useConsoleScope(name, options.scope);
  const key = `${scope}\n${JSON.stringify(parts)}`;
  const [more, setMore] = useState<{
    key: string;
    base: P;
    items: R[];
    next: string | null;
    error: unknown;
  } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  // Another view: its pages start over (adjusted while rendering).
  if (more !== null && more.key !== key) setMore(null);
  // An access refusal forgets the loaded pages and drops a page still loading,
  // so neither comes back once access returns.
  const [refused, setRefused] = useState<unknown>(null);
  if (first.error !== null && isSharedQueryAccessRefusal(first.error) && refused !== first.error) {
    setRefused(first.error);
    pending.current?.abort();
    setMore(null);
  }
  useEffect(() => () => pending.current?.abort(), [key]);
  const extra = more?.key === key && first.error === null ? more : null;
  const base = extra ? extra.base : first.stale ? null : first.data;
  const shown = extra ? extra.base : first.data;
  const items = shown ? [...page.items(shown), ...(extra?.items ?? [])] : [];
  const nextCursor = base === null ? null : extra ? extra.next : page.next(base);
  const loadingMore = loadingKey === key;
  const firstReload = first.reload;
  const reload = useCallback(() => {
    pending.current?.abort();
    setMore(null);
    firstReload();
  }, [firstReload]);

  const loadMore = async () => {
    if (base === null || !nextCursor || loadingMore) return;
    const prior = extra ?? { key, base, items: [], next: nextCursor, error: null };
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoadingKey(key);
    try {
      const response = await load(nextCursor, controller.signal);
      if (controller.signal.aborted) return;
      setMore({
        ...prior,
        items: [...prior.items, ...page.items(response)],
        next: page.next(response),
        error: null,
      });
    } catch (error) {
      if (!controller.signal.aborted) setMore({ ...prior, error });
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoadingKey(null);
      }
    }
  };

  return {
    first: { ...first, reload },
    items,
    nextCursor,
    loadingMore,
    moreError: extra?.error ?? null,
    loadMore,
  };
}

/**
 * The body a Console read fills (`LoadState`): its error, a skeleton only for
 * a slow first load, the previous view kept in place while a new filter or
 * period loads, and `empty` only once this view's data is known.
 */
export function ConsoleQueryState({
  query,
  skeleton,
  empty,
  className,
  children,
}: {
  query: ConsoleQuery<unknown>;
  skeleton: ReactNode;
  /** Set only when the data is empty (`rows.length === 0 ? <EmptyState … /> : null`). */
  empty?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
}) {
  return (
    <LoadState
      error={query.error ? <ConsoleLoadError error={query.error} onRetry={query.reload} /> : null}
      pending={query.data === null}
      stale={query.stale}
      empty={empty}
      skeleton={skeleton}
      className={className}
    >
      {children}
    </LoadState>
  );
}

/* --------------------------------------------------------------- errors */

const CONSOLE_FORBIDDEN =
  /Opengeni Console is for organization owners|Only organization owners and admins can do this in Console/iu;
const REVIEW_OFF = /Session review is off/iu;

export function isConsoleForbidden(error: unknown): boolean {
  const { status, serverMessage } = apiErrorFacts(error);
  return status === 403 && CONSOLE_FORBIDDEN.test(serverMessage ?? "");
}

export function isReviewOff(error: unknown): boolean {
  const { status, serverMessage } = apiErrorFacts(error);
  return status === 403 && REVIEW_OFF.test(serverMessage ?? "");
}

/** Signs out of every account in this browser that Console is using. */
export function useConsoleSignOut(): (() => void) | null {
  const context = useAppContext();
  const accounts = useOptionalBrowserAccounts();
  if (context.clientConfig.auth.mode !== "managedSession") return null;
  const browserAccounts = context.clientConfig.managedAuthSessionSetMode !== "legacy";
  return () => {
    // On Console's own host, the signed-out page then waits for Continue
    // instead of signing straight back in with the app's session.
    if (onConsoleHost()) rememberConsoleSignedOut();
    const done =
      browserAccounts && accounts ? accounts.logoutAll() : context.handleManagedSignOut();
    void Promise.resolve(done).catch((error: unknown) =>
      toast.error("Couldn't sign out", { description: userErrorText(error) }),
    );
  };
}

/**
 * Console is for owners, admins and members with a Console role (or this page
 * is for owners and admins): say so, with the way back to the app, or on a
 * Console host (where nothing leads into the app) Sign out.
 */
export function ConsoleForbidden({
  ownersAndAdmins = false,
  title,
}: {
  /** A page for owners and admins (the person has a Console role). */
  ownersAndAdmins?: boolean;
  /** Overrides the title for a page the person's Console role doesn't cover. */
  title?: string;
}) {
  const limited = ownersAndAdmins || title !== undefined;
  const signOut = useConsoleSignOut();
  const consoleHost = onConsoleHost();
  return (
    <EmptyState
      variant="page"
      icon={<LockIcon />}
      title={
        title ??
        (ownersAndAdmins
          ? "Only organization owners and admins can open this"
          : "Opengeni Console is for organization owners, admins and members with a Console role")
      }
      description={limited ? undefined : "Ask an owner or admin of this organization for access."}
      action={
        limited ? undefined : consoleHost ? (
          signOut ? (
            <Button variant="outline" onClick={signOut}>
              Sign out
            </Button>
          ) : undefined
        ) : (
          <Button variant="outline" asChild>
            <Link to="/">Back to Opengeni</Link>
          </Button>
        )
      }
    />
  );
}

/** A failed section: the owner/admin refusal, or what happened with Try again. */
export function ConsoleLoadError({
  error,
  onRetry,
  title = "Couldn't load this.",
}: {
  error: unknown;
  onRetry: () => void;
  title?: string;
}) {
  if (isConsoleForbidden(error)) return <ConsoleForbidden />;
  return (
    <ErrorMessage
      title={title}
      announce
      {...apiErrorDetails(error)}
      action={
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {userErrorTextWithoutReference(error)}
    </ErrorMessage>
  );
}

/* ----------------------------------------------------------- formatting */

export const CONSOLE_RANGES: readonly { value: ConsoleRange; label: string }[] = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
];

export function rangeLabel(range: ConsoleRange): string {
  return `Last ${CONSOLE_RANGES.find((each) => each.value === range)?.label ?? "30 days"}`;
}

const PERIOD_OPTIONS = CONSOLE_RANGES.map((range) => ({
  value: range.value,
  label: range.label,
}));

/** The page's period: a segmented control in the page header (one click, all options visible). */
export function RangeControl({
  value,
  onChange,
}: {
  value: ConsoleRange;
  onChange: (range: ConsoleRange) => void;
}) {
  return (
    <SegmentedControl<ConsoleRange>
      aria-label="Period"
      size="sm"
      options={PERIOD_OPTIONS}
      value={value}
      onValueChange={onChange}
    />
  );
}

/** Micro-USD as the billing pages show money: "$12.40". */
/**
 * USD micros as money. A cost under a cent reads "<$0.01" in lists and
 * tiles; `precise` (a session's own cost) shows its first significant
 * digits instead, such as "$0.0025".
 */
export function formatMicros(micros: number, options: { precise?: boolean } = {}): string {
  if (micros > 0 && micros < 10_000) {
    if (!options.precise) return `<${formatMoneyMicros(10_000, "usd")}`;
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      currencyDisplay: "narrowSymbol",
      maximumSignificantDigits: 2,
    }).format(micros / 1_000_000);
  }
  return formatMoneyMicros(micros, "usd");
}

const COUNT = new Intl.NumberFormat("en-US");
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatCount(value: number): string {
  return COUNT.format(value);
}

export function formatTokens(value: number): string {
  return value < 10_000 ? COUNT.format(value) : COMPACT.format(value);
}

/** "45 s", "2 min 14 s", "1 h 5 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

export type EndUserDisplay = {
  /** Name, else email, else the product's id, else a short form of the subject. */
  primary: string;
  /** The email under a name; null when the primary line already is the email or there is none. */
  secondary: string | null;
  /** The product's own id (else the subject): shown on hover and copied. */
  id: string;
  /** The name or email shown is what the product sent, which Opengeni doesn't verify. */
  unverified: boolean;
};

/** Hover note on a name or email the product sent. */
export const END_USER_UNVERIFIED_NOTE = "Name and email sent by your product, not verified";

function shortSubject(subjectId: string): string {
  const subject = subjectId.replace(/^(?:external_user|user):/u, "");
  return subject.length > 14 ? `${subject.slice(0, 12)}…` : subject;
}

/** How Console names an end user: name, then email, then the product's id. */
export function endUserDisplay(endUser: ConsoleEndUser | null | undefined): EndUserDisplay | null {
  if (!endUser) return null;
  const name = endUser.displayName?.trim() || null;
  const email = endUser.email?.trim() || null;
  const id = endUser.externalId ?? endUser.subjectId;
  const primary = name ?? email ?? endUser.externalId ?? shortSubject(endUser.subjectId);
  return {
    primary,
    secondary: name && email ? email : null,
    id,
    unverified: Boolean(name ?? email),
  };
}

/** One line: the end user's name, else email, else the product's id. */
export function endUserLabel(endUser: ConsoleEndUser | null | undefined): string {
  return endUserDisplay(endUser)?.primary ?? "—";
}

/** Matches a search against the end user's name, email and id (client-side lists). */
export function endUserMatches(endUser: ConsoleEndUser | null | undefined, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (!endUser) return false;
  return [endUser.displayName, endUser.email, endUser.externalId, endUser.subjectId].some(
    (value) => value?.toLowerCase().includes(needle) ?? false,
  );
}

/**
 * The end user in a table cell or detail row: name and email, wrapping
 * instead of cutting off, with the product's id on hover. `copyable` adds the
 * id with a copy button (detail pages).
 */
export function EndUserName({
  endUser,
  copyable = false,
}: {
  endUser: ConsoleEndUser | null | undefined;
  copyable?: boolean;
}) {
  const display = endUserDisplay(endUser);
  if (!display) return <span className="text-fg-subtle">—</span>;
  return (
    <span
      className="flex min-w-0 flex-col whitespace-normal"
      title={display.unverified ? `${display.id}\n${END_USER_UNVERIFIED_NOTE}` : display.id}
    >
      <span className="break-words">{display.primary}</span>
      {display.secondary ? (
        <span className="text-xs break-words text-fg-subtle">{display.secondary}</span>
      ) : null}
      {copyable ? (
        <CopyField
          value={display.id}
          label="end user ID"
          truncate="middle"
          className="text-xs text-fg-subtle"
        />
      ) : null}
    </span>
  );
}

/** A workspace name in full: wraps instead of cutting off, with the name on hover. */
export function WorkspaceName({ name }: { name: string }) {
  return (
    <span className="block whitespace-normal break-words" title={name}>
      {name}
    </span>
  );
}

/** What an audit action did; an action a newer server added reads as itself. */
export function auditActionText(action: ConsoleAuditEvent["action"]): string {
  switch (action) {
    case "session.transcript_viewed":
      return "Opened a transcript";
    case "session.metadata_viewed":
      return "Opened a session";
    case "settings.review_level_changed":
      return "Changed session review";
    case "workspace.kind_changed":
      return "Changed a workspace's kind";
    case "agent.created":
      return "Created an agent";
    case "agent.updated":
      return "Changed where an agent is available";
    case "agent.version_saved":
      return "Saved an agent version";
    case "agent.published":
      return "Published an agent";
    case "agent.archived":
      return "Archived an agent";
    case "agent.management_changed":
      return "Changed who manages an agent";
    case "agent.deployed":
      return "Deployed an agent";
    case "tool_server.created":
      return "Added a tool server";
    case "tool_server.updated":
      return "Changed a tool server";
    case "tool_server.deleted":
      return "Removed a tool server";
    case "tool_credential.written":
      return "Stored an end user's tool login";
    case "tool_credential.deleted":
      return "Removed an end user's tool login";
    case "member.console_role_changed":
      return "Changed a member's Console role";
    case "agent.sessions_viewed":
      return "Opened an agent's sessions";
    default:
      return action;
  }
}

export function ConsolePage({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-6">{children}</div>;
}
