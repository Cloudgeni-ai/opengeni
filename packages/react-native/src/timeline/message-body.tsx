import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  type ScrollViewProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { ComponentRef, ReactNode, Ref } from "react";
import { messageTapProps } from "./message-timeline/pressing";

type MessageTapProps = ReturnType<typeof messageTapProps>;

const MessageTapContext = createContext<MessageTapProps | null>(null);

/** A message's body: a tap anywhere on it runs `onTap` (see {@link messageTapProps}). */
export function MessageBody({
  onTap,
  style,
  children,
}: {
  onTap: (() => void) | undefined;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const latest = useRef(onTap);
  useLayoutEffect(() => {
    latest.current = onTap;
  });
  // Stable, so a new callback does not redraw every table and code block.
  const [tap] = useState(() => messageTapProps(() => latest.current?.()));
  return (
    <MessageTapContext.Provider value={tap}>
      <Pressable {...tap} style={style}>
        {children}
      </Pressable>
    </MessageTapContext.Provider>
  );
}

/**
 * A sideways scroller for content wider than its message (a table, code, a
 * formula). On iOS, React Native never scrolls a scroll view while a view
 * around it holds the touch, and the message body takes every touch for its
 * tap. So the scroller's content takes the touch instead, with the same tap:
 * a swipe scrolls it and a tap still does what it does elsewhere on the message.
 */
export function SidewaysScroll({
  children,
  scrollRef,
  style,
  ...props
}: Omit<ScrollViewProps, "horizontal"> & {
  children: ReactNode;
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
}) {
  const tap = useContext(MessageTapContext);
  return (
    // As high as its content. React Native lets a scroll view grow, which made
    // a message with only code as tall as the room around it.
    <ScrollView ref={scrollRef} {...props} style={[{ flexGrow: 0 }, style]} horizontal>
      {tap ? <Pressable {...tap}>{children}</Pressable> : children}
    </ScrollView>
  );
}
