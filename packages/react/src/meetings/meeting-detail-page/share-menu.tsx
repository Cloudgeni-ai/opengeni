import { CheckIcon, ChevronDownIcon, LockIcon, UsersIcon } from "lucide-react";
import { useOpenGeniText } from "../../messages/runtime";
import { Button } from "../../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import type { MeetingShareTarget } from "./dialogs";

export function ShareMenu({
  targets,
  current,
  stored,
  onChange,
}: {
  targets: readonly MeetingShareTarget[];
  /** The workspace it is shared with; null for Only me. */
  current: string | null;
  /** Only me in name only: shared where nobody else sees it, so Only me still applies. */
  stored: boolean;
  onChange: (target: MeetingShareTarget | null) => void;
}) {
  const msg = useOpenGeniText();
  const shared = targets.find((target) => target.id === current) ?? null;
  const value = shared?.name ?? msg("meetings.detailPage.onlyMe");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-w-56 rounded-[10px] pointer-coarse:h-11"
          aria-label={msg("meetings.detailPage.whoCanSeeThisValue", { value })}
        >
          {shared ? <UsersIcon aria-hidden="true" /> : <LockIcon aria-hidden="true" />}
          <span className="min-w-0 truncate">{value}</span>
          <ChevronDownIcon aria-hidden="true" className="text-og-fg-subtle" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem
          onSelect={() => {
            if (current !== null || stored) onChange(null);
          }}
        >
          <LockIcon aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{msg("meetings.detailPage.onlyMe")}</span>
          {current === null ? <CheckIcon aria-hidden="true" className="text-og-accent" /> : null}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{msg("meetings.detailPage.shareWith")}</DropdownMenuLabel>
        {targets.map((target) => (
          <DropdownMenuItem
            key={target.id}
            onSelect={() => {
              if (target.id !== current) onChange(target);
            }}
          >
            <UsersIcon aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{target.name}</span>
            {target.id === current ? (
              <CheckIcon aria-hidden="true" className="text-og-accent" />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A transcript version's model and the provider it runs on, by name. */
export type ModelAbout = {
  modelName: string;
  providerName: string;
  funding: string;
  /** The deployment offers no other model. */
  pinned: boolean;
};
