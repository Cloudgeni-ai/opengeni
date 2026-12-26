import { useCallback, useRef, useState } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";

/** Whether a scroll view has more under its lower edge, or some gone above, and the handlers that measure it. */
export function useMoreBelow(): {
  more: boolean;
  above: boolean;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
} {
  const [more, setMore] = useState(false);
  const [above, setAbove] = useState(false);
  const known = useRef({ offset: 0, view: 0, content: 0 });
  const measure = useCallback((change: Partial<typeof known.current>) => {
    const now = Object.assign(known.current, change);
    setMore(now.view > 0 && now.offset + now.view < now.content - 4);
    setAbove(now.offset > 1);
  }, []);
  return {
    more,
    above,
    onLayout: useCallback(
      ({ nativeEvent }) => measure({ view: nativeEvent.layout.height }),
      [measure],
    ),
    onContentSizeChange: useCallback((_width, content) => measure({ content }), [measure]),
    onScroll: useCallback(
      ({ nativeEvent }) => measure({ offset: nativeEvent.contentOffset.y }),
      [measure],
    ),
  };
}
