import { MAX_PAGE_SIZE } from "./constants";
import { GmailRestInputError } from "./errors";
import { formatMailbox } from "./mailboxes";

export function boundedPageSize(value: unknown): number {
  if (value === undefined) return 20;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_PAGE_SIZE) {
    throw new GmailRestInputError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return value as number;
}

export function labelPageOffset(value: unknown): number {
  const token = optionalString(value, "pageToken", 4_096);
  if (!token) return 0;
  const match = /^opengeni-rest:(0|[1-9][0-9]{0,8})$/u.exec(token);
  if (!match) {
    throw new GmailRestInputError("pageToken is invalid for the Gmail REST adapter");
  }
  return Number(match[1]);
}

export function requiredId(value: unknown, name: string): string {
  return requiredString(value, name, 256);
}

export function requiredString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new GmailRestInputError(
      `${name} must be a non-empty string of at most ${max} characters`,
    );
  }
  return value;
}

export function optionalString(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) {
    throw new GmailRestInputError(`${name} must be a string of at most ${max} characters`);
  }
  return value;
}

export function requiredStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxChars: number,
) {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) {
    throw new GmailRestInputError(`${name} must contain 1-${maxItems} strings`);
  }
  return value.map((entry, index) => requiredString(entry, `${name}[${index}]`, maxChars));
}

export function optionalEmailArray(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.length === 0) return [];
  const entries = requiredStringArray(value, name, 100, 320);
  return entries.map(formatMailbox);
}

export function optionalStrings(value: unknown, name: string): string[] {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return [];
  return [...new Set(requiredStringArray(value, name, 100, 256))];
}

export function booleanArg(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new GmailRestInputError(`${name} must be boolean`);
  return value;
}

export function enumArg(
  value: unknown,
  name: string,
  values: readonly string[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !values.includes(value))
    throw new GmailRestInputError(`${name} is invalid`);
  return value;
}
