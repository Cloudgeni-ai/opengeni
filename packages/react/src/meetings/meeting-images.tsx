/**
 * Images pinned to a moment of a meeting: a screenshot taken with the desktop
 * shortcut, a photo from a phone, or a picture pasted or added on the page.
 * They show in the transcript where they were taken, in the meeting's side
 * column and as ticks on the player; a click opens them full size.
 */
import { ImageIcon, ImagePlusIcon, LoaderCircleIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  type RecordingImage,
  type RecordingImageContext,
  type RecordingImageSource,
} from "@opengeni/contracts";
import { prepareMeetingImage } from "./meeting-image-file";
import { freshRecordingImageUrl } from "../hooks/use-recordings";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { Button } from "../ui/button";
import { cn } from "../app/lib/utils";
import { isTextEntryTarget } from "../lib/keyboard-targets";
import { userErrorText } from "../ui/api-error";
import { formatClock, meetingImageCaption, type AddRecordingImageInput } from "../recordings";
import {
  LightboxProvider,
  useLightbox,
  useLightboxGalleryItem,
} from "../timeline/screenshot-lightbox";

function imageLabel(image: RecordingImage, msg: OpenGeniText): string {
  const caption = meetingImageCaption(image.context);
  const at = formatClock(image.positionMilliseconds);
  return caption
    ? msg("meetings.images.imageAtTimeOfCaption", { time: at, caption })
    : msg("meetings.images.imageAtTime", { time: at });
}

/** An image on its way to the meeting: shown at once from the device, then replaced. */
export type PendingMeetingImage = {
  key: string;
  previewUrl: string;
  positionMilliseconds: number;
};

export type MeetingImageAdder = {
  pending: readonly PendingMeetingImage[];
  /**
   * Add pictures the person chose or pasted, at `positionMilliseconds`; a
   * screenshot names its source and what it shows.
   */
  addFiles: (
    files: readonly Blob[],
    positionMilliseconds: number,
    options?: { source?: RecordingImageSource; context?: RecordingImageContext },
  ) => void;
};

/**
 * Adds chosen or pasted pictures to the meeting, one at a time, and keeps a
 * preview of each on screen until it is stored.
 */
export function useMeetingImageAdder(
  add: ((input: AddRecordingImageInput) => Promise<RecordingImage>) | null,
  source: RecordingImageSource = "upload",
): MeetingImageAdder {
  const msg = useOpenGeniText();
  const [pending, setPending] = useState<PendingMeetingImage[]>([]);
  const queue = useRef(Promise.resolve());
  useEffect(
    () => () => {
      setPending((current) => {
        for (const entry of current) URL.revokeObjectURL(entry.previewUrl);
        return [];
      });
    },
    [],
  );
  return {
    pending,
    addFiles: (files, positionMilliseconds, options) => {
      if (!add) return;
      for (const file of files) {
        const entry: PendingMeetingImage = {
          key: crypto.randomUUID(),
          previewUrl: URL.createObjectURL(file),
          positionMilliseconds,
        };
        setPending((current) => [...current, entry]);
        queue.current = queue.current.then(async () => {
          try {
            const prepared = await prepareMeetingImage(file);
            await add({
              image: prepared.image,
              positionMilliseconds,
              source: options?.source ?? source,
              width: prepared.width,
              height: prepared.height,
              ...(options?.context ? { context: options.context } : {}),
            });
          } catch (error) {
            toast.error(msg("meetings.images.couldntAddImage"), {
              description: userErrorText(error, msg("meetings.images.tryAgain")),
            });
          } finally {
            setPending((current) => current.filter((candidate) => candidate.key !== entry.key));
            URL.revokeObjectURL(entry.previewUrl);
          }
        });
      }
    },
  };
}

/**
 * Pasting a picture anywhere on the page (outside a text field) adds it, at
 * the moment `position` gives when it is pasted.
 */
