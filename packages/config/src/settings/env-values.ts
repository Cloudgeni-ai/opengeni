import {
  FirstPartyMcpToolName,
  type FirstPartyMcpToolName as FirstPartyMcpToolNameType,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const registryId = /^[A-Za-z0-9_-]+$/;

export const EnvBoolean = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n", "off"].includes(normalized)) {
    return false;
  }
  return value;
}, z.boolean());

/** An absolute http(s) URL that is safe to render as a browser link. */
export const PublicHttpUrl = z
  .string()
  .url()
  .max(2_048)
  .refine((value) => /^https?:\/\//iu.test(value), "must be an http(s) URL");

export const EnvGoalIdleBackoffMs = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const source = value.trim();
  if (!source) return undefined;
  return source.split(",").map((entry) => {
    const trimmed = entry.trim();
    return trimmed === "" ? Number.NaN : Number(trimmed);
  });
}, z.array(z.number().int().nonnegative()).min(1, "OPENGENI_GOAL_IDLE_BACKOFF_MS must list at least one delay in milliseconds").readonly());

/** The one entry of an Azure OpenAI resource list that allows every resource. */
export const EVERY_AZURE_OPENAI_RESOURCE = "*";

/**
 * Comma-separated Azure OpenAI resource names (the NAME in
 * `NAME.openai.azure.com`), or `*` alone for every resource. Blank or unset
 * leaves the list unset.
 */
export const EnvAzureOpenAIResourceNames = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    return source.split(",").map((entry) => entry.trim().toLowerCase());
  },
  z
    .array(
      z
        .string()
        .regex(
          /^(?:\*|[a-z0-9][a-z0-9-]{0,62})$/u,
          "Azure OpenAI resource names are letters, digits and dashes, like contoso-ai, or * alone for every resource",
        ),
    )
    .min(1)
    .refine(
      (names) => names.length === 1 || !names.includes(EVERY_AZURE_OPENAI_RESOURCE),
      "use either * or a list of Azure OpenAI resource names, not both",
    )
    .readonly()
    .optional(),
);

/** Comma-separated Modal region selectors (for example `eu` or
 * `us-east-1,us-west-2`). Blank or unset keeps Modal's own placement. */
export const EnvModalRegions = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    return source.split(",").map((entry) => entry.trim().toLowerCase());
  },
  z
    .array(
      z
        .string()
        .regex(
          /^[a-z][a-z0-9-]{0,62}$/u,
          "OPENGENI_MODAL_REGIONS entries must be Modal region names such as eu or us-east-1",
        ),
    )
    .min(1)
    .refine((regions) => new Set(regions).size === regions.length, {
      message: "OPENGENI_MODAL_REGIONS must not repeat a region",
    })
    .readonly()
    .optional(),
);

/** `{"<workspace id>": bytes}`: per-workspace retained-image limits. */
export const EnvRetainedImageWorkspaceQuotaOverrides = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      return value;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
    return Object.fromEntries(
      Object.entries(parsed).map(([workspaceId, bytes]) => [workspaceId.toLowerCase(), bytes]),
    );
  },
  z
    .record(z.string().uuid(), z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER))
    .default({}),
);

export const EnvFirstPartyMcpTools = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const source = value.trim();
    if (!source) return undefined;
    if (source.startsWith("[")) {
      try {
        return JSON.parse(source);
      } catch {
        return value;
      }
    }
    return source.split(",").map((entry) => entry.trim());
  },
  z
    .array(FirstPartyMcpToolName)
    .superRefine((tools, context) => {
      const seen = new Set<FirstPartyMcpToolNameType>();
      for (const [index, tool] of tools.entries()) {
        if (seen.has(tool)) {
          context.addIssue({
            code: "custom",
            message: "first-party MCP tool lists must not contain duplicates",
            path: [index],
          });
        }
        seen.add(tool);
      }
    })
    .optional(),
);

const variablesRead = new Map<string, boolean>();

/** Environment variables read so far, and whether each held a value. */
export function environmentVariablesRead(): ReadonlyMap<string, boolean> {
  return variablesRead;
}

/** A variable exactly as set, for settings where set-but-empty has a meaning. */
export function environmentValue(name: string, source: NodeJS.ProcessEnv): string | undefined {
  const value = source[name];
  variablesRead.set(name, Boolean(value?.trim()));
  return value;
}

export function optionalEnvironmentValue(
  name: string,
  source: NodeJS.ProcessEnv,
): string | undefined {
  const value = environmentValue(name, source);
  return value && value.trim().length > 0 ? value : undefined;
}

export function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function uniqueEnvNames(raw: string[], fieldName: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of raw) {
    if (!envName.test(name)) {
      throw new Error(`${fieldName} contains invalid variable name ${name}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export function uniqueValues(raw: string[]): string[] {
  return [...new Set(raw.filter(Boolean))];
}

export function parseGcsCredentialsJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON must be valid JSON: ${message}`, {
      cause: error,
    });
  }
}

/** Runs a parser whose own error does not say which variable it read. */
export function namingSetting<T>(variable: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new Error(`${variable} is not valid: ${errorMessage(error)}`, { cause: error });
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
