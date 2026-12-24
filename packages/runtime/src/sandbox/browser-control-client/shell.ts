import { BrowserControlProtocolError } from "./errors";

export function curlConfigQuote(value: string): string {
  if (/[\r\n\0]/u.test(value)) throw new BrowserControlProtocolError("curl value is invalid");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
