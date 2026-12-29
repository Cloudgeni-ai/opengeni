import type { ModelRequest } from "@openai/agents";
import { createHash } from "node:crypto";
import { ANTHROPIC_WEB_SEARCH_TOOL_NAME, isHostedWebSearchTool } from "../anthropic-web-search";
import { claudeThinkingFingerprint } from "../opaque-reasoning-replay";
import { AnthropicProtocolError } from "./errors";
import { type Json, object, text } from "./values";

/**
 * Claude accepts only `[a-zA-Z0-9_-]` in tool call IDs. Calls recorded by
 * other providers may carry other characters. Such an
 * ID gets a stable, collision-safe Claude form; the call and its result map
 * to the same form, and an ID that is already valid passes through unchanged.
 */
export function anthropicToolUseId(id: string): string {
  if (/^[a-zA-Z0-9_-]+$/.test(id)) return id;
  const readable = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return `${readable}_${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

export function anthropicToolName(name: string, namespace?: string): string {
  if (!namespace && /^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name;
  const identity = JSON.stringify([namespace ?? null, name]);
  return "og_" + createHash("sha256").update(identity).digest("hex").slice(0, 60);
}

export function toolNames(
  request: ModelRequest,
): Map<string, { name: string; namespace?: string }> {
  const names = new Map<string, { name: string; namespace?: string }>();
  const add = (wireName: string, identity: { name: string; namespace?: string }) => {
    if (names.has(wireName)) throw new AnthropicProtocolError("Duplicate Claude wire tool name");
    names.set(wireName, identity);
  };
  for (const tool of request.tools)
    if (tool.type === "function")
      add(anthropicToolName(tool.name, tool.namespace), {
        name: tool.name,
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
      });
    else if (isHostedWebSearchTool(tool))
      // Claude's server tool owns this wire name; a function tool with the
      // same name would make every request ambiguous.
      add(ANTHROPIC_WEB_SEARCH_TOOL_NAME, { name: ANTHROPIC_WEB_SEARCH_TOOL_NAME });
  for (const handoff of request.handoffs)
    add(anthropicToolName(handoff.toolName), { name: handoff.toolName });
  return names;
}

function imageSource(value: unknown): Json {
  if (typeof value === "object" && value !== null) {
    const image = object(value);
    if (image.data !== undefined) {
      return {
        type: "base64",
        media_type: image.mediaType ?? "image/png",
        data:
          typeof image.data === "string" ? image.data : Buffer.from(image.data).toString("base64"),
      };
    }
    if (image.url) return imageSource(image.url);
    throw new AnthropicProtocolError(
      "Claude requires image bytes or a URL, not a provider file ID",
    );
  }
  const url = text(value, "image");
  const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([\s\S]+)$/.exec(url);
  if (data) return { type: "base64", media_type: data[1], data: data[2] };
  if (!/^https?:\/\//.test(url))
    throw new AnthropicProtocolError("Unsupported Claude image source");
  return { type: "url", url };
}

/** Every inline image block a message sends, in order, also those in tool results. */
export function inlineImageBlocks(blocks: Json[]): Json[] {
  return blocks.flatMap((block): Json[] => {
    if (block.type === "tool_result" && Array.isArray(block.content))
      return inlineImageBlocks(block.content);
    return block.type === "image" && block.source?.type === "base64" ? [block] : [];
  });
}

export function contentBlocks(
  value: unknown,
  options: {
    citations?: boolean;
    assistant?: boolean;
    isRefusedThinking?: (fingerprint: string | null) => boolean;
  } = {},
): Json[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  const blocks = Array.isArray(value) ? value : [value];
  return blocks.flatMap((entry): Json[] => {
    const block = object(entry);
    // History recorded while progress updates became assistant messages keeps
    // Claude's own signed thinking block on the message. It goes back exactly
    // as received, never as the summary text it was shown as.
    // One this provider refused is left out (see omitThinkingUnderOtherBinding).
    const signed = options.assistant ? block.providerData?.anthropic?.block : undefined;
    if (signed?.type === "thinking") {
      if (!options.isRefusedThinking?.(claudeThinkingFingerprint(signed)))
        return [structuredClone(object(signed))];
      return [];
    }
    if (["text", "input_text", "output_text", "refusal"].includes(block.type)) {
      const blockText = text(block.text ?? block.refusal, "text");
      // Claude rejects an empty text block. Other providers can record one (a
      // reply with no words), and it says nothing, so it is left out. A request
      // that held one was always refused, so no cached prefix changes.
      if (!blockText) return [];
      // Claude's own cited text is replayed with its citations exactly while
      // the cited searches are still native in this request.
      const citations = block.providerData?.anthropic?.citations;
      return [
        {
          type: "text",
          text: blockText,
          ...(options.citations && Array.isArray(citations) && citations.length
            ? { citations: structuredClone(citations) }
            : {}),
        },
      ];
    }
    if (["image", "input_image"].includes(block.type)) {
      return [
        {
          type: "image",
          source: imageSource(block.image ?? block.imageUrl ?? block.image_url),
        },
      ];
    }
    throw new AnthropicProtocolError(`Unsupported Claude content block: ${block.type}`);
  });
}
