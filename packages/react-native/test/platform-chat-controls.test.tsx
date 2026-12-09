import { expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import type { MessageMenuSurfaceProps } from "../src/timeline/message-menu-surface";
import type { ModelPickerContentProps } from "../src/timeline/model-picker";

const share = mock(async () => ({ action: "sharedAction" }));
let menuAvailable = true;
let menu: MessageMenuSurfaceProps | undefined;
mock.module("../src/timeline/message-menu-surface", () => ({
  hasMessageMenu: () => menuAvailable,
  MessageMenuSurface(props: MessageMenuSurfaceProps) {
    menu = props;
    return props.children;
  },
}));
mock.module("react-native", () => ({
  Share: { share },
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
  Text: () => null,
  View: () => null,
  Pressable: () => null,
  TextInput: () => null,
}));
mock.module("../src/timeline/sheet", () => ({ BottomSheet() {}, BottomSheetScrollView() {} }));
mock.module("../src/timeline/session-list", () => ({ ModelMark() {} }));
mock.module("../src/timeline/icon", () => ({ Icon() {} }));

registerDom();
const { MessageMenu, useMessageTextSelectable } = await import("../src/timeline/message-menu");
const { ModelPickerSheet } = await import("../src/timeline/model-picker");

test("native message actions use the exact message and leave selection to the native text view", async () => {
  const copy = mock(() => {});
  function Message() {
    return createElement("p", null, String(useMessageTextSelectable()));
  }
  const text = "A reply line.\nAnother one.";
  const rendered = await renderComponent(
    <MessageMenu text={text} onCopy={copy}>
      <Message />
    </MessageMenu>,
  );
  try {
    expect(rendered.container.textContent).toBe("false");
    expect(menu?.labels).toEqual({
      copy: "Copy message",
      select: "Select text",
      share: "Share message",
    });
    await act(() => {
      menu?.onAction("copy");
      menu?.onAction("select");
      menu?.onAction("share");
    });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith(text);
    expect(share).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledWith({ message: text });
  } finally {
    await rendered.unmount();
  }
  menuAvailable = false;
  menu = undefined;
  const oldBinary = await renderComponent(
    <MessageMenu text={text}>
      <Message />
    </MessageMenu>,
  );
  try {
    expect(oldBinary.container.textContent).toBe("true");
    expect(menu).toBeUndefined();
  } finally {
    menuAvailable = true;
    await oldBinary.unmount();
  }
});

test("a host picker receives the open state, selection and unchanged catalog callbacks", async () => {
  const onClose = mock(() => {});
  const onModelChange = mock((_id: string) => {});
  const onEffortChange = mock(() => {});
  const onLatencyModeChange = mock(() => {});
  const renderPicker = mock(
    (props: ModelPickerContentProps): ReactNode => (
      <button
        onClick={() => {
          props.onModelChange("second");
          props.onClose();
        }}
      >
        {props.model}
      </button>
    ),
  );
  const rendered = await renderComponent(
    <ModelPickerSheet
      open
      model="first"
      effort="medium"
      latencyMode="standard"
      {...{ renderPicker, onClose, onModelChange, onEffortChange, onLatencyModeChange }}
    />,
  );
  try {
    expect(renderPicker).toHaveBeenCalledWith(
      expect.objectContaining({
        open: true,
        model: "first",
        effort: "medium",
        latencyMode: "standard",
        onEffortChange,
        onLatencyModeChange,
      }),
    );
    await act(() => rendered.container.querySelector("button")!.click());
    expect(onModelChange).toHaveBeenCalledWith("second");
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await rendered.unmount();
  }
});
