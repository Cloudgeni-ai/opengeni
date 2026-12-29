/* ----------------------------------------------------------------------------
   The full-screen image viewer, in the app instead of a browser: swipe between
   a message's images, pinch or double-tap to zoom, and share the image itself
   (a file, so the share sheet offers Save Image and Copy). Images with an `id`
   and a `link` show the copy the thumbnail left on the phone (picture-store.ts).
   -------------------------------------------------------------------------- */
import { Directory, File, Paths } from "expo-file-system";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentRef,
} from "react";
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  PixelRatio,
  ScrollView,
  Share,
  StatusBar,
  Text,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icon, type NativeIconName } from "./icon";
import {
  holdPicture,
  keptPicture,
  loadPicture,
  pictureExtension,
  SHARED_FOLDER,
} from "./picture-store";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";

export interface NativeViewerImage {
  /** Where the image loads from. Empty when `id` and `link` are given instead. */
  url: string;
  /** What the image shows, for VoiceOver. */
  alt: string;
  /** The file name to share it under, when known. */
  filename?: string | undefined;
  /** The same for this picture every time, and for no other. Goes with `link`. */
  id?: string | undefined;
  /**
   * A link that works now. `refresh` asks for a new one, because the last one
   * didn't load. Without it, an image has only its `url`.
   */
  link?: ((options: { refresh: boolean }) => Promise<string>) | undefined;
  /**
   * `link` gives a file on this phone, not an address others can open. Android
   * shares an address, so it offers no Share for this picture.
   */
  onPhoneOnly?: boolean | undefined;
}

export interface NativeImageViewerLabels {
  close: string;
  share: string;
  /** "2 of 3". */
  position: (index: number, count: number) => string;
  shareFailed: string;
}

const DEFAULT_LABELS = (t: OpenGeniText): NativeImageViewerLabels => ({
  close: t("native.timeline.imageViewer.close"),
  share: t("native.timeline.imageViewer.share"),
  position: (index, count) =>
    t("native.timeline.imageViewer.position", { position: index + 1, count }),
  shareFailed: t("native.timeline.imageViewer.couldnTShareThisImage"),
});

/** Hand the file (not the link) to the share sheet, under the image's own name. */
async function shareImage(image: NativeViewerImage): Promise<void> {
  if (Platform.OS !== "ios") {
    await Share.share({ message: image.link ? await image.link({ refresh: true }) : image.url });
    return;
  }
  const uri = await loadPicture(image);
  const folder = new Directory(Paths.cache, SHARED_FOLDER);
  if (!folder.exists) folder.create({ intermediates: true, idempotent: true });
  const base = (image.filename ?? "image").replace(/\.[A-Za-z0-9]{2,5}$/u, "").slice(0, 60);
  const target = new File(folder, `${base || "image"}.${pictureExtension(image.filename, uri)}`);
  if (uri.startsWith("file:")) {
    if (target.exists) target.delete();
    new File(uri).copySync(target);
  } else await File.downloadFileAsync(uri, target, { idempotent: true });
  await Share.share({ url: target.uri });
}

/** Behind white marks: seen on the dark backdrop and over a light image. */
const CHROME = "rgba(58,58,60,0.86)";

function ChromeButton(props: {
  icon: NativeIconName;
  label: string;
  onPress: () => void;
  busy?: boolean | undefined;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={10}
      disabled={props.busy}
      onPress={props.onPress}
      style={({ pressed }) => ({
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? "rgba(99,99,102,0.94)" : CHROME,
      })}
    >
      {props.busy ? (
        <ActivityIndicator size="small" color="#ffffff" />
      ) : (
        <Icon name={props.icon} size={18} color="#ffffff" />
      )}
    </Pressable>
  );
}

/** From one release to the next. A single tap does nothing, so it needn't be short. */
const DOUBLE_TAP_MS = 450;

/** The most pixels a zoomed image is decoded to; about 80 MB of memory. */
const SHARP_PIXELS = 20_000_000;

