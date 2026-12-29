// The web app's own apps, first on the Apps page: Meetings. It is an app here
// rather than a line of its own in the sidebar; a person who uses it every
// day puts it back in their sidebar with the switch (`useNavEntryPin`).
import { useNavigate } from "@tanstack/react-router";
import { AudioLinesIcon } from "lucide-react";
import { useId } from "react";

import { CapabilityCatalogRow } from "@opengeni/react/connect";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { Switch } from "@opengeni/react/ui/switch";
import { useNavEntryPin } from "@/components/rail/pin-nav-entry";

const MEETINGS = {
  name: "Meetings",
  description: "Record meetings and read who said what",
};

/** Whether the built-in Meetings app matches the Apps page's search text. */
export function meetingsMatches(query: string): boolean {
  const words = query.trim().toLowerCase();
  if (!words) return true;
  return `${MEETINGS.name} ${MEETINGS.description} recording transcript`
    .toLowerCase()
    .includes(words);
}

export function BuiltInApps({ workspaceId, query }: { workspaceId: string; query: string }) {
  // The simplified interface leaves Meetings out of its navigation altogether.
  const { simplified } = useSimplifiedInterface();
  if (simplified || !meetingsMatches(query)) return null;
  return <MeetingsApp workspaceId={workspaceId} />;
}

function MeetingsApp({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const pin = useNavEntryPin(workspaceId, "meetings");
  const switchId = useId();
  return (
    <DetailSection
      title="Built in"
      className="py-0"
      action={
        pin.available ? (
          <span className="flex items-center gap-2 text-sm text-fg-label">
            <label htmlFor={switchId}>Show Meetings in the sidebar</label>
            <Switch
              id={switchId}
              size="sm"
              checked={pin.pinned}
              disabled={pin.saving}
              onCheckedChange={pin.setPinned}
            />
          </span>
        ) : undefined
      }
    >
      <div className="og-connection-catalog" data-columns="2" data-built-in-apps="">
        <CapabilityCatalogRow
          data-built-in-app="meetings"
          name={MEETINGS.name}
          icon={<AudioLinesIcon aria-hidden="true" />}
          status="added"
          hideIndicator
          statusLine={MEETINGS.description}
          title={MEETINGS.description}
          onOpen={() =>
            void navigate({ to: "/workspaces/$workspaceId/meetings", params: { workspaceId } })
          }
        />
      </div>
    </DetailSection>
  );
}
