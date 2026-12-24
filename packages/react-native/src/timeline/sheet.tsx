import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
  type ScrollViewProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useNativeTimelineTheme } from "./theme";
import { useOpenGeniText } from "@opengeni/react/messages";

/** Movement before a downward drag is taken from the sheet's content. */
export const SHEET_DRAG_SLOP = 6;
/** How far a released drag must have pulled the sheet down to close it. */
export const SHEET_DISMISS_DISTANCE = 90;
/** A downward flick this fast (points per ms) closes the sheet from any distance. */
export const SHEET_DISMISS_VELOCITY = 0.5;

/**
 * Whether a drag moves the sheet: downward past the slop and more down than
 * sideways, from anywhere but content that can still scroll up (a list
 * scrolled down keeps the drag and scrolls instead, as in UIKit sheets).
 */
export function claimsSheetDrag(drag: {
  dx: number;
  dy: number;
  /** The touch began in one of the sheet's scrolling lists. */
  inScroll: boolean;
  /** That list's scroll offset. */
  scrollTop: number;
}): boolean {
  if (drag.dy <= SHEET_DRAG_SLOP || Math.abs(drag.dy) <= Math.abs(drag.dx)) return false;
  return !drag.inScroll || drag.scrollTop <= 0;
}

/**
 * Whether letting go closes the sheet: pulled far enough, or flicked down.
 * A flick back up keeps it open however far it was pulled.
 */
export function sheetDragDismisses(dy: number, vy: number): boolean {
  if (vy < -0.2) return false;
  return dy > SHEET_DISMISS_DISTANCE || (vy > SHEET_DISMISS_VELOCITY && dy > SHEET_DRAG_SLOP);
}

/** The scroll offset of the list a touch began in, if it began in one. */
type SheetTouch = { list: RefObject<number> | null };
const SheetTouchContext = createContext<RefObject<SheetTouch> | null>(null);

/**
 * A ScrollView for a {@link BottomSheet}'s content. Pulling down on it once it
 * is scrolled to the top moves the sheet, so a long list closes the same way
 * as the handle; scrolled down, it scrolls. Outside a sheet it is a plain
 * ScrollView.
 */
export const BottomSheetScrollView = forwardRef<ComponentRef<typeof ScrollView>, ScrollViewProps>(
  function BottomSheetScrollView(props, ref) {
    const touch = useContext(SheetTouchContext);
    const offset = useRef(0);
    return (
      <ScrollView
        ref={ref}
        scrollEventThrottle={16}
        {...props}
        onTouchStart={(event) => {
          // The innermost list a touch starts in decides; an outer one sees it later.
          if (touch?.current && touch.current.list === null) touch.current.list = offset;
          props.onTouchStart?.(event);
        }}
        onScroll={(event) => {
          offset.current = event.nativeEvent.contentOffset.y;
          // An `Animated.event` object is not callable here.
          if (typeof props.onScroll === "function") props.onScroll(event);
        }}
      />
    );
  },
);

/**
 * A content-sized bottom sheet: dimmed backdrop, grabber, keyboard-aware and
 * safe-area padded. The native counterpart of the web's anchored menus at
 * phone width.
 *
 * It closes as UIKit sheets do: drag it down by the grabber, its header or its
 * content (a {@link BottomSheetScrollView} once scrolled to the top), and it
 * follows the finger and closes when pulled far enough or flicked; tap the
 * grabber or outside it; or use VoiceOver's escape gesture.
 */
