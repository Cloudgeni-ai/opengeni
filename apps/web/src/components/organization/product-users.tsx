import { PauseIcon, PlayIcon, UserMinusIcon, WalletIcon } from "lucide-react";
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
import { useOrganizationRoutes, type OrganizationNavigation } from "./organization-nav";
import { joinNames } from "./organization-people-model";
import { PersonAvatar, WorkspaceChips } from "./people-parts";

/* ----------------------------------------------------------------------------
   Organization settings > People > Product users: the end users a product
   manages through the API (`external_user:` subjects). They are not members:
   the server leaves them out of the member list, seats and pickers, and this
   list reads them page by page from their own endpoint.
   -------------------------------------------------------------------------- */

const PAGE_SIZE = 50;

const COLUMNS: RowListColumn[] = [
  { id: "source", label: "Product", width: 160, hideLabel: true },
  { id: "workspaces", label: "Workspaces", width: 256, hideLabel: true },
];

/** "Ada Lovelace", or the email or product id when the product sent no name. */
export function productUserName(user: OrganizationProductUser): string {
  return user.displayName || user.email || user.externalId || "Product user";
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

/** How many product users the organization has, or null while unknown or unavailable. */
export function useProductUserCount(): number | null {
  const directory = useOrganizationDirectory();
  const { readProductUsers, canAdminister } = directory;
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!canAdminister) return;
    let live = true;
    readProductUsers({ limit: 1 }).then(
      (page) => {
        if (live) setCount(page.total);
      },
      () => {
        // Older servers have no product-user list: no tab.
        if (live) setCount(null);
      },
    );
    return () => {
      live = false;
    };
  }, [canAdminister, readProductUsers]);
  return count;
}

type Confirm = { kind: "suspend" | "remove"; user: OrganizationProductUser };

export function ProductUsersList({ nav }: { nav: OrganizationNavigation }) {
  const directory = useOrganizationDirectory();
  const routes = useOrganizationRoutes();
  const { readProductUsers } = directory;
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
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
        setState((current) => ({
          users: cursor ? [...current.users, ...page.productUsers] : page.productUsers,
          nextCursor: page.nextCursor,
          total: page.total,
          loading: false,
          error: null,
        }));
      } catch (error) {
        if (id !== request.current) return;
        setState((current) => ({ ...current, loading: false, error }));
      }
    },
    [readProductUsers, search],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const transition = async (user: OrganizationProductUser, action: "reactivate") => {
    try {
      await directory.transitionProductUser(user, action);
      toast.success(`Restored ${productUserName(user)}`);
    } catch (error) {
      toast.error(userErrorText(error));
    }
    await load();
  };

  const firstLoad = state.loading && state.users.length === 0 && !state.error;
  if (state.error && state.users.length === 0) {
    return (
      <ErrorMessage
        variant="inline"
        title="Couldn't load the product users."
        action={<RowButton onClick={() => void load()}>Try again</RowButton>}
        {...apiErrorDetails(state.error)}
      >
        {userErrorText(state.error)}
      </ErrorMessage>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search by name, email or product id"
          aria-label="Search product users"
        />
      </Toolbar>
      {search && !firstLoad ? (
        <ToolbarSummary>
          {state.total} {state.total === 1 ? "match" : "matches"}
        </ToolbarSummary>
      ) : null}
      {firstLoad ? (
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
            const first = user.sharedWorkspaceAccess[0]?.workspaceId;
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
                  source: <span className="truncate text-fg-muted">{user.source ?? "—"}</span>,
                  workspaces: (
                    <WorkspaceChips
                      name={name}
                      grants={user.sharedWorkspaceAccess}
                      total={user.sharedWorkspaceCount}
                    />
                  ),
                }}
                {...(first ? { onOpen: () => nav.openWorkspace(first) } : {})}
                menuLabel={`Actions for ${name}`}
                menu={
                  <>
                    {routes && first ? (
                      <>
                        <DropdownMenuItem onSelect={() => routes.openBudget(first)}>
                          <WalletIcon />
                          Usage
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    ) : null}
                    {user.status === "suspended" ? (
                      <DropdownMenuItem onSelect={() => void transition(user, "reactivate")}>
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
      {state.nextCursor ? (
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
        <p className="text-xs leading-4.5 text-fg-subtle">
          Managed by your products through the API. They don't use seats.
        </p>
      ) : null}
      <ProductUserConfirm
        confirm={confirm}
        onClose={() => setConfirm(null)}
        onDone={() => void load()}
      />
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
  onDone: () => void;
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
          "Your product can't start sessions for them until you restore their access.",
          names.length > 0
            ? `Their access to ${joinNames(names)} is removed. Restoring doesn't bring it back.`
            : "They have no workspaces right now.",
          "Their unfinished work is stopped.",
        ]}
        confirmLabel="Suspend"
        pendingLabel="Suspending…"
        onConfirm={async () => {
          await directory.transitionProductUser(user, "suspend");
          toast.success(`Suspended ${name}`);
          onDone();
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
        "Their unfinished work is stopped. Their data is kept for as long as your retention policy says.",
        "This can't be undone.",
      ]}
      confirmLabel="Remove"
      pendingLabel="Removing…"
      onConfirm={async () => {
        await directory.transitionProductUser(user, "offboard");
        toast.success(`Removed ${name}`);
        onDone();
      }}
    />
  );
}
