/**
 * Adding an image while recording, in a desktop app with the Opengeni screen
 * picker (the Opengeni desktop shell, or any Electron app that exposes
 * `@opengeni/desktop/preload/screen-picker`): "Add image" opens a list of the windows and screens on this
 * computer, each with a small picture, and clicking one adds a screenshot of
 * it to the meeting at that moment. The app's own window stays where it is,
 * so a window behind it can be picked too, and a file can still be chosen
 * instead. Outside such an app, "Add image" chooses a file as before.
 */
import {
  getDesktopBridge,
  getDesktopScreenPicker,
  type DesktopBridge,
  type DesktopScreenPicker,
  type DesktopScreenSource,
} from "@opengeni/sdk/desktop-bridge";
import { AppWindowIcon, LoaderCircleIcon, MonitorIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useOpenGeniText } from "../messages/runtime";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { cn } from "../lib/cn";
import { meetingImageContext } from "./meeting-image-context";
import type { MeetingImageAdder } from "./meeting-images";
import { MeetingsOverlayScope } from "./overlay-scope";

type AppShotsBridge = DesktopBridge["appShots"];
type PickerBridge = { picker: DesktopScreenPicker; appShots: AppShotsBridge };

/** One kind's list; null while it loads. */
type Listing = DesktopScreenSource[] | null;

type PickerState =
  | { kind: "listing"; screens: Listing; windows: Listing }
  | { kind: "permission" }
  | { kind: "error" };

const LOADING: PickerState = { kind: "listing", screens: null, windows: null };

/** The desktop app's screen picker; null outside a desktop app that has one. */
function screenPickerBridge(): PickerBridge | null {
  const desktop = getDesktopBridge();
  const picker = getDesktopScreenPicker(desktop);
  return picker ? { picker, appShots: desktop?.appShots } : null;
}

/** Ask for Screen Recording: the picker's own call, or the app-shots' in older apps. */
function permissionRequest(bridge: PickerBridge): (() => Promise<void>) | null {
  const { picker, appShots } = bridge;
  if (picker.requestPermission) return () => picker.requestPermission!();
  return appShots ? () => appShots.requestPermission("screenRecording") : null;
}

/**
 * "Add image" while recording: in a desktop app with a screen picker,
 * `open` shows it; elsewhere it is null and the caller chooses a file.
 * Render `dialog` once. The screenshot goes to the moment `position` gives
 * when a window or screen is clicked.
 */
export function useMeetingScreenPicker(
  adder: MeetingImageAdder | null,
  position: () => number,
  chooseFile: () => void,
): { open: () => void; dialog: ReactNode } | null {
  const [bridge] = useState(screenPickerBridge);
  const [open, setOpen] = useState(false);
  if (!bridge || !adder) return null;
  return {
    open: () => setOpen(true),
    dialog: (
      <MeetingScreenPickerDialog
        open={open}
        onOpenChange={setOpen}
        bridge={bridge}
        adder={adder}
        position={position}
        chooseFile={chooseFile}
      />
    ),
  };
}

export function MeetingScreenPickerDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: PickerBridge;
  adder: MeetingImageAdder;
  position: () => number;
  chooseFile: () => void;
}) {
  return (
    <MeetingsOverlayScope>
      <Dialog open={props.open} onOpenChange={props.onOpenChange}>
        {props.open ? <PickerContent {...props} /> : null}
      </Dialog>
    </MeetingsOverlayScope>
  );
}

