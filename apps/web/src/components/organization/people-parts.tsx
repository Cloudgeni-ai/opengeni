import { Popover as PopoverPrimitive } from "radix-ui";

import { Avatar, AvatarFallback } from "@opengeni/react/ui/avatar";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { cn } from "@opengeni/react/app/lib/utils";

import { useOrganizationDirectory, type WorkspaceRoleId } from "./organization-directory";
import {
  firstName,
  initialsOf,
  workspaceRoleLabel,
  workspaceRoleOptions,
} from "./organization-people-model";

/* Small parts shared by the People and Product users lists. */

export function PersonAvatar({
  name,
  pending = false,
  size = "default",
}: {
  name: string;
  pending?: boolean;
  size?: "default" | "lg";
}) {
  return (
    <Avatar size={size} aria-hidden="true">
      <AvatarFallback
        className={cn(
          "font-semibold",
          size === "lg" ? "text-sm" : "text-xs",
          pending
            ? "border border-dashed border-border-strong bg-transparent text-fg-subtle"
            : "bg-surface-2 text-fg-muted",
        )}
      >
        {initialsOf(name)}
      </AvatarFallback>
    </Avatar>
  );
}

/** "Design preview · Workspace admin" and a "+2" button that lists the rest. */
export function WorkspaceChips({
  name,
  grants,
  total = grants.length,
  hasPage = true,
}: {
  name: string;
  /** The grants to name; may be the first of them only. */
  grants: readonly { workspaceId: string; workspaceName: string; role: string }[];
  /** Every grant, when `grants` is a preview. */
  total?: number;
  /** Whether the owner of these grants has a page that lists them all. */
  hasPage?: boolean;
}) {
  const directory = useOrganizationDirectory();
  const roles = workspaceRoleOptions(directory.overview.value);
  const rank: Record<string, number> = { admin: 0, member: 1, custom: 2, viewer: 3 };
  const sorted = [...grants].sort((a, b) => (rank[a.role] ?? 4) - (rank[b.role] ?? 4));
  const [first] = sorted;
  const label = (role: string) => workspaceRoleLabel(roles, role as WorkspaceRoleId | "custom");
  if (!first) return <span className="text-fg-subtle">No workspaces</span>;
  const count = Math.max(total, sorted.length);
  const unnamed = count - sorted.length;
  return (
    <span className="relative z-10 flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate">
        <span className="text-fg">{first.workspaceName}</span>
        <span className="text-fg-subtle"> · {label(first.role)}</span>
      </span>
      {count > 1 ? (
        <PopoverPrimitive.Root>
          <PopoverPrimitive.Trigger asChild>
            <button
              type="button"
              aria-label={`Show all ${count} workspaces for ${name}`}
              // 22px on the row's 18px line without making it taller; touch
              // gets a larger invisible target instead of a taller chip.
              className="relative -my-0.5 inline-flex h-5.5 shrink-0 items-center rounded-full border border-border bg-surface px-1.5 text-2xs font-medium text-fg-muted tabular-nums transition-colors duration-[120ms] after:absolute after:-inset-x-1 after:-inset-y-2.5 after:content-[''] hover:border-border-strong hover:text-fg data-[state=open]:border-border-strong data-[state=open]:text-fg"
            >
              +{count - 1}
            </button>
          </PopoverPrimitive.Trigger>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content
              align="start"
              sideOffset={6}
              collisionPadding={12}
              className="z-50 w-72 rounded-[16px] border border-border bg-surface p-1.5 text-fg shadow-og-md outline-none"
            >
              <p className="px-2.5 pt-1.5 pb-1 text-xs leading-4.5 font-medium text-fg-subtle">
                {hasPage ? `${firstName(name)}'s workspaces` : "Workspaces"}
              </p>
              <ul className="flex flex-col">
                {sorted.map((grant) => (
                  <li
                    key={grant.workspaceId}
                    className="flex min-w-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2"
                  >
                    <LogoTile size="sm" name={grant.workspaceName} />
                    <span className="min-w-0 flex-1 truncate text-sm text-fg">
                      {grant.workspaceName}
                    </span>
                    <span className="shrink-0 text-xs text-fg-muted">{label(grant.role)}</span>
                  </li>
                ))}
              </ul>
              {unnamed > 0 ? (
                <p className="px-2.5 pt-1 pb-1.5 text-xs leading-4.5 text-fg-subtle">
                  And {unnamed} more.{hasPage ? " Open their page to see every workspace." : ""}
                </p>
              ) : null}
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
      ) : null}
    </span>
  );
}