/**
 * An image fitted to its frame, with pinch and double-tap to zoom (iOS). It
 * shows the copy already on the phone at once, and says so when the image
 * can't load, with a button to try again.
 */
export function NativeZoomableImage(props: {
  image: NativeViewerImage;
  width: number;
  height: number;
  /** The text and the spinner, on the host's background. White by default. */
  color?: string | undefined;
  onZoomChange?: ((zoomed: boolean) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const { image, width, height, color = "#ffffff", onZoomChange } = props;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const zoomed = useRef(false);
  const lastTap = useRef(0);
  // Read when an attempt starts, so a list built anew each render doesn't start one.
  const latest = useRef(image);
  latest.current = image;
  const [attempt, setAttempt] = useState(0);
  const [uri, setUri] = useState(() => (image.id ? keptPicture(image.id) : image.url || null));
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [aspect, setAspect] = useState<number | null>(null);
  const [sharp, setSharp] = useState(false);
  const id = image.id;
  useEffect(() => (id ? holdPicture(id) : undefined), [id]);
  // A turned phone shows the whole image again.
  useEffect(() => {
    zoomed.current = false;
  }, [width, height]);
  useEffect(() => {
    let active = true;
    loadPicture(latest.current, { again: attempt > 0 }).then(
      (next) => active && setUri(next),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [attempt]);
  const tryAgain = useCallback(() => {
    setUri(null);
    setLoaded(false);
    setFailed(false);
    setAttempt((value) => value + 1);
  }, []);
  // Back in the app, perhaps with a network again.
  useEffect(() => {
    if (!failed) return;
    const watch = AppState.addEventListener("change", (state) => {
      if (state === "active") tryAgain();
    });
    return () => watch.remove();
  }, [failed, tryAgain]);

  if (failed) {
    return (
      <View
        style={{
          width,
          height,
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          paddingHorizontal: 32,
        }}
      >
        <Text style={{ color, fontSize: 15, textAlign: "center" }}>
          {t("native.timeline.imageViewer.couldnTLoadThisImage")}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={tryAgain}
          style={({ pressed }) => ({
            minHeight: 48,
            paddingHorizontal: 20,
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text style={{ color, fontSize: 15, fontWeight: "600" }}>
            {t("native.timeline.imageViewer.tryAgain")}
          </Text>
        </Pressable>
      </View>
    );
  }

  // The image's own box, so a zoomed one never scrolls out into nothing.
  const shape = aspect ?? width / height;
  const box = { width: Math.min(width, height * shape), height: Math.min(height, width / shape) };
  // `centerContent` centers when the zoom changes, not when the box does.
  // Android ignores the inset, and centers the image in a page of full size.
  const left = (width - box.width) / 2;
  const top = (height - box.height) / 2;
  const content = Platform.OS === "ios" ? box : { width, height };
  // A tall screenshot is a thin strip at first: it zooms until it fills the width.
  const fill = Math.max(width / box.width, height / box.height);
  const tapZoom = Math.max(3, Math.min(fill, 12));
  const maxZoom = Math.max(4, tapZoom * 1.5);
  // The system decodes an image at the size it is laid out, so a zoomed one
  // needs a larger layout, scaled back, to be sharp.
  const pixels = box.width * box.height * PixelRatio.get() ** 2;
  const sharpness = Math.max(1, Math.min(maxZoom, Math.sqrt(SHARP_PIXELS / pixels)));
  return (
    <ScrollView
      // A turned phone starts from the whole image again.
      key={`${width}x${height}`}
      ref={scroll}
      style={{ width, height }}
      maximumZoomScale={maxZoom}
      minimumZoomScale={1}
      centerContent
      bouncesZoom
      contentInset={{ top, bottom: top, left, right: left }}
      contentOffset={{ x: -left, y: -top }}
      contentInsetAdjustmentBehavior="never"
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      scrollEventThrottle={64}
      onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const next = (event.nativeEvent.zoomScale ?? 1) > 1.01;
        if (next !== zoomed.current) {
          zoomed.current = next;
          if (next) setSharp(true);
          onZoomChange?.(next);
        }
      }}
      contentContainerStyle={content}
    >
      <Pressable
        accessible
        accessibilityRole="image"
        accessibilityLabel={image.alt}
        {...(Platform.OS === "ios"
          ? { accessibilityHint: t("native.timeline.imageViewer.doubleTapToZoom") }
          : {})}
        onPress={(event) => {
          // Double-tap zooms in on that spot, or back out. Android's view can't zoom.
          if (Platform.OS !== "ios") return;
          const now = Date.now();
          if (now - lastTap.current < DOUBLE_TAP_MS) {
            lastTap.current = 0;
            if (zoomed.current) {
              scroll.current?.scrollResponderZoomTo({ x: 0, y: 0, ...box, animated: true });
            } else {
              const { locationX, locationY } = event.nativeEvent;
              scroll.current?.scrollResponderZoomTo({
                x: locationX - width / tapZoom / 2,
                y: locationY - height / tapZoom / 2,
                width: width / tapZoom,
                height: height / tapZoom,
                animated: true,
              });
            }
            return;
          }
          lastTap.current = now;
        }}
        style={content}
      >
        <View
          pointerEvents="none"
          style={{ ...content, alignItems: "center", justifyContent: "center" }}
        >
          {uri ? (
            <Image
              key={attempt}
              source={{ uri }}
              resizeMode="contain"
              accessibilityIgnoresInvertColors
              onLoad={({ nativeEvent }) => {
                setLoaded(true);
                // Not every platform says how large the image is.
                const source = nativeEvent.source as typeof nativeEvent.source | undefined;
                if (source?.width && source.height) setAspect(source.width / source.height);
              }}
              // A copy that can't be drawn, or a link that ran out, is fetched anew once.
              onError={() => (attempt === 0 ? tryAgain() : setFailed(true))}
              style={box}
            />
          ) : null}
          {uri && sharp && sharpness > 1 ? (
            <Image
              source={{ uri }}
              resizeMode="contain"
              accessibilityIgnoresInvertColors
              fadeDuration={0}
              style={{
                position: "absolute",
                left: (box.width - box.width * sharpness) / 2,
                top: (box.height - box.height * sharpness) / 2,
                width: box.width * sharpness,
                height: box.height * sharpness,
                transform: [{ scale: 1 / sharpness }],
              }}
            />
          ) : null}
          {loaded ? null : (
            <View style={{ position: "absolute" }}>
              <ActivityIndicator color={color} />
            </View>
          )}
        </View>
      </Pressable>
    </ScrollView>
  );
}

/** One name for each image that stays when others arrive before it. */
function keysOf(images: readonly NativeViewerImage[]): string[] {
  const seen = new Map<string, number>();
  return images.map((image, position) => {
    if (!image.id) return `${position}:${image.url}`;
    const count = seen.get(image.id) ?? 0;
    seen.set(image.id, count + 1);
    return count ? `${image.id}#${count}` : image.id;
  });
}

/** The app decides which way it turns; a Modal alone stays upright. */
const ORIENTATIONS: ComponentProps<typeof Modal>["supportedOrientations"] = [
  "portrait",
  "portrait-upside-down",
  "landscape-left",
  "landscape-right",
];

/**
 * Full-screen images over a dark backdrop. With several images, swipe between
 * them (paging pauses while one is zoomed). Close with the button or the
 * system back gesture.
 */
export function NativeImageViewer(props: {
  images: readonly NativeViewerImage[];
  /** The image to open on. */
  index: number;
  visible: boolean;
  onClose: () => void;
  labels?: Partial<NativeImageViewerLabels> | undefined;
}) {
  const t = useOpenGeniText();
  const labels = { ...DEFAULT_LABELS(t), ...props.labels };
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [wanted, setIndex] = useState(props.index);
  const [zoomed, setZoomed] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = useRef<FlatList<NativeViewerImage>>(null);
  const count = props.images.length;
  // The open image may just have been removed.
  const index = Math.min(wanted, Math.max(0, count - 1));
  const keys = useMemo(() => keysOf(props.images), [props.images]);
  const shownKey = useRef<string | undefined>(undefined);
  const opened = useRef(false);
  const show = (next: number) => {
    shownKey.current = keys[next];
    setIndex(next);
    setProblem(null);
  };
  useEffect(() => {
    if (!props.visible) {
      opened.current = false;
      return;
    }
    if (!opened.current) {
      opened.current = true;
      setZoomed(false);
      show(Math.min(Math.max(0, props.index), Math.max(0, count - 1)));
      return;
    }
    // Images came or went while this one is open: stay on it.
    const now = shownKey.current === undefined ? -1 : keys.indexOf(shownKey.current);
    if (now < 0) {
      // It is gone: go on with the one that took its place.
      setZoomed(false);
      show(index);
      list.current?.scrollToOffset({ offset: index * width, animated: false });
    } else if (now !== index) {
      setIndex(now);
      list.current?.scrollToOffset({ offset: now * width, animated: false });
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only opening and new images move it
  }, [props.visible, keys]);
  // A turned phone keeps its image; the pages just got another width.
  const lastWidth = useRef(width);
  useEffect(() => {
    if (lastWidth.current === width) return;
    lastWidth.current = width;
    setZoomed(false);
    list.current?.scrollToOffset({ offset: index * width, animated: false });
  }, [index, width]);
  const current = props.images[index] ?? props.images[0];
  const share = () => {
    if (!current) return;
    setSharing(true);
    setProblem(null);
    void shareImage(current)
      .catch(() => setProblem(labels.shareFailed))
      .finally(() => setSharing(false));
  };
  return (
    <Modal
      visible={props.visible}
      animationType="fade"
      transparent
      statusBarTranslucent
      supportedOrientations={ORIENTATIONS}
      onRequestClose={props.onClose}
    >
      {props.visible ? <StatusBar barStyle="light-content" /> : null}
      <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.96)" }}>
        <FlatList
          ref={list}
          data={props.images as NativeViewerImage[]}
          keyExtractor={(_image, position) => keys[position] ?? String(position)}
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed && count > 1}
          initialScrollIndex={Math.min(props.index, Math.max(0, count - 1))}
          getItemLayout={(_data, position) => ({
            length: width,
            offset: width * position,
            index: position,
          })}
          // Only the image on screen and its neighbours are decoded.
          initialNumToRender={1}
          windowSize={3}
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={(event) => {
            const next = Math.round(event.nativeEvent.contentOffset.x / width);
            if (next !== index && next >= 0 && next < count) show(next);
          }}
          renderItem={({ item }) => (
            <NativeZoomableImage
              image={item}
              width={width}
              height={height}
              onZoomChange={setZoomed}
            />
          )}
        />
        <View
          pointerEvents="box-none"
          style={{
            position: "absolute",
            top: insets.top + 8,
            left: 12,
            right: 12,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <ChromeButton icon="x" label={labels.close} onPress={props.onClose} />
          {count > 1 ? (
            <Text
              accessibilityRole="text"
              style={{
                color: "#ffffff",
                fontSize: 15,
                fontWeight: "600",
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 16,
                overflow: "hidden",
                backgroundColor: CHROME,
              }}
            >
              {labels.position(index, count)}
            </Text>
          ) : null}
          {current?.onPhoneOnly && Platform.OS !== "ios" ? (
            <View style={{ width: 40 }} />
          ) : (
            <ChromeButton icon="share-2" label={labels.share} onPress={share} busy={sharing} />
          )}
        </View>
        {problem ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              bottom: insets.bottom + 24,
              left: 24,
              right: 24,
              alignItems: "center",
            }}
          >
            <Text
              style={{
                color: "#ffffff",
                fontSize: 14,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 12,
                overflow: "hidden",
                backgroundColor: CHROME,
              }}
            >
              {problem}
            </Text>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}
