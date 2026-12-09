import { expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import type { MessageMenuSurfaceProps } from "../src/timeline/message-menu-surface";
import type { ModelPickerContentProps } from "../src/timeline/model-picker";
import type { ModelPickerTriggerProps } from "../src/timeline/model-picker-trigger";
import type { ComposerPillProps } from "../src/timeline/composer";

const share = mock(async () => ({ action: "sharedAction" }));
let menuAvailable = true;
let menu: MessageMenuSurfaceProps | undefined;
let pickerTrigger: ModelPickerTriggerProps | undefined;
mock.module("../src/timeline/model-picker-trigger", () => ({
  hasSystemModelMenu: () => true,
  ModelPickerTrigger(props: ModelPickerTriggerProps) {
    pickerTrigger = props;
    return props.children;
  },
}));
mock.module("../src/timeline/composer", () => ({
  ComposerPill({ onPress, renderTrigger }: ComposerPillProps) {
    return renderTrigger ? (
      renderTrigger(<span>Model</span>)
    ) : (
      <button onClick={onPress}>Model</button>
    );
  },
}));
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
const { ComposerModelPicker, ModelPickerSheet } = await import("../src/timeline/model-picker");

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

test("the composer presents the native menu and routes model actions through the same selection callbacks", async () => {
  const onModelChange = mock((_id: string) => {});
  const onEffortChange = mock(() => {});
  const onLatencyModeChange = mock(() => {});
  const onSelectionFeedback = mock(() => {});
  const props = {
    pill: { label: "Example" },
    model: "gpt-5",
    effort: "medium" as const,
    latencyMode: "standard" as const,
    models: ["gpt-5", "gpt-5-mini"].map((id) => ({
      id,
      label: id,
      provider: "openai",
      providerLabel: "OpenAI",
      api: "responses" as const,
    })),
    onModelChange,
    onEffortChange,
    onLatencyModeChange,
    onSelectionFeedback,
  };
  const rendered = await renderComponent(<ComposerModelPicker {...props} />);
  try {
    const actions = pickerTrigger?.actions.flatMap((action) => action.subactions ?? [action]);
    expect(actions).toContainEqual(expect.objectContaining({ id: "model:gpt-5", state: "on" }));
    expect(actions).toContainEqual(expect.objectContaining({ id: "catalog" }));
    await act(() => pickerTrigger?.onAction("model:gpt-5-mini"));
    expect(onModelChange).toHaveBeenCalledWith("gpt-5-mini");
    expect(onEffortChange).toHaveBeenCalledTimes(1);
    expect(onSelectionFeedback).toHaveBeenCalledTimes(1);
  } finally {
    await rendered.unmount();
  }
  pickerTrigger = undefined;
  const renderPicker = mock(({ open }: ModelPickerContentProps) => <p>{String(open)}</p>);
  const hosted = await renderComponent(
    <ComposerModelPicker {...props} renderPicker={renderPicker} />,
  );
  try {
    await act(() => hosted.container.querySelector("button")!.click());
    expect(pickerTrigger).toBeUndefined();
    expect(renderPicker).toHaveBeenCalledWith(
      expect.objectContaining({ open: true, onModelChange }),
    );
  } finally {
    await hosted.unmount();
  }
});
