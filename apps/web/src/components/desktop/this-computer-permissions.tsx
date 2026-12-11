// This computer's permissions list: each system permission the app asks for,
// once, with what uses it and whether it is allowed. The features above it
// (Computer use, App-shots, Dictation, the microphone) show a permission only
// while it is missing, as an Allow on that feature; granted, it is only here.
import type { DesktopSystemPermission } from "@opengeni/sdk/desktop-bridge";
import { CheckIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@opengeni/react/ui/button";
import { Section } from "@opengeni/react/ui/section";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { useDesktopThisComputer } from "@opengeni/react/app/components/desktop/this-computer";
import { desktopBridge, desktopCapability } from "@opengeni/react/app/lib/desktop";
import { useDesktopDictation } from "@opengeni/react/desktop-dictation";

export type SystemPermissionId =
  | "screenRecording"
  | "accessibility"
  | "inputMonitoring"
  | "microphone";

/** One feature's answer about one permission, and how that feature asks for it. */
export interface PermissionReport {
  id: SystemPermissionId;
  /** The feature, as the list names it: "computer use". */
  usedBy: string;
  granted: boolean;
  request: () => void;
}

export interface PermissionListRow {
  id: SystemPermissionId;
  label: string;
  /** "For computer use and App-shots." */
  description: string;
  granted: boolean;
  /** Asks the first feature still missing it. */
  request: () => void;
}

const LABELS: Record<SystemPermissionId, string> = {
  screenRecording: "Screen Recording",
  accessibility: "Accessibility",
  inputMonitoring: "Input Monitoring",
  microphone: "Microphone",
};

const ORDER: readonly SystemPermissionId[] = [
  "screenRecording",
  "accessibility",
  "inputMonitoring",
  "microphone",
];

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * One row per permission, however many features report it. Allowed only when
 * every feature that reports it says so.
 */
export function permissionListRows(reports: readonly PermissionReport[]): PermissionListRow[] {
  return ORDER.flatMap((id) => {
    const mine = reports.filter((report) => report.id === id);
    if (mine.length === 0) return [];
    const usedBy = [...new Set(mine.map((report) => report.usedBy))];
    const missing = mine.find((report) => !report.granted);
    return [
      {
        id,
        label: LABELS[id],
        description: `For ${joinNames(usedBy)}.`,
        granted: !missing,
        request: (missing ?? mine[0]!).request,
      },
    ];
  });
}

function microphoneReport(
  permission: DesktopSystemPermission | undefined,
  request: () => void,
): PermissionReport[] {
  if (!permission || permission === "unknown") return [];
  return [
    {
      id: "microphone",
      usedBy: "dictation, voice chats and meetings",
      granted: permission === "granted",
      request,
    },
  ];
}

/** The macOS permissions section of This computer. */
export function ThisComputerPermissions({ className }: { className?: string }) {
  const desktop = useDesktopThisComputer();
  const dictation = useDesktopDictation();
  const appShots = desktopCapability("appShots")?.appShots ?? null;
  const capabilities = desktopCapability("computerCapabilities")?.computerCapabilities ?? null;
  const [appShotPermissions, setAppShotPermissions] = useState<
    { id: "screenRecording" | "accessibility"; granted: boolean }[]
  >([]);
  const [microphone, setMicrophone] = useState<DesktopSystemPermission | undefined>(undefined);

  const refresh = useCallback(() => {
    void appShots
      ?.status()
      .then((status) => setAppShotPermissions(status.supported ? status.permissions : []))
      .catch(() => undefined);
    void capabilities
      ?.status()
      .then((status) => setMicrophone(status.microphone))
      .catch(() => undefined);
  }, [appShots, capabilities]);

  useEffect(() => {
    refresh();
    // Permissions are granted in System Settings, outside the app.
    window.addEventListener("focus", refresh);
    const offShots = appShots?.onChange(refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      offShots?.();
    };
  }, [appShots, refresh]);

  if ((desktopBridge?.platform ?? "macos") !== "macos") return null;
  const computer = desktop?.computer ?? null;
  const computerPermissions =
    computer?.status?.state === "connected" ? (computer.status.permissions ?? []) : [];
  const reports: PermissionReport[] = [
    ...computerPermissions.flatMap((permission): PermissionReport[] =>
      permission.id === "files"
        ? []
        : [
            {
              id: permission.id,
              usedBy: "computer use",
              granted: permission.granted,
              request: () => void computer?.requestPermission(permission.id),
            },
          ],
    ),
    ...appShotPermissions.map(
      (permission): PermissionReport => ({
        id: permission.id,
        usedBy: "App-shots",
        granted: permission.granted,
        request: () => void appShots?.requestPermission(permission.id).catch(() => undefined),
      }),
    ),
    ...(dictation.status?.permissions ?? []).flatMap((permission): PermissionReport[] =>
      permission.id === "accessibility"
        ? [
            {
              id: "accessibility",
              usedBy: "dictation",
              granted: permission.granted,
              request: () => dictation.requestPermission("accessibility"),
            },
          ]
        : [],
    ),
    ...microphoneReport(
      microphone,
      () =>
        void capabilities
          ?.requestMicrophone()
          .then(refresh)
          .catch(() => undefined),
    ),
  ];
  const rows = permissionListRows(reports);
  if (rows.length === 0) return null;
  return (
    <Section
      variant="group"
      title="macOS permissions"
      description="What this app may use on this Mac, allowed in System Settings."
      className={className}
    >
      {rows.map((row) => (
        <SettingRow
          key={row.id}
          label={row.label}
          description={row.description}
          control={
            row.granted ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-fg-muted">
                <CheckIcon className="size-4 text-status-success" aria-hidden />
                Allowed
              </span>
            ) : (
              <Button size="sm" variant="outline" onClick={row.request}>
                Allow
              </Button>
            )
          }
        />
      ))}
    </Section>
  );
}
