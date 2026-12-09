import { expect, mock, test } from "bun:test";
import { act, isValidElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

let onLongPress: (() => void) | undefined;
const Host = ({ children }: { children?: ReactNode }) => children;
const NativeText = ({ children }: { children?: ReactNode }) => <span>{children}</span>;
const Item = Object.assign(
  function Item({ children, onClick }: { children: ReactNode; onClick: () => void }) {
    return <button onClick={onClick}>{children}</button>;
  },
  {
    Text({ children }: { children?: ReactNode }) {
      // The Expo slot expects a native view, not a bare React Native string.
      return isValidElement(children) && children.type === NativeText ? children : null;
    },
  },
);

test("Android hands Select to the native paragraph at the original press position", async () => {
  const selected = mock(async () => true);
  const onAction = mock(() => {});
  const runtime = globalThis as { expo?: unknown };
  const previous = runtime.expo;
  const requestFrame = globalThis.requestAnimationFrame;
  let onFrame: FrameRequestCallback | undefined;
  runtime.expo = { modules: { OpenGeniTextSelection: { selectMessageText: selected } } };
  globalThis.requestAnimationFrame = (callback) => {
    onFrame = callback;
    return 1;
  };
  const rendered = await renderComponent(
    <MessageMenuSurface
      targetId="message"
      labels={{ copy: "Copy", select: "Select", share: "Share" }}
      onAction={onAction}
    >
      <p>A message</p>
    </MessageMenuSurface>,
  );
  try {
    await act(() => onLongPress?.());
    await act(() => rendered.container.querySelectorAll("button")[1]?.click());
    expect(rendered.container.querySelectorAll("button")).toHaveLength(0);
    expect(onAction).toHaveBeenCalledWith("select");
    expect(selected).not.toHaveBeenCalled();
    onFrame?.(1);
    expect(selected).toHaveBeenCalledWith("message", 12, 40);
  } finally {
    runtime.expo = previous;
    globalThis.requestAnimationFrame = requestFrame;
    await rendered.unmount();
  }
});

mock.module("react-native", () => ({
  View: Host,
  Pressable: ({
    children,
    onLongPress: open,
  }: {
    children: ReactNode;
    onLongPress: (event: unknown) => void;
  }) => {
    onLongPress = () => open({ nativeEvent: { pageX: 12, pageY: 40 } });
    return children;
  },
}));
mock.module("@expo/ui/jetpack-compose", () => ({
  Host,
  Text: NativeText,
  DropdownMenu: Object.assign(Host, { Items: Host }),
  DropdownMenuItem: Item,
}));
mock.module("../src/timeline/theme", () => ({
  useNativeTimelineTheme: () => ({ scheme: "light", colors: { accent: "#00808f" } }),
}));

registerDom();
const { MessageMenuSurface } = await import("../src/timeline/message-menu-surface.android");

test("Android renders every long-press action inside a native Compose text view", async () => {
  const rendered = await renderComponent(
    <MessageMenuSurface
      targetId="message"
      labels={{ copy: "Copy", select: "Select", share: "Share" }}
      onAction={() => {}}
    >
      <p>A message</p>
    </MessageMenuSurface>,
  );
  try {
    expect(rendered.container.querySelectorAll("span")).toHaveLength(0);
    await act(() => onLongPress?.());
    expect(
      Array.from(rendered.container.querySelectorAll("span"), (node) => node.textContent),
    ).toEqual(["Copy", "Select", "Share"]);
  } finally {
    await rendered.unmount();
  }
});
