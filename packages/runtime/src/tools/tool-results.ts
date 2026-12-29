import type { Tool } from "@openai/agents";
import type { filesystem } from "@openai/agents/sandbox";
import { withViewableHeifImages } from "../heif-image";
import { runWithToolCallCorrelation } from "../sandbox/op-correlation";
import { decodeValidatedViewImageDataUrl } from "../view-image-validation";

/**
 * Force a sandbox capability to emit its FUNCTION-transport tool variants instead
 * of the hosted ones, by dropping the model instance the SDK's transport
 * detection keys off. See {@link buildAgentCapabilities} for why (codex routes the
 * OpenAIResponsesModel to the ChatGPT backend, which rejects the hosted
 * `apply_patch` tool type). The SDK reads
 * hosted-vs-function ONLY from `_modelInstance` (set via `bindModel`); overriding
 * `bindModel` to discard the instance leaves `_modelInstance` undefined, so
 * `supportsApplyPatchTransport` / `supportsStructuredToolOutputTransport` return
 * false and `tools()` emits the function variants — `apply_patch` + text
 * `view_image` for filesystem. `bindModel` still returns the capability
 * so the SDK's bind chain (`.bind().bindRunAs().bindModel()`) is preserved.
 */
export function neutralizeStructuredToolTransport(capability: ReturnType<typeof filesystem>): void {
  // Use `this` (NOT a captured reference to `capability`): the SandboxAgent binds
  // via `cap.clone().bind(session).bindRunAs(runAs).bindModel(model, instance)` and
  // runs tools() on the object the CHAIN returns. Capability.clone() copies this
  // override onto the fresh per-run instance, so bindModel must operate on and
  // RETURN `this` (the clone) — a version that mutated/returned the ORIGINAL
  // capability leaves the clone (which .bind() set `_session` on) out of the chain,
  // so tools() runs on the unbound original and throws "Filesystem capability is
  // not bound to a SandboxSession". Dropping the model instance is all we need:
  // supportsApplyPatchTransport(undefined) is false → the function apply_patch.
  const forceFunctionTransport = function (this: Record<string, unknown>): unknown {
    this._modelInstance = undefined;
    return this;
  };
  (capability as unknown as { bindModel: typeof forceFunctionTransport }).bindModel =
    forceFunctionTransport;
}

/**
 * Bind the filesystem capability to a view of its session whose `view_image`
 * shows HEIC/HEIF photos as a JPEG, the format attached photos reach the model
 * in, so a photo looks the same whether it was attached or found in the
 * sandbox. Like {@link neutralizeStructuredToolTransport}, this is an own
 * property that `Capability.clone()` carries onto each per-run instance, and it
 * must bind and return `this`.
 */
export function showHeifImagesAsJpeg(capability: ReturnType<typeof filesystem>): void {
  const bind = capability.bind;
  const bindViewingHeif = function (this: typeof capability, session: unknown): unknown {
    return bind.call(
      this,
      (session && typeof session === "object"
        ? withViewableHeifImages(session)
        : session) as Parameters<typeof bind>[0],
    );
  };
  (capability as unknown as { bind: typeof bindViewingHeif }).bind = bindViewingHeif;
}

/**
 * Build the SandboxAgent capability set explicitly. The SDK default includes
 * its inline provider compaction capability; Opengeni deliberately omits it
 * because durable portable compaction owns the full history transition.
 */
/**
 * Wrap the shell capability's `exec_command` so its execution runs inside a
 * tool-call correlation context (op-correlation.ts): the SDK's tool machinery
 * passes `details.toolCall` (the model's function_call, with its durable
 * `callId`) into every function-tool `invoke`, and binding an
 * AsyncLocalStorage around the invocation makes that id visible to the sandbox
 * transport underneath — which mints the DURABLE op id `{callId}:{ordinal}`
 * (op-stream ruling B1). A re-dispatched turn re-executes the same
 * function_call with the same callId, so the transport's idempotent OpStart
 * ATTACHES to the already-running/completed op instead of re-running it.
 * Without a callId (no details on the invocation) the tool runs unwrapped and
 * the transport falls back to a random unique id — today's semantics.
 */
export function withExecOpCorrelation(tools: Tool<unknown>[]): Tool<unknown>[] {
  return tools.map((capabilityTool) => {
    if (capabilityTool.type !== "function" || capabilityTool.name !== "exec_command") {
      return capabilityTool;
    }
    const invoke = capabilityTool.invoke;
    return {
      ...capabilityTool,
      invoke: (runContext, input, details) => {
        const callId = details?.toolCall?.callId;
        if (!callId) {
          return invoke(runContext, input, details);
        }
        return runWithToolCallCorrelation(callId, () => invoke(runContext, input, details));
      },
    };
  });
}

/**
 * Codex and reviewed Responses-compatible Gateway routes accept ordinary
 * FUNCTION tools plus `input_image` content inside a function_call_output. The
 * SDK filesystem capability unnecessarily couples this choice
 * to hosted apply_patch support; when hosted tools are disabled it degrades
 * view_image to a giant text data URL, charging roughly one token per four
 * base64 characters. Re-wrap only successful data-URL results as a structured
 * image. Text errors remain text, and the tool itself remains a normal function.
 */
export function withStructuredViewImageFunctionResults(tools: Tool<unknown>[]): Tool<unknown>[] {
  return tools.map((capabilityTool) => {
    if (capabilityTool.type !== "function" || capabilityTool.name !== "view_image") {
      return capabilityTool;
    }
    const invoke = capabilityTool.invoke;
    return {
      ...capabilityTool,
      invoke: async (runContext, input, details) => {
        const output = await invoke(runContext, input, details);
        const dataUrl =
          typeof output === "string"
            ? output
            : output &&
                typeof output === "object" &&
                typeof (output as { text?: unknown }).text === "string"
              ? (output as { text: string }).text
              : null;
        if (!dataUrl?.startsWith("data:image/")) return output;
        const validated = decodeValidatedViewImageDataUrl(dataUrl);
        const declaredMediaType = validated?.declaredMediaType ?? "unknown";
        const canonicalDeclaredMediaType =
          declaredMediaType === "image/jpg" ? "image/jpeg" : declaredMediaType;
        if (!validated || canonicalDeclaredMediaType !== validated.actualMediaType) {
          return `view_image returned unsupported or invalid image bytes (${declaredMediaType}). Convert the file to PNG, JPEG, or WebP and call view_image again.`;
        }
        return { type: "image" as const, image: { url: dataUrl } };
      },
    };
  });
}

/** Remove filesystem tools whose successful output necessarily contains pixels. */
export function withoutImageInputTools(tools: Tool<unknown>[]): Tool<unknown>[] {
  return tools.filter(
    (capabilityTool) => capabilityTool.type !== "function" || capabilityTool.name !== "view_image",
  );
}
