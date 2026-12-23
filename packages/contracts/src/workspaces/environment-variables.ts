import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const EnvironmentVariableName = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^[A-Z][A-Z0-9_]*$/).max(128),
);

export type EnvironmentVariableName = z.infer<typeof EnvironmentVariableName>;

export const RESERVED_ENVIRONMENT_VARIABLE_NAMES = [
  "HOME",
  "PATH",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "IFS",
  "ENV",
  "BASH_ENV",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "PERL5LIB",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "AZURE_DEVOPS_EXT_PAT",
  "GIT_ASKPASS",
  "GIT_TERMINAL_PROMPT",
] as const;

export const RESERVED_ENVIRONMENT_VARIABLE_PREFIXES = [
  "OPENGENI_",
  "GIT_CONFIG_",
  "GIT_AUTHOR_",
  "GIT_COMMITTER_",
  "LD_",
  "DYLD_",
] as const;

/**
 * Refuses a request that still sends a removed field, instead of silently
 * dropping it: the field changed behaviour when it was removed, so a caller
 * relying on it must find out.
 */
export function rejectingRemovedFields<T extends z.ZodTypeAny>(
  removed: readonly string[],
  schema: T,
) {
  return z.preprocess(
    (input) =>
      input && typeof input === "object" && removed.some((key) => Object.hasOwn(input, key))
        ? null
        : input,
    schema,
  );
}

export function environmentVariableNameReservation(
  name: string,
): { kind: "exact" | "prefix"; value: string } | null {
  if ((RESERVED_ENVIRONMENT_VARIABLE_NAMES as readonly string[]).includes(name)) {
    return { kind: "exact", value: name };
  }
  const prefix = RESERVED_ENVIRONMENT_VARIABLE_PREFIXES.find((candidate) =>
    name.startsWith(candidate),
  );
  return prefix ? { kind: "prefix", value: prefix } : null;
}
