import type { ComponentProps, ReactNode } from "react";
import { ProviderTile } from "@opengeni/react/app/components/models/models-ui";
import { ListRow } from "@opengeni/react/ui/list-row";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";

/** The on/off words for an account's allocator, shared by its switch and read-only facts. */
export const ACCOUNT_ENABLED_LABELS = { on: "Enabled", off: "Disabled" } as const;

/** Whether new work may pick a subscription account. Running work is never interrupted. */
export function EnableAccountRow({
  name,
  checked,
  pending,
  disabled,
  onCheckedChange,
}: {
  name: string;
  checked: boolean;
  pending: boolean;
  disabled: boolean;
  onCheckedChange: (enabled: boolean) => void;
}) {
  return (
    <SettingRow
      label="Enable account"
      description="Allow this account to be used for new work. Turning it off won’t interrupt running work."
      control={
        <Switch
          aria-label={`Enable ${name}`}
          showStateText
          stateLabels={ACCOUNT_ENABLED_LABELS}
          checked={checked}
          pending={pending}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      }
    />
  );
}

export function SubscriptionAccountRow({
  provider,
  primary = false,
  email,
  addon,
  ...row
}: Omit<ComponentProps<typeof ListRow>, "leading" | "titleAddon"> & {
  provider: "codex" | "supergrok" | "claude_subscription" | "antigravity" | "cursor";
  primary?: boolean;
  email?: string | null;
  /** A fact worth a glance next to the title, after "Primary" (for example "Usage credits on"). */
  addon?: ReactNode;
}) {
  const identity = email && email.toLowerCase() !== String(row.title).toLowerCase() ? email : null;
  return (
    <ListRow
      {...row}
      leading={<ProviderTile provider={provider} size="lg" />}
      titleAddon={
        primary || addon ? (
          <>
            {primary ? <MetaChip variant="outline">Primary</MetaChip> : null}
            {addon}
          </>
        ) : null
      }
      meta={identity ? [...(row.meta ?? []), identity] : row.meta}
    />
  );
}

/** One account-distribution control for providers using the shared allocator. */
export function SubscriptionRotationSettingRows({
  rotationEnabled,
  pending,
  disabled,
  onChange,
  label = "When several accounts are connected",
}: {
  rotationEnabled: boolean;
  pending: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
  label?: string;
}) {
  return (
    <SettingRowGroup>
      <SettingRow
        label={label}
        description="Spread work starts new chats evenly across accounts that can serve them. Primary first starts new chats on the primary account and uses another account when it can't serve them."
        controlWidth="auto"
        control={
          <SegmentedControl<"spread" | "primary">
            size="sm"
            pending={pending}
            disabled={disabled}
            value={rotationEnabled ? "spread" : "primary"}
            onValueChange={(value) => onChange(value === "spread")}
            options={[
              { value: "spread", label: "Spread work" },
              { value: "primary", label: "Primary first" },
            ]}
          />
        }
      />
    </SettingRowGroup>
  );
}

/**
 * Splits the one account list into subscriptions and pay-as-you-go keys, so
 * gateways nobody uses never sit among (or above) the subscription pools.
 */
export function AccountGroupHeading({ children }: { children: string }) {
  return (
    <li className="col-span-full list-none px-3 pt-5 pb-1 first:pt-2">
      <h3 className="m-0 text-xs font-medium tracking-wide text-fg-muted uppercase">{children}</h3>
    </li>
  );
}
