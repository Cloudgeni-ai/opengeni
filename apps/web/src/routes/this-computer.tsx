// Settings > You > This computer: what agents and the app may do on the
// computer the desktop app runs on, for the person using it. Only inside the
// desktop app; elsewhere it says where to find it. Dictation opens as its own
// page (`?view=dictation`); the older Computer use address redirects here.
import { useLocation, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { MonitorIcon } from "lucide-react";

import { AppShotsSettings } from "@/components/desktop/app-shots-settings";
import { useDictationHome, useDictationWorkspaces } from "@/components/desktop/dictation-workspace";
import { ThisComputerPermissions } from "@/components/desktop/this-computer-permissions";
import {
  connectCalendarPath,
  ThisComputerAgentSettings,
  ThisComputerMicrophoneSettings,
} from "@/components/desktop/this-computer-settings";
import { thisComputerSettingsAvailable } from "@/lib/this-computer-page";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  DesktopDictationSettings,
  useDesktopDictation,
  type DictationModelChoice,
} from "@opengeni/react/desktop-dictation";
import { BackLink } from "@opengeni/react/ui/detail-page";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import { Notice } from "@opengeni/react/ui/notice";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { SettingNavRow } from "@opengeni/react/ui/setting-row";
import { useEffect, useRef, useState } from "react";

export function ThisComputerRoute() {
  const navigate = useNavigate();
  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const { view } = useSearch({ strict: false }) as { view?: string };
  const available = thisComputerSettingsAvailable();
  if (available && view === "dictation" && workspaceId) {
    return (
      <ContentPage width="standard">
        <BackLink
          back={{
            label: "This computer",
            onClick: () =>
              void navigate({
                to: "/workspaces/$workspaceId/this-computer",
                params: { workspaceId },
              }),
          }}
        />
        <div className="pt-2">
          <DictationSettings />
        </div>
      </ContentPage>
    );
  }
  return (
    <ContentPage width="standard">
      <PageHeader
        icon={<MonitorIcon className="size-4" />}
        title="This computer"
        description="What agents and the app may do on this computer. Only for you, on this computer."
      />
      <div className="flex flex-col gap-6 pt-6">
        {available ? (
          <>
            <ThisComputerAgentSettings title="Agents on this computer" />
            <AppShotsSettings
              title="Shortcuts"
              description="Work with any app from the keyboard. Nothing is sent until you send it."
              extraRows={workspaceId ? <DictationRow workspaceId={workspaceId} /> : null}
            />
            <ThisComputerMicrophoneSettings
              onConnectCalendar={
                workspaceId
                  ? () => void navigate({ href: connectCalendarPath(workspaceId) })
                  : undefined
              }
            />
            <ThisComputerPermissions />
          </>
        ) : (
          <Notice tone="muted">These settings are in the Opengeni desktop app.</Notice>
        )}
      </div>
    </ContentPage>
  );
}

/** Dictation's row in Shortcuts: whether it is on, opening its own page. */
function DictationRow({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const { status } = useDesktopDictation();
  if (!status) return null;
  return (
    <SettingNavRow
      label="Dictation"
      description="Press a shortcut in any app and speak. The text is typed where your cursor is."
      value={status.settings.enabled ? "On" : "Off"}
      onOpen={() =>
        void navigate({
          to: "/workspaces/$workspaceId/this-computer",
          params: { workspaceId },
          search: { view: "dictation" },
        })
      }
    />
  );
}

/**
 * Dictation's settings, with the workspace dictations go to and, for each
 * shortcut, that workspace's voice input models. Open settings on a failed
 * dictation comes here (`?view=dictation`).
 */
function DictationSettings() {
  const { client } = useAppContext();
  const { status } = useDesktopDictation();
  const workspaces = useDictationWorkspaces();
  const workspaceId = useDictationHome(status, workspaces)?.workspaceId ?? null;
  const hash = useLocation({ select: (location) => location.hash });
  const anchor = useRef<HTMLDivElement>(null);
  const shown = status !== null;
  useEffect(() => {
    if (hash === "dictation" && shown) anchor.current?.scrollIntoView({ block: "start" });
  }, [hash, shown]);
  const [models, setModels] = useState<{
    workspaceId: string;
    models: readonly DictationModelChoice[];
  } | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    let live = true;
    void client.getClientConfig({ workspaceId }).then(
      (config) => {
        if (live) setModels({ workspaceId, models: config.voiceInput?.models ?? [] });
      },
      // Unread, the rows offer the workspace's default model rather than wait.
      () => {
        if (live) setModels({ workspaceId, models: [] });
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const current = models?.workspaceId === workspaceId ? models.models : undefined;
  return (
    <div id="dictation" ref={anchor} className="scroll-mt-6">
      <DesktopDictationSettings
        workspaces={workspaces}
        models={current}
        modelsLoading={workspaceId !== null && current === undefined}
        permissionsListedElsewhere
      />
    </div>
  );
}
