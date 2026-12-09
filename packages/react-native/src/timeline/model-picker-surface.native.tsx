import { BottomSheet, RNHostView } from "@expo/ui";
import { Platform, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ModelPickerSurfaceProps } from "./model-picker-surface";
import { useNativeTimelineTheme } from "./theme";

export function SystemModelPickerSurface(props: ModelPickerSurfaceProps) {
  const { colors } = useNativeTimelineTheme();
  const { height } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  return (
    <BottomSheet
      isPresented={props.open}
      onDismiss={props.onClose}
      snapPoints={Platform.OS === "android" ? ["full"] : [{ fraction: 0.86 }]}
      contentPadding={0}
      containerColor={colors["surface-1"]}
    >
      <RNHostView>
        <View
          accessibilityViewIsModal
          accessibilityLabel={props.accessibilityLabel}
          style={{
            flex: 1,
            ...(Platform.OS === "ios" ? { maxHeight: height * 0.86 } : {}),
            paddingBottom: (Platform.OS === "ios" ? bottom : 0) + 8,
          }}
        >
          {props.children}
        </View>
      </RNHostView>
    </BottomSheet>
  );
}
