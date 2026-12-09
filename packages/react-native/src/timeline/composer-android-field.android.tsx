import {
  Host,
  Shape,
  Text,
  TextField,
  useNativeState,
  type TextFieldRef,
} from "@expo/ui/jetpack-compose";
import { fillMaxWidth } from "@expo/ui/jetpack-compose/modifiers";
import { useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { AndroidComposerFieldProps } from "./composer-android-field";
import { useNativeTimelineTheme } from "./theme";

// A host using the old RN-specific ref still receives the exact native ref it asked for.
export function AndroidComposerField(props: AndroidComposerFieldProps) {
  return props.legacyInputRef ? <>{props.fallback}</> : <MaterialComposerField {...props} />;
}

function MaterialComposerField(props: AndroidComposerFieldProps) {
  const { colors, scheme } = useNativeTimelineTheme();
  const ref = useRef<TextFieldRef>(null);
  const value = useNativeState(props.value);
  const lastInput = useRef(props.value);
  useImperativeHandle(props.focusRef, () => ({ focus: () => void ref.current?.focus() }), []);
  useLayoutEffect(() => {
    // A reply, a restored draft or a send can change the JS value. A native
    // keystroke echoed through the controller must not reset an active IME composition.
    if (props.value !== lastInput.current) {
      lastInput.current = props.value;
      value.value = props.value;
    }
  }, [props.value, value]);
  return (
    <Host
      matchContents={{ vertical: true }}
      ignoreSafeAreaKeyboardInsets
      colorScheme={scheme}
      seedColor={colors.accent}
    >
      <TextField
        ref={ref}
        value={value}
        onValueChange={(next) => {
          lastInput.current = next;
          props.onChangeText(next);
        }}
        autoFocus={props.autoFocus ?? false}
        minLines={1}
        maxLines={props.maxLines}
        keyboardOptions={{ capitalization: "sentences" }}
        textStyle={{ color: colors.fg, fontSize: 16, lineHeight: 22 }}
        shape={Shape.RoundedCorner({
          cornerRadii: { topStart: 20, topEnd: 20, bottomStart: 20, bottomEnd: 20 },
        })}
        colors={{
          focusedContainerColor: colors["surface-2"],
          unfocusedContainerColor: colors["surface-2"],
          focusedIndicatorColor: "transparent",
          unfocusedIndicatorColor: "transparent",
          cursorColor: colors.accent,
        }}
        modifiers={[fillMaxWidth()]}
      >
        <TextField.Placeholder>
          <Text maxLines={1} color={colors["fg-muted"]}>
            {props.placeholder}
          </Text>
        </TextField.Placeholder>
      </TextField>
    </Host>
  );
}
