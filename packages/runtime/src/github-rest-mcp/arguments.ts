import { MAX_TEXT } from "./constants";
import { GitHubRestInputError } from "./errors";

export function requiredString(value: unknown, name: string, max: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new GitHubRestInputError(`${name} is invalid`);
  }
  return value;
}

export function optionalString(value: unknown, name: string, max: number): string | undefined {
  return value === undefined ? undefined : requiredString(value, name, max);
}

/** Markdown text such as a body or commit message: tabs and line breaks are kept. */
export function requiredText(value: unknown, name: string, max: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new GitHubRestInputError(`${name} is invalid`);
  }
  return value;
}

export function optionalText(value: unknown, name: string, max: number): string | undefined {
  return value === undefined ? undefined : requiredText(value, name, max);
}

export function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new GitHubRestInputError(`${name} is invalid`);
  return value;
}

export function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new GitHubRestInputError(`${name} is invalid`);
  return value;
}

export function optionalPositiveInteger(
  value: unknown,
  name: string,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = positiveInteger(value, name);
  if (parsed > max) throw new GitHubRestInputError(`${name} is invalid`);
  return parsed;
}

export function optionalEnum<T extends string>(
  value: unknown,
  name: string,
  values: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !values.includes(value as T))
    throw new GitHubRestInputError(`${name} is invalid`);
  return value as T;
}

function requiredEnum<T extends string>(value: unknown, name: string, values: readonly T[]): T {
  const parsed = optionalEnum(value, name, values);
  if (parsed === undefined) throw new GitHubRestInputError(`${name} is invalid`);
  return parsed;
}

export function optionalStringArray(
  value: unknown,
  name: string,
  maxItems: number,
  maxLength: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems)
    throw new GitHubRestInputError(`${name} is invalid`);
  return value.map((entry) => requiredString(entry, name, maxLength));
}

export function requiredBranchRef(value: unknown): string {
  const ref = requiredString(value, "ref", 512);
  if (!ref.startsWith("refs/heads/") || ref.includes("..") || ref.endsWith("/"))
    throw new GitHubRestInputError("ref must be a new refs/heads/* ref");
  return ref;
}

export function requiredSha(value: unknown): string {
  const sha = requiredString(value, "sha", 40);
  if (!/^[0-9a-f]{40}$/iu.test(sha))
    throw new GitHubRestInputError("sha must be an exact commit SHA");
  return sha.toLowerCase();
}

export function optionalSha(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  const sha = requiredString(value, name, 40);
  if (!/^[0-9a-f]{40}$/iu.test(sha))
    throw new GitHubRestInputError(`${name} must be an exact commit SHA`);
  return sha.toLowerCase();
}

export function repositoryPath(value: string): string {
  const parts = value.split("/");
  if (value.startsWith("/") || parts.some((part) => !part || part === "." || part === ".."))
    throw new GitHubRestInputError("path must be repository-relative");
  return value;
}

export function encodeRepositoryPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function encodeGitRef(ref: string): string {
  const normalized = ref.replace(/^refs\//u, "");
  if (!normalized || normalized.includes("..")) throw new GitHubRestInputError("ref is invalid");
  return normalized.split("/").map(encodeURIComponent).join("/");
}

export function compact(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

export function requireMutationFields(input: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(input).length === 0)
    throw new GitHubRestInputError("At least one update field is required");
  return input;
}

export function reviewSubmissionBody(args: Record<string, unknown>): Record<string, unknown> {
  const event = requiredEnum(args.event, "event", ["COMMENT", "APPROVE", "REQUEST_CHANGES"]);
  const body = optionalText(args.body, "body", MAX_TEXT);
  if ((event === "COMMENT" || event === "REQUEST_CHANGES") && !body) {
    throw new GitHubRestInputError(`body is required when event is ${event}`);
  }
  return compact({
    event,
    body,
    commit_id: optionalSha(args.commitId, "commitId"),
  });
}
