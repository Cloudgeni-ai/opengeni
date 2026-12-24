import { AnthropicProtocolError } from "./errors";

export type Json = Record<string, any>;

export type Message = { role: "user" | "assistant" | "system"; content: Json[] };

export function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AnthropicProtocolError("Expected an object in the Claude protocol");
  }
  return value as Json;
}

export function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new AnthropicProtocolError(`Missing Claude ${field}`);
  return value;
}
