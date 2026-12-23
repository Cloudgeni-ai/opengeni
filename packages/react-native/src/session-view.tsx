import { SingleSendWording } from "@opengeni/react/messages";
import { NativeSessionViewBody } from "./session-view/body";
import type { OpenGeniNativeSessionViewProps } from "./session-view/types";

export * from "./session-view/attachments";
export { SessionToolCallRow } from "./session-view/timeline-rows";
export type {
  NativeToolRenderer,
  NativeMessageRenderer,
  NativeTurnSummaryContext,
  NativeTurnSummaryResult,
  NativeTurnSummaryRenderer,
  NativeComposerActionContext,
  NativeComposerActionRenderer,
  NativeComposerRenderContext,
  NativeComposerRenderer,
  NativeComposerSurfaceContext,
  NativeComposerSurfaceRenderer,
  OpenGeniNativeSessionViewProps,
} from "./session-view/types";

/** One Send (`busySend: "steer"` without `offerQueue`) reads as waiting messages, with no Steer. */
export function OpenGeniNativeSessionView(props: OpenGeniNativeSessionViewProps) {
  return (
    <SingleSendWording enabled={props.controller.composer.singleSend === true}>
      <NativeSessionViewBody {...props} />
    </SingleSendWording>
  );
}
