import { userErrorText } from "../../ui/api-error";

export function errorText(error: unknown): string | undefined {
  return error instanceof Error ? userErrorText(error) : undefined;
}

export function isNotFound(error: Error | null): boolean {
  return Boolean(error && /not found|404/iu.test(error.message));
}