export function BottomSheet(props: {
  open: boolean;
  onClose: () => void;
  accessibilityLabel: string;
  /** Cap as a fraction of the window height (default 0.85). */
  maxHeightRatio?: number | undefined;
  /**
   * The content runs down to the screen's edge and leaves room there itself, so
   * a long list scrolls behind the home indicator and isn't cut off above it.
   */
  toEdge?: boolean | undefined;
  children: ReactNode;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [mounted, setMounted] = useState(props.open);
  const progress = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;
  const touch = useRef<SheetTouch>({ list: null });

  useEffect(() => {
    let cancelled = false;
    if (props.open) {
      setMounted(true);
      drag.setValue(0);
      void AccessibilityInfo.isReduceMotionEnabled().then((reduce) => {
        if (cancelled) return;
        Animated.timing(progress, {
          toValue: 1,
          duration: reduce ? 0 : 260,
          easing: Easing.bezier(0.22, 1, 0.36, 1),
          useNativeDriver: true,
        }).start();
      });
    } else if (mounted) {
      Animated.timing(progress, {
        toValue: 0,
        duration: 200,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished && !cancelled) setMounted(false);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [drag, mounted, progress, props.open]);

  const pan = useRef(
    PanResponder.create({
      // Every touch starts outside a list until one says it began inside it.
      onStartShouldSetPanResponderCapture: () => {
        touch.current.list = null;
        return false;
      },
      // Capture, so a downward drag that starts on a row, a button or a list
      // at its top moves the sheet instead of pressing or bouncing it.
      onMoveShouldSetPanResponderCapture: (_event, gesture) =>
        claimsSheetDrag({
          dx: gesture.dx,
          dy: gesture.dy,
          inScroll: touch.current.list !== null,
          scrollTop: touch.current.list?.current ?? 0,
        }),
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_event, gesture) => drag.setValue(Math.max(0, gesture.dy)),
      onPanResponderRelease: (_event, gesture) => {
        if (sheetDragDismisses(gesture.dy, gesture.vy)) onClose.current();
        else
          Animated.spring(drag, {
            toValue: 0,
            // The gesture reports px/ms; the spring takes px/s.
            velocity: gesture.vy * 1000,
            useNativeDriver: true,
            bounciness: 0,
          }).start();
      },
      onPanResponderTerminate: () =>
        Animated.spring(drag, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start(),
    }),
  ).current;

  if (!mounted) return null;
  const translateY = Animated.add(
    progress.interpolate({ inputRange: [0, 1], outputRange: [height, 0] }),
    drag,
  );
  // The backdrop lightens as the sheet is pulled away.
  const backdrop = Animated.multiply(
    progress,
    drag.interpolate({ inputRange: [0, height], outputRange: [1, 0], extrapolate: "clamp" }),
  );
  return (
    <Modal
      visible
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={props.onClose}
    >
      <KeyboardAvoidingView
        // Edge-to-edge Android doesn't resize a modal's window for the
        // keyboard either, so the sheet lifts itself on both platforms.
        behavior="padding"
        style={{ flex: 1, justifyContent: "flex-end" }}
      >
        <Animated.View
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: "rgba(0, 0, 0, 0.4)",
            opacity: backdrop,
          }}
        >
          <Pressable
            style={{ flex: 1 }}
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel={t("native.timeline.sheet.close")}
          />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          accessibilityLabel={props.accessibilityLabel}
          onAccessibilityEscape={props.onClose}
          {...pan.panHandlers}
          style={{
            maxHeight: height * (props.maxHeightRatio ?? 0.85),
            backgroundColor: c.bg,
            borderTopLeftRadius: 16,
            borderTopRightRadius: 16,
            paddingBottom: props.toEdge ? 0 : Math.max(insets.bottom, 12),
            transform: [{ translateY }],
            shadowColor: "#000",
            shadowOpacity: 0.12,
            shadowRadius: 16,
            shadowOffset: { width: 0, height: -2 },
            elevation: 16,
          }}
        >
          {/* The grabber is a real target: tapping it closes the sheet, as
              its Close label says to VoiceOver. */}
          <Pressable
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel={t("native.timeline.sheet.close")}
            hitSlop={{ left: 40, right: 40 }}
            style={{ alignSelf: "center", alignItems: "center", paddingTop: 8, paddingBottom: 8 }}
          >
            <View
              style={{
                width: 36,
                height: 5,
                borderRadius: 3,
                backgroundColor: c["border-strong"] ?? c.border,
              }}
            />
          </Pressable>
          <SheetTouchContext.Provider value={touch}>{props.children}</SheetTouchContext.Provider>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
