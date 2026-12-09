import { Link } from "@tanstack/react-router";
import {
  BellIcon,
  KeyRoundIcon,
  PaletteIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from "lucide-react";
import { AppearanceSection } from "@/components/settings/appearance-section";
import { SettingsShell, type SettingsRailSection } from "@/components/settings/settings-sidebar";
import { Button } from "@opengeni/react/ui/button";
import { SectionStack } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Switch } from "@opengeni/react/ui/switch";
import { KitBlock, KitSection } from "../kit";
import { ChatFrame, kitEvent, showPart } from "./chat-shared";

/* ----------------------------------------------------------------------------
   The production Appearance section on its settings page, with a chat and
   the everyday controls under it. Every choice applies to the whole document,
   so the rest of the kit follows too.
   -------------------------------------------------------------------------- */

const row = (id: string, label: string, icon: typeof SlidersHorizontalIcon) => ({
  id,
  label,
  icon,
  link: <Link to="/dev/ui-kit" />,
});

const RAIL: SettingsRailSection[] = [
  {
    id: "account",
    label: "You",
    groups: [
      {
        items: [
          row("account:preferences", "Preferences", PaletteIcon),
          row("account:notifications", "Notifications", BellIcon),
          row("account:security", "Account & security", ShieldCheckIcon),
        ],
      },
    ],
  },
  {
    id: "workspace",
    label: "Workspace",
    groups: [
      {
        items: [
          row("workspace:general", "General", SlidersHorizontalIcon),
          row("workspace:access", "Access", UsersIcon),
          row("workspace:api-keys", "API keys", KeyRoundIcon),
        ],
      },
    ],
  },
];

const CHAT = [
  kitEvent("user.message", {
    text: "Why did last night's deploy fail? Check the staging logs.",
  }),
  kitEvent("agent.message.completed", {
    text: [
      "The deploy failed in the **database migration** step: `1713_ownerless_workspace_webhook_sources` timed out waiting for a lock.",
      "",
      "- A long-running report query held the lock for 6 minutes.",
      "- The retry succeeded at 02:14, so staging is healthy now.",
      "",
      "To avoid it next time, set a lock timeout in the migration:",
      "",
      "```sql",
      "SET LOCAL lock_timeout = '5s';",
      "ALTER TABLE webhook_sources ALTER COLUMN owner_id DROP NOT NULL;",
      "```",
      "",
      "See the [migration guide](https://docs.opengeni.ai) for the expand and contract steps.",
    ].join("\n"),
  }),
];

function Controls() {
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Button>Create schedule</Button>
        <Button variant="outline">Cancel</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <a className="og-link text-sm" href="#appearance">
          Learn more
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Switch aria-label="On" defaultChecked />
        <Switch aria-label="Off" />
        <SegmentedControl
          size="sm"
          aria-label="Filter"
          defaultValue="all"
          options={[
            { value: "all", label: "All" },
            { value: "mine", label: "Mine" },
            { value: "shared", label: "Shared" },
          ]}
        />
        <StatusBadge status="running" />
        <StatusBadge status="queued" />
        <StatusBadge status="failed" />
      </div>
    </div>
  );
}

export default function AppearancePageSection() {
  return (
    <KitSection sectionKey="page-appearance">
      {showPart("settings") ? (
        <KitBlock title="Settings > Preferences">
          <div className="h-[900px] overflow-hidden rounded-md border border-border">
            <SettingsShell
              label="Settings"
              back={{ link: <Link to="/dev/ui-kit" />, label: "Back to sessions" }}
              home={<Link to="/dev/ui-kit" />}
              sections={RAIL}
              activeId="account:preferences"
              currentPage="Preferences"
              page={{ title: "Preferences" }}
            >
              <SectionStack>
                <AppearanceSection />
              </SectionStack>
            </SettingsShell>
          </div>
        </KitBlock>
      ) : null}
      {showPart("app") ? (
        <KitBlock title="Chat and controls">
          <div className="flex flex-col gap-4">
            <ChatFrame events={CHAT} status="idle" height={520} />
            <Controls />
          </div>
        </KitBlock>
      ) : null}
    </KitSection>
  );
}