export function useMeetingImagePaste(
  adder: MeetingImageAdder | null,
  position: () => number,
): void {
  const latest = useRef({ adder, position });
  latest.current = { adder, position };
  const enabled = adder !== null;
  useEffect(() => {
    if (!enabled) return;
    const onPaste = (event: ClipboardEvent) => {
      const { adder: current, position: at } = latest.current;
      if (!current || isTextEntryTarget(event.target)) return;
      const files = [...(event.clipboardData?.files ?? [])].filter((file) =>
        file.type.startsWith("image/"),
      );
      if (files.length === 0) return;
      event.preventDefault();
      current.addFiles(files, at());
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [enabled]);
}

/**
 * Choose pictures from the device to add to the meeting: render `input`
 * once, and call `open` from a button or menu item. The pictures go to the
 * moment `position` gives when they are chosen.
 */
export function useMeetingImagePicker(
  adder: MeetingImageAdder | null,
  position: () => number,
): { open: () => void; input: ReactNode } {
  const input = useRef<HTMLInputElement>(null);
  return {
    open: () => input.current?.click(),
    input: adder ? (
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          if (files.length > 0) adder.addFiles(files, position());
        }}
      />
    ) : null,
  };
}

/** A quiet "Add image" button that chooses pictures from the device. */
export function AddMeetingImageButton({
  adder,
  position,
  className,
}: {
  adder: MeetingImageAdder;
  /** The moment the pictures go to, read when they are chosen. */
  position: () => number;
  className?: string | undefined;
}) {
  const msg = useOpenGeniText();
  const picker = useMeetingImagePicker(adder, position);
  return (
    <>
      <Button
        type="button"
        variant="link"
        size="xs"
        onClick={picker.open}
        className={cn("h-auto w-fit gap-1 px-0 text-og-fg-muted pointer-coarse:h-11", className)}
      >
        <ImagePlusIcon aria-hidden="true" />
        {msg("meetings.images.addImage")}
      </Button>
      {picker.input}
    </>
  );
}

/** Opening an image full size; `paged` adds it to the images the open viewer pages through. */
function useOpenImage(image: RecordingImage, paged = true) {
  const msg = useOpenGeniText();
  const lightbox = useLightbox();
  const label = imageLabel(image, msg);
  const caption = meetingImageCaption(image.context);
  const at = formatClock(image.positionMilliseconds);
  const ref = useRef<HTMLButtonElement>(null);
  const link = () => freshRecordingImageUrl(image.id);
  useLightboxGalleryItem(
    ref,
    image.url && paged
      ? {
          load: async () => ({
            src: image.url!,
            caption: caption ? `${at} · ${caption}` : at,
            label,
            link,
          }),
        }
      : null,
  );
  return {
    ref,
    label,
    open: () => {
      if (image.url) {
        lightbox.open(
          image.url,
          caption ? `${at} · ${caption}` : at,
          ref.current,
          label,
          undefined,
          undefined,
          undefined,
          link,
        );
      }
    },
  };
}