function PickerContent({
  onOpenChange,
  bridge,
  adder,
  position,
  chooseFile,
}: {
  onOpenChange: (open: boolean) => void;
  bridge: PickerBridge;
  adder: MeetingImageAdder;
  position: () => number;
  chooseFile: () => void;
}) {
  const msg = useOpenGeniText();
  const allow = permissionRequest(bridge);
  const [state, setState] = useState<PickerState>(LOADING);
  const [taking, setTaking] = useState<string | null>(null);
  const live = useRef(true);
  const generation = useRef(0);
  // The screens come at once and the windows take a second or two, so each
  // kind is asked for on its own and shown as it comes. A list on screen
  // stays until its new one comes.
  const load = useCallback(() => {
    generation.current += 1;
    const current = generation.current;
    let failed = false;
    const settle = (next: PickerState | ((previous: PickerState) => PickerState)) => {
      if (!live.current || current !== generation.current || failed) return;
      if (typeof next !== "function" && next.kind !== "listing") failed = true;
      setState(next);
    };
    for (const kind of ["screen", "window"] as const) {
      void bridge.picker.sources(kind).then(
        (result) => {
          if (!result.ok) {
            settle(result.code === "permission" ? { kind: "permission" } : { kind: "error" });
            return;
          }
          const sources = result.sources.filter((source) => source.kind === kind);
          settle((previous) => {
            const base = previous.kind === "listing" ? previous : LOADING;
            return kind === "screen"
              ? { ...base, screens: sources }
              : { ...base, windows: sources };
          });
        },
        () => settle({ kind: "error" }),
      );
    }
  }, [bridge]);
  useEffect(() => {
    live.current = true;
    load();
    // Allowing Screen Recording in System Settings lists them at once.
    const stop = bridge.picker.onChange
      ? bridge.picker.onChange(load)
      : bridge.appShots?.onChange(load);
    return () => {
      live.current = false;
      stop?.();
    };
  }, [bridge, load]);

  const take = async (source: DesktopScreenSource) => {
    if (taking) return;
    // The moment of the click, not of the upload.
    const at = position();
    setTaking(source.id);
    const result = await bridge.picker.capture(source.id).catch(() => null);
    if (!live.current) return;
    setTaking(null);
    if (!result?.ok) {
      if (result?.code === "permission") {
        setState({ kind: "permission" });
        return;
      }
      toast.error(
        result?.code === "no_window"
          ? msg("meetings.screenPicker.gone")
          : msg("meetings.screenshots.couldntCapture"),
      );
      load();
      return;
    }
    const { shot } = result;
    adder.addFiles([new Blob([new Uint8Array(shot.image)], { type: shot.mimeType })], at, {
      source: "screenshot",
      context: meetingImageContext(shot),
    });
    onOpenChange(false);
  };

  return (
    <DialogContent className="gap-5 sm:max-w-3xl" data-meeting-screen-picker="">
      <DialogHeader>
        <DialogTitle>{msg("meetings.screenPicker.title")}</DialogTitle>
        <DialogDescription>{msg("meetings.screenPicker.description")}</DialogDescription>
      </DialogHeader>
      <div className="-mx-1 max-h-[min(60vh,36rem)] overflow-y-auto px-1">
        {state.kind === "permission" ? (
          <div className="grid justify-items-start gap-3 rounded-[12px] border border-og-border bg-og-surface-2 p-4">
            <p className="text-sm text-og-fg">
              {msg("meetings.screenPicker.allowScreenRecording")}
            </p>
            {allow ? (
              <Button
                type="button"
                size="sm"
                onClick={() => void allow().then(load, () => undefined)}
              >
                {msg("meetings.screenshots.allow")}
              </Button>
            ) : null}
          </div>
        ) : state.kind === "error" ? (
          <div className="grid justify-items-start gap-3 rounded-[12px] border border-og-border bg-og-surface-2 p-4">
            <p className="text-sm text-og-fg">{msg("meetings.screenPicker.couldntList")}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setState(LOADING);
                load();
              }}
            >
              {msg("meetings.screenPicker.tryAgain")}
            </Button>
          </div>
        ) : (
          <div className="grid gap-5">
            {state.screens === null || state.screens.length > 0 ? (
              <SourceSection
                heading={msg("meetings.screenPicker.screens")}
                empty={null}
                sources={state.screens}
                placeholders={1}
                taking={taking}
                onTake={(source) => void take(source)}
              />
            ) : null}
            <SourceSection
              heading={msg("meetings.screenPicker.windows")}
              empty={msg("meetings.screenPicker.noWindows")}
              sources={state.windows}
              placeholders={6}
              taking={taking}
              onTake={(source) => void take(source)}
            />
          </div>
        )}
      </div>
      <DialogFooter className="sm:justify-between">
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            onOpenChange(false);
            chooseFile();
          }}
        >
          {msg("meetings.screenPicker.chooseFile")}
        </Button>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          {msg("meetings.screenPicker.cancel")}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function SourceSection({
  heading,
  empty,
  sources,
  placeholders,
  taking,
  onTake,
}: {
  heading: string;
  empty: string | null;
  /** Null while it loads. */
  sources: DesktopScreenSource[] | null;
  /** How many tiles to hold while it loads. */
  placeholders: number;
  taking: string | null;
  onTake: (source: DesktopScreenSource) => void;
}) {
  const msg = useOpenGeniText();
  return (
    <section className="grid gap-2.5">
      <h3 className="text-xs font-medium text-og-fg-muted">{heading}</h3>
      {sources === null ? (
        <div
          role="status"
          aria-label={msg("meetings.screenPicker.loading")}
          className="grid grid-cols-2 gap-3 sm:grid-cols-3"
        >
          {Array.from({ length: placeholders }, (_, index) => (
            <div key={index} className="grid gap-1.5 p-1.5">
              <Skeleton className="aspect-[16/10] w-full rounded-[8px]" />
              <Skeleton className="h-4 w-3/4" />
            </div>
          ))}
        </div>
      ) : sources.length === 0 && empty ? (
        <p className="text-sm text-og-fg-muted">{empty}</p>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {sources.map((source) => {
            const label =
              source.app && source.name
                ? `${source.app}: ${source.name}`
                : source.app || source.name;
            const busy = taking === source.id;
            return (
              <li key={source.id} className="min-w-0">
                <button
                  type="button"
                  disabled={taking !== null}
                  aria-busy={busy || undefined}
                  aria-label={msg("meetings.screenPicker.addScreenshotOf", { name: label })}
                  onClick={() => onTake(source)}
                  className={cn(
                    "group/source grid w-full min-w-0 gap-1.5 rounded-[12px] p-1.5 text-left transition-colors duration-[120ms]",
                    "hover:bg-og-surface-2 focus-visible:ring-2 focus-visible:ring-og-accent focus-visible:outline-hidden",
                    "disabled:cursor-default",
                    taking !== null && !busy && "opacity-50",
                  )}
                >
                  <span className="relative grid aspect-[16/10] w-full place-items-center overflow-hidden rounded-[8px] border border-og-border bg-og-surface-2">
                    {source.thumbnail ? (
                      <img
                        src={source.thumbnail}
                        alt=""
                        draggable={false}
                        className="max-h-full max-w-full object-contain"
                      />
                    ) : source.appIcon ? (
                      <img src={source.appIcon} alt="" draggable={false} className="size-10" />
                    ) : source.kind === "screen" ? (
                      <MonitorIcon aria-hidden="true" className="size-8 text-og-fg-muted" />
                    ) : (
                      <AppWindowIcon aria-hidden="true" className="size-8 text-og-fg-muted" />
                    )}
                    {busy ? (
                      <span className="absolute inset-0 grid place-items-center bg-og-bg/60">
                        <LoaderCircleIcon
                          aria-hidden="true"
                          className="size-5 animate-og-tw-spin"
                        />
                      </span>
                    ) : null}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 px-0.5 text-xs leading-4">
                    {source.appIcon ? (
                      <img src={source.appIcon} alt="" className="size-4 shrink-0" />
                    ) : source.kind === "screen" ? (
                      <MonitorIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-og-fg-muted"
                      />
                    ) : (
                      <AppWindowIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-og-fg-muted"
                      />
                    )}
                    <span className="min-w-0 truncate">
                      {source.app ? (
                        <span className="font-medium text-og-fg">{source.app}</span>
                      ) : null}
                      {source.app && source.name ? (
                        <span className="text-og-fg-muted"> · {source.name}</span>
                      ) : (
                        <span className={source.app ? "" : "font-medium text-og-fg"}>
                          {source.app ? "" : source.name}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
