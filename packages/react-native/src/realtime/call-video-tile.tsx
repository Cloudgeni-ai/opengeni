import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Animated, PanResponder, Pressable, StyleSheet, View } from "react-native";
import {
  nearestVideoTileCorner,
  VIDEO_TILE_DRAG_SLOP,
  videoTileOrigin,
  videoTileSize,
  type VideoTileArea,
  type VideoTileCorner,
} from "@opengeni/react/session-realtime";
import { Icon } from "../timeline/icon";
import { useNativeTimelineTheme } from "../timeline/theme";
import type { NativeCameraFacing } from "./native-call";
import type { NativeVideoViewProps } from "./native-realtime";

/** Space between the tile and the edges of the area it floats over. */
const INSET = 12;
/** A phone's camera, upright: 3:4. */
const TILE = videoTileSize(3 / 4, 148);

/**
 * The shared camera, live, in a rounded tile floating in a corner of the call
 * (`area`, in the call screen's coordinates), with the voice orb still in
 * view. Drag it to another corner; a tap does nothing. Its X stops sharing,
 * as the call's camera button does, and the other button switches cameras.
 */
export function NativeCallVideoTile(props: {
  track: MediaStreamTrack | null;
  facing: NativeCameraFacing;
  area: VideoTileArea;
  VideoView?: ComponentType<NativeVideoViewProps> | undefined;
  labels: { preview: string; stop: string; flip: string };
  onStop(): void;
  onFlip?: (() => void) | undefined;
}) {
  const { colors } = useNativeTimelineTheme();
  const [corner, setCorner] = useState<VideoTileCorner>("top-right");
  const origin = videoTileOrigin(corner, TILE, props.area, INSET);
  const position = useRef(new Animated.ValueXY(origin)).current;
  const latest = useRef({ origin, area: props.area });
  latest.current = { origin, area: props.area };

  const { x: originX, y: originY } = origin;
  useEffect(() => {
    Animated.spring(position, {
      toValue: { x: originX, y: originY },
      useNativeDriver: false,
      friction: 8,
      tension: 70,
    }).start();
  }, [originX, originY, position]);

  const responder = useMemo(
    () =>
      PanResponder.create({
        // Taps reach the buttons (and do nothing on the video); only a drag moves it.
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_event, gesture) =>
          Math.hypot(gesture.dx, gesture.dy) >= VIDEO_TILE_DRAG_SLOP,
        onPanResponderGrant: () => position.stopAnimation(),
        onPanResponderMove: (_event, gesture) => {
          const { origin: from, area } = latest.current;
          position.setValue({
            x: clamp(from.x + gesture.dx, area.x, area.x + area.width - TILE.width),
            y: clamp(from.y + gesture.dy, area.y, area.y + area.height - TILE.height),
          });
        },
        onPanResponderRelease: (_event, gesture) => {
          const { origin: from, area } = latest.current;
          const next = nearestVideoTileCorner(
            {
              x: from.x + gesture.dx + TILE.width / 2,
              y: from.y + gesture.dy + TILE.height / 2,
            },
            area,
          );
          setCorner((current: VideoTileCorner) => {
            // Same corner: spring back to it.
            if (current === next) {
              Animated.spring(position, {
                toValue: from,
                useNativeDriver: false,
                friction: 8,
                tension: 70,
              }).start();
            }
            return next;
          });
        },
        onPanResponderTerminate: () => {
          Animated.spring(position, {
            toValue: latest.current.origin,
            useNativeDriver: false,
          }).start();
        },
      }),
    [position],
  );

  const VideoView = props.VideoView;
  return (
    <Animated.View
      testID="opengeni-call-video-tile"
      accessibilityLabel={props.labels.preview}
      {...responder.panHandlers}
      style={[
        styles.tile,
        {
          width: TILE.width,
          height: TILE.height,
          transform: position.getTranslateTransform(),
        },
      ]}
    >
      <View
        style={[styles.clip, { backgroundColor: colors["surface-2"], borderColor: colors.border }]}
      >
        {VideoView && props.track ? (
          <VideoView
            track={props.track}
            mirror={props.facing === "front"}
            style={StyleSheet.absoluteFill}
          />
        ) : (
          <View style={styles.placeholder}>
            <Icon name="video" size={28} color={colors["fg-muted"]} />
          </View>
        )}
        <Pressable
          testID="opengeni-call-video-stop"
          accessibilityRole="button"
          accessibilityLabel={props.labels.stop}
          hitSlop={8}
          onPress={props.onStop}
          style={({ pressed }) => [styles.button, styles.stop, { opacity: pressed ? 0.7 : 1 }]}
        >
          <Icon name="x" size={18} color="#FFFFFF" />
        </Pressable>
        {props.onFlip ? (
          <Pressable
            testID="opengeni-call-video-flip"
            accessibilityRole="button"
            accessibilityLabel={props.labels.flip}
            hitSlop={8}
            onPress={props.onFlip}
            style={({ pressed }) => [styles.button, styles.flip, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Icon name="switch-camera" size={18} color="#FFFFFF" />
          </Pressable>
        ) : null}
      </View>
    </Animated.View>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

const styles = StyleSheet.create({
  tile: {
    position: "absolute",
    left: 0,
    top: 0,
    borderRadius: 20,
    shadowColor: "#000000",
    shadowOpacity: 0.22,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  clip: {
    flex: 1,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  placeholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  button: {
    position: "absolute",
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  stop: { top: 8, right: 8 },
  flip: { bottom: 8, right: 8 },
});
