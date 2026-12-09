import { PauseIcon, PlayIcon, UserMinusIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import type { OrganizationProductUser } from "@opengeni/react/app/types";
import { apiErrorDetails, userErrorText } from "@opengeni/react/ui/api-error";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { EmptyState, EmptyStateLink } from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Toolbar, ToolbarSearch, ToolbarSummary } from "@opengeni/react/ui/toolbar";

import { useOrganizationDirectory } from "./organization-directory";
import { joinNames } from "./organization-people-model";
import { PersonAvatar, WorkspaceChips } from "./people-parts";

/* ----------------------------------------------------------------------------
   Organization settings > Members > Product users: the end users a product
   manages through the API (`external_user:` subjects). They are not members:
   the server leaves them out of the member list, seats and pickers, and this
   list reads them page by page from their own endpoint.
   -------------------------------------------------------------------------- */

const PAGE_SIZE = 50;

const COLUMNS: RowListColumn[] = [
  { id: "source", label: "Product", width: 160, hideLabel: true },
  { id: "workspaces", label: "Workspaces", width: 256, hideLabel: true },
];

/**
 * "Ada Lovelace", or the email or product id when the product sent no name,
 * or a short form of the subject so unnamed rows still differ.
 */
export function productUserName(user: OrganizationProductUser): string {
  return (
    user.displayName ||
    user.email ||
    user.externalId ||
    `Product user ${user.subjectId.replace(/^external_user:/, "").slice(0, 8)}`
  );
}

function productUserDetail(user: OrganizationProductUser): string | undefined {
  const name = productUserName(user);
  const detail = [user.email, user.externalId].find((value) => value && value !== name);
  return detail ?? undefined;
}

type ProductUsersState = {
  users: OrganizationProductUser[];
  nextCursor: string | null;
  total: number;
  loading: boolean;
  error: unknown;
};

const INITIAL: ProductUsersState = {
  users: [],
  nextCursor: null,
  total: 0,
  loading: true,
  error: null,
};

/**
 * How many product users the organization has, or null while unknown or
 * unavailable, and a setter the list uses to keep it current.
 */
export function useProductUserCount(): [number | null, (count: number) => void] {
  const directory = useOrganizationDirectory();
  const { readProductUsers, canAdminister } = directory;
  // The last count is kept per organization and signed-in person, so coming
  // back to the list shows the tabs at once instead of inserting them later.
  const countKey = `${directory.identity.organizationId}\u0000${directory.identity.subjectId}`;
  const [count, setLocalCount] = useState<number | null>(
    () => knownProductUserCounts.get(countKey) ?? null,
  );
  const setCount = useCallback(
    (next: number) => {
      knownProductUserCounts.set(countKey, next);
      setLocalCount(next);
    },
    [countKey],
  );
  useEffect(() => {
    setLocalCount(knownProductUserCounts.get(countKey) ?? null);
    if (!canAdminister) return;
    let live = true;
    readProductUsers({ limit: 1 }).then(
      (page) => {
        if (live) setCount(page.total);
      },
      () => {
        // Older servers have no product-user list: no tab.
        if (live) setLocalCount(null);
      },
    );
    return () => {
      live = false;
    };
  }, [canAdminister, countKey, readProductUsers, setCount]);
  return [canAdminister ? count : null, setCount];
}

const knownProductUserCounts = new Map<string, number>();

/** The product's namespace, unless it is the unnamed default. */
function sourceLabel(source: string | null): string {
  return source && source !== "default" ? source : "";
}

type Confirm = { kind: "suspend" | "remove"; user: OrganizationProductUser };

