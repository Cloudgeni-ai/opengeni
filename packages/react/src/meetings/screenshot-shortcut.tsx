/**
 * The desktop app's screenshot shortcut, as meetings show it: while a meeting
 * records, a line says which keys add a screenshot of any window to it (or
 * offers to turn the shortcut on), and Meetings settings has its switch. Only
 * inside a desktop app built on the Opengeni desktop kit, on a computer where
 * the shortcut works; elsewhere nothing shows.
 */
import {
  getDesktopBridge,
  type DesktopAppShotShortcut,
  type DesktopAppShotStatus,
  type DesktopBridge,
  type DesktopPlatform,
} from "@opengeni/sdk/desktop-bridge";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { desktopShortcutLabel, modifierName } from "../components/desktop-dictation/shortcuts";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { Button } from "../ui/button";
import { SettingRow } from "../ui/setting-row";
import { Switch } from "../ui/switch";

type AppShotsBridge = NonNullable<DesktopBridge["appShots"]>;

/** "both ⌘ Command keys", or the key combination as the keyboard shows it. */
export function screenshotShortcutLabel(
  shortcut: DesktopAppShotShortcut,
  platform: DesktopPlatform,
  msg: OpenGeniText,
): string {
  return shortcut.kind === "modifierPair"
    ? msg("meetings.screenshots.bothKeys", { key: modifierName(shortcut.modifier, platform) })
    : desktopShortcutLabel(shortcut, platform);
}

/**
 * The shortcut's state in this desktop app, kept current; null outside a
 * desktop app that has it, or where it can't work (it needs macOS today).
 */
export function useScreenshotShortcut(): {
  bridge: AppShotsBridge;
  platform: DesktopPlatform;
  status: DesktopAppShotStatus;
} | null {
  const [state, setState] = useState<{
    bridge: AppShotsBridge;
    platform: DesktopPlatform;
    status: DesktopAppShotStatus;
  } | null>(null);
  useEffect(() => {
    const desktop = getDesktopBridge();
    const bridge = desktop?.capabilities.includes("appShots") ? desktop.appShots : undefined;
    if (!desktop || !bridge) return;
    let current = true;
    const read = () =>
      void bridge.status().then(
        (status) => {
          if (current)
            setState(status.supported ? { bridge, platform: desktop.platform, status } : null);
        },
        () => undefined,
      );
    read();
    const stop = bridge.onChange(read);
    return () => {
      current = false;
      stop();
    };
  }, []);
  return state;
}

/**
 * Turn the shortcut on, and ask for the screen recording permission a
 * screenshot needs when it isn't allowed yet.
 */
export async function turnOnScreenshots(bridge: AppShotsBridge, msg: OpenGeniText): Promise<void> {
  try {
    const status = await bridge.update({ enabled: true });
    const screen = status.permissions.find((permission) => permission.id === "screenRecording");
    if (screen && !screen.granted) await bridge.requestPermission("screenRecording");
  } catch {
    toast.error(msg("meetings.screenshots.couldntTurnOn"));
  }
}

/**
 * Under a recording's controls: the keys that add a screenshot of any
 * window to this meeting, or a way to turn them on.
 */
export function ScreenshotShortcutLine({ className }: { className?: string | undefined }) {
  const msg = useOpenGeniText();
  const shortcut = useScreenshotShortcut();
  const [turningOn, setTurningOn] = useState(false);
  if (!shortcut) return null;
  const { bridge, platform, status } = shortcut;
  const on = status.settings.enabled && !status.shortcutError;
  return (
    <p className={className ?? "text-xs leading-4.5 text-og-fg-muted"}>
      {on ? (
        msg("meetings.screenshots.pressToAdd", {
          shortcut: screenshotShortcutLabel(status.settings.shortcut, platform, msg),
        })
      ) : (
        <>
          {msg("meetings.screenshots.offHint")}{" "}
          <Button
            type="button"
            variant="link"
            size="xs"
            disabled={turningOn}
            className="h-auto px-0 align-baseline text-xs pointer-coarse:h-11"
            onClick={() => {
              setTurningOn(true);
              void turnOnScreenshots(bridge, msg).finally(() => setTurningOn(false));
            }}
          >
            {msg("meetings.screenshots.turnOn")}
          </Button>
        </>
      )}
    </p>
  );
}

/** Meetings settings: the shortcut on this computer, in a desktop app that has it. */
export function ScreenshotShortcutSetting() {
  const msg = useOpenGeniText();
  const shortcut = useScreenshotShortcut();
  const [saving, setSaving] = useState(false);
  if (!shortcut) return null;
  const { bridge, platform, status } = shortcut;
  const label = screenshotShortcutLabel(status.settings.shortcut, platform, msg);
  return (
    <SettingRow
      label={msg("meetings.screenshots.settingLabel")}
      description={
        status.shortcutError ?? msg("meetings.screenshots.settingDescription", { shortcut: label })
      }
      control={
        <Switch
          aria-label={msg("meetings.screenshots.settingLabel")}
          checked={status.settings.enabled}
          pending={saving}
          onCheckedChange={(enabled) => {
            setSaving(true);
            const change = enabled
              ? turnOnScreenshots(bridge, msg)
              : bridge.update({ enabled: false }).then(
                  () => undefined,
                  () => void toast.error(msg("meetings.screenshots.couldntTurnOff")),
                );
            void change.finally(() => setSaving(false));
          }}
        />
      }
    />
  );
}