/** One image in the transcript, where it was taken. */
export function MeetingImageLine({
  image,
  onSeek,
  onDelete,
}: {
  image: RecordingImage;
  onSeek: ((milliseconds: number) => void) | null;
  /** Only for the person who recorded the meeting. */
  onDelete?: (() => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const { ref, label, open } = useOpenImage(image);
  const caption = meetingImageCaption(image.context);
  const at = formatClock(image.positionMilliseconds);
  const ratio = image.width && image.height ? `${image.width} / ${image.height}` : undefined;
  return (
    <li data-meeting-image={image.id} className="group/image grid max-w-[72ch] min-w-0 gap-1.5">
      <div className="flex min-h-7 min-w-0 items-center gap-2 pl-1 text-xs leading-4 text-og-fg-muted">
        <ImageIcon aria-hidden="true" className="size-3.5 shrink-0" />
        {onSeek ? (
          <button
            type="button"
            onClick={() => onSeek(image.positionMilliseconds)}
            className="rounded-[6px] px-1 tabular-nums underline-offset-2 transition-colors duration-[120ms] hover:text-og-fg hover:underline pointer-coarse:min-h-11"
            aria-label={msg("meetings.images.playFromTime", { time: at })}
          >
            {at}
          </button>
        ) : (
          <span className="tabular-nums">{at}</span>
        )}
        {caption ? <span className="min-w-0 truncate">{caption}</span> : null}
        {onDelete ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={msg("meetings.images.removeImageAtTime", { time: at })}
            onClick={onDelete}
            className="ml-auto opacity-0 transition-opacity duration-[120ms] group-focus-within/image:opacity-100 group-hover/image:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none"
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </div>
      <button
        ref={ref}
        type="button"
        onClick={open}
        aria-label={msg("meetings.images.openLabel", { label })}
        className="w-fit max-w-full overflow-hidden rounded-[12px] border border-og-border bg-og-surface-2 transition-[border-color,box-shadow] duration-[120ms] hover:border-og-border-strong focus-visible:ring-2 focus-visible:ring-og-accent/50 focus-visible:outline-hidden"
      >
        {image.url ? (
          <img
            src={image.url}
            alt=""
            loading="lazy"
            decoding="async"
            width={image.width ?? undefined}
            height={image.height ?? undefined}
            style={ratio ? { aspectRatio: ratio } : undefined}
            className="block h-auto max-h-64 w-auto max-w-full object-contain"
          />
        ) : null}
      </button>
    </li>
  );
}

/** A picture still being added, shown in the transcript or the side column. */
export function PendingMeetingImageTile({
  image,
  className,
}: {
  image: PendingMeetingImage;
  className?: string | undefined;
}) {
  const msg = useOpenGeniText();
  return (
    <div
      aria-busy="true"
      className={cn(
        "relative w-fit max-w-full overflow-hidden rounded-[12px] border border-og-border bg-og-surface-2",
        className,
      )}
    >
      <img
        src={image.previewUrl}
        alt=""
        className="block h-auto max-h-64 w-auto max-w-full object-contain opacity-60"
      />
      <span className="absolute inset-x-2 bottom-2 inline-flex w-fit items-center gap-1.5 rounded-full bg-og-bg/90 px-2 py-0.5 text-xs leading-4 text-og-fg-muted shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
        <LoaderCircleIcon
          aria-hidden="true"
          className="size-3 animate-og-tw-spin motion-reduce:animate-none"
        />
        {msg("meetings.images.adding")}
      </span>
    </div>
  );
}

/** One thumbnail in the side column or the recording page's strip. */
function MeetingImageThumb({
  image,
  onSeek,
  onDelete,
  paged,
  className,
}: {
  image: RecordingImage;
  onSeek: ((milliseconds: number) => void) | null;
  onDelete: (() => void) | null;
  paged: boolean;
  className?: string | undefined;
}) {
  const msg = useOpenGeniText();
  const { ref, label, open } = useOpenImage(image, paged);
  const at = formatClock(image.positionMilliseconds);
  const time = onSeek ? (
    <button
      type="button"
      onClick={() => onSeek(image.positionMilliseconds)}
      className="w-fit rounded-[4px] text-xs leading-4 text-og-fg-muted tabular-nums underline-offset-2 hover:text-og-fg hover:underline"
      aria-label={msg("meetings.images.playFromTime", { time: at })}
    >
      {at}
    </button>
  ) : (
    <span className="text-xs leading-4 text-og-fg-muted tabular-nums">{at}</span>
  );
  return (
    <li className={cn("group/thumb grid min-w-0 gap-1", className)}>
      <button
        ref={ref}
        type="button"
        onClick={open}
        aria-label={msg("meetings.images.openLabel", { label })}
        className="aspect-[4/3] w-full overflow-hidden rounded-[8px] border border-og-border bg-og-surface-2 transition-[border-color] duration-[120ms] hover:border-og-border-strong focus-visible:ring-2 focus-visible:ring-og-accent/50 focus-visible:outline-hidden"
      >
        {image.url ? (
          <img
            src={image.url}
            alt=""
            loading="lazy"
            decoding="async"
            className="size-full object-cover"
          />
        ) : null}
      </button>
      {onDelete ? (
        <div className="flex min-w-0 items-center justify-between gap-1">
          {time}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={msg("meetings.images.removeImageAtTime", { time: at })}
            onClick={onDelete}
            className="-my-1 opacity-0 transition-opacity pointer-coarse:size-9 duration-[120ms] group-focus-within/thumb:opacity-100 group-hover/thumb:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none"
          >
            <Trash2Icon />
          </Button>
        </div>
      ) : (
        time
      )}
    </li>
  );
}

/** The meeting's images as a grid of thumbnails, with a way to add more. */
export function MeetingImageGrid({
  images,
  pending,
  onSeek,
  columns = 3,
  empty,
  action,
  paged = true,
  onDelete = null,
}: {
  images: readonly RecordingImage[];
  pending: readonly PendingMeetingImage[];
  onSeek: ((milliseconds: number) => void) | null;
  /** Only for the person who recorded the meeting. */
  onDelete?: ((image: RecordingImage) => void) | null;
  columns?: 3 | 4;
  /** Shown when there are none. */
  empty?: ReactNode;
  action?: ReactNode;
  /**
   * The full-size viewer pages through these thumbnails; off when the same
   * images also show in the transcript beside them, so each pages once.
   */
  paged?: boolean;
}) {
  const msg = useOpenGeniText();
  const none = images.length === 0 && pending.length === 0;
  return (
    <div className="grid w-full min-w-0 gap-2">
      {none ? (
        empty ? (
          <p className="text-xs leading-4.5 text-pretty text-og-fg-muted">{empty}</p>
        ) : null
      ) : (
        <ul
          aria-label={msg("meetings.images.images")}
          className={cn(
            "grid w-full gap-2",
            columns === 4 ? "grid-cols-4 max-sm:grid-cols-3" : "grid-cols-3",
          )}
        >
          {images.map((image) => (
            <MeetingImageThumb
              key={image.id}
              image={image}
              onSeek={onSeek}
              onDelete={onDelete ? () => onDelete(image) : null}
              paged={paged}
            />
          ))}
          {pending.map((image) => (
            <li key={image.key} className="grid min-w-0 gap-1">
              <div
                aria-busy="true"
                className="relative aspect-[4/3] w-full overflow-hidden rounded-[8px] border border-og-border bg-og-surface-2"
              >
                <img src={image.previewUrl} alt="" className="size-full object-cover opacity-60" />
                <LoaderCircleIcon
                  aria-hidden="true"
                  className="absolute inset-0 m-auto size-4 animate-og-tw-spin text-og-fg-muted motion-reduce:animate-none"
                />
              </div>
              <span className="text-xs leading-4 text-og-fg-muted">
                {msg("meetings.images.adding")}
              </span>
            </li>
          ))}
        </ul>
      )}
      {action}
    </div>
  );
}

/**
 * The newest images of a meeting being recorded, in one row under its
 * controls: a screenshot from the desktop shortcut, a phone's photo or a
 * picture added here shows up at once, and a click opens it full size.
 * Older ones are counted; the meeting's page has them all.
 */
export function MeetingImageStrip({
  images,
  limit = 6,
  className,
}: {
  /** In the order they appear in the recording. */
  images: readonly RecordingImage[];
  limit?: number;
  className?: string | undefined;
}) {
  const msg = useOpenGeniText();
  if (images.length === 0) return null;
  const shown = images.slice(-limit);
  const earlier = images.length - shown.length;
  return (
    <LightboxProvider>
      <ul
        aria-label={msg("meetings.images.images")}
        className={cn("flex min-w-0 flex-wrap items-start gap-2", className)}
      >
        {earlier > 0 ? (
          <li className="flex aspect-[4/3] w-16 items-center justify-center rounded-[8px] border border-dashed border-og-border text-xs leading-4 text-og-fg-muted tabular-nums">
            +{earlier}
          </li>
        ) : null}
        {shown.map((image) => (
          <MeetingImageThumb
            key={image.id}
            image={image}
            onSeek={null}
            onDelete={null}
            paged
            className="w-16"
          />
        ))}
      </ul>
    </LightboxProvider>
  );
}