export function ProductUsersList({
  query,
  onQueryChange,
  onTotal,
  onRemoved,
}: {
  /** The search box's text, kept in the address by the page. */
  query: string;
  onQueryChange: (query: string) => void;
  /** The organization's product-user count, after each unfiltered read. */
  onTotal?: (total: number) => void;
  /** A product user was removed while a search was showing. */
  onRemoved?: () => void;
}) {
  const directory = useOrganizationDirectory();
  const { readProductUsers } = directory;
  const setQuery = onQueryChange;
  const [search, setSearch] = useState(query.trim());
  const [state, setState] = useState<ProductUsersState>(INITIAL);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const request = useRef(0);

  // Wait for a pause in typing before asking the server.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(
    async (cursor?: string) => {
      const id = ++request.current;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const page = await readProductUsers({
          ...(search ? { q: search } : {}),
          ...(cursor ? { cursor } : {}),
          limit: PAGE_SIZE,
        });
        if (id !== request.current) return;
        if (!search) onTotal?.(page.total);
        setState((current) => ({
          users: cursor ? [...current.users, ...page.productUsers] : page.productUsers,
          nextCursor: page.nextCursor,
          total: page.total,
          loading: false,
          error: null,
        }));
      } catch (error) {
        if (id !== request.current) return;
        // A failed first page shows the error alone, never the last search's rows.
        setState((current) =>
          cursor ? { ...current, loading: false, error } : { ...INITIAL, loading: false, error },
        );
      }
    },
    [onTotal, readProductUsers, search],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // A changed row is updated in place, so the pages already shown stay.
  const changed = useCallback(
    (user: OrganizationProductUser, removed: boolean) => {
      const total = removed ? Math.max(0, state.total - 1) : state.total;
      setState((current) => ({
        ...current,
        users: removed
          ? current.users.filter((each) => each.id !== user.id)
          : current.users.map((each) => (each.id === user.id ? user : each)),
        total: removed ? Math.max(0, current.total - 1) : current.total,
      }));
      if (!removed) return;
      // The tab counts every product user, the summary only the matches.
      if (search) onRemoved?.();
      else onTotal?.(total);
    },
    [onRemoved, onTotal, search, state.total],
  );

  const restore = async (user: OrganizationProductUser) => {
    try {
      changed(await directory.transitionProductUser(user, "reactivate"), false);
      toast.success(`Restored ${productUserName(user)}`);
    } catch (error) {
      toast.error(userErrorText(error));
    }
  };

  const firstLoad = state.loading && state.users.length === 0 && !state.error;
  const firstPageFailed = Boolean(state.error) && state.users.length === 0;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search by name, email or product id"
          aria-label="Search product users"
          maxLength={200}
        />
      </Toolbar>
      {search && !firstLoad && !firstPageFailed ? (
        <ToolbarSummary>
          {state.total} {state.total === 1 ? "match" : "matches"}
        </ToolbarSummary>
      ) : null}
      {firstPageFailed ? (
        <ErrorMessage
          variant="inline"
          title="Couldn't load the product users."
          action={<RowButton onClick={() => void load()}>Try again</RowButton>}
          {...apiErrorDetails(state.error)}
        >
          {userErrorText(state.error)}
        </ErrorMessage>
      ) : firstLoad ? (
        <RowList columns={COLUMNS} label="Product users" busy flush>
          <ListRowSkeleton count={4} />
        </RowList>
      ) : state.users.length === 0 ? (
        <EmptyState
          variant="inline"
          title={search ? `No product users match "${search}".` : "No product users."}
          action={
            search ? (
              <EmptyStateLink onClick={() => setQuery("")}>Clear search</EmptyStateLink>
            ) : undefined
          }
        />
      ) : (
        <RowList columns={COLUMNS} label="Product users" nameLabel="Product user" flush>
          {state.users.map((user) => {
            const name = productUserName(user);
            return (
              <ListRow
                key={user.id}
                leading={<PersonAvatar name={name} />}
                title={name}
                description={productUserDetail(user)}
                status={
                  user.status === "suspended" ? (
                    <StatusBadge variant="dot" status="suspended">
                      Suspended
                    </StatusBadge>
                  ) : undefined
                }
                cells={{
                  source: (
                    <span className="truncate text-fg-muted">{sourceLabel(user.source)}</span>
                  ),
                  workspaces: (
                    <WorkspaceChips
                      name={name}
                      grants={user.sharedWorkspaceAccess}
                      total={user.sharedWorkspaceCount}
                      hasPage={false}
                    />
                  ),
                }}
                menuLabel={`Actions for ${name}`}
                menu={
                  <>
                    {user.status === "suspended" ? (
                      <DropdownMenuItem onSelect={() => void restore(user)}>
                        <PlayIcon />
                        Restore access
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem onSelect={() => setConfirm({ kind: "suspend", user })}>
                        <PauseIcon />
                        Suspend…
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => setConfirm({ kind: "remove", user })}
                    >
                      <UserMinusIcon />
                      Remove…
                    </DropdownMenuItem>
                  </>
                }
              />
            );
          })}
        </RowList>
      )}
      {state.error && !firstPageFailed ? (
        <ErrorMessage
          variant="inline"
          title="Couldn't load more product users."
          action={
            <RowButton onClick={() => void load(state.nextCursor ?? undefined)}>
              Try again
            </RowButton>
          }
          {...apiErrorDetails(state.error)}
        >
          {userErrorText(state.error)}
        </ErrorMessage>
      ) : state.nextCursor ? (
        <div>
          <RowButton
            disabled={state.loading}
            onClick={() => void load(state.nextCursor ?? undefined)}
          >
            Show more
          </RowButton>
        </div>
      ) : null}
      {!firstLoad && state.users.length > 0 ? (
        <p className="text-xs leading-4.5 text-fg-subtle">Product users don't use seats.</p>
      ) : null}
      <ProductUserConfirm confirm={confirm} onClose={() => setConfirm(null)} onDone={changed} />
    </div>
  );
}

function ProductUserConfirm({
  confirm,
  onClose,
  onDone,
}: {
  confirm: Confirm | null;
  onClose: () => void;
  onDone: (user: OrganizationProductUser, removed: boolean) => void;
}) {
  const directory = useOrganizationDirectory();
  if (!confirm) return null;
  const { user } = confirm;
  const name = productUserName(user);
  const previewed = user.sharedWorkspaceAccess.map((access) => access.workspaceName);
  const unnamed = Math.max(user.sharedWorkspaceCount, previewed.length) - previewed.length;
  const names = unnamed > 0 ? [...previewed, `${unnamed} more`] : previewed;
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  if (confirm.kind === "suspend") {
    return (
      <DestructiveConfirm
        open
        onOpenChange={onOpenChange}
        title={`Suspend ${name}?`}
        consequences={[
          "Your product can't act as them until you restore their access.",
          names.length > 0
            ? `Their access to ${joinNames(names)} is removed. After you restore them, your product can give it back.`
            : "They have no shared workspaces right now.",
          "Their unfinished work is stopped.",
          "Schedules they own stop running and pause themselves.",
        ]}
        confirmLabel="Suspend"
        pendingLabel="Suspending…"
        onConfirm={async () => {
          onDone(await directory.transitionProductUser(user, "suspend"), false);
          toast.success(`Suspended ${name}`);
        }}
      />
    );
  }
  return (
    <DestructiveConfirm
      open
      onOpenChange={onOpenChange}
      variant="type-to-confirm"
      confirmText={name}
      confirmPlaceholder="Type the name"
      title={`Remove ${name}?`}
      consequences={[
        names.length > 0
          ? `They lose access to ${joinNames(names)} right away.`
          : "They lose access right away.",
        "Their unfinished work is stopped.",
        "Schedules they own stop running for good.",
        "Their saved tool sign-ins, and the name and email your product sent, are deleted.",
        "Your product can't use this user's id again.",
      ]}
      confirmLabel="Remove"
      pendingLabel="Removing…"
      onConfirm={async () => {
        onDone(await directory.transitionProductUser(user, "offboard"), true);
        toast.success(`Removed ${name}`);
      }}
    />
  );
}
