/** Shared, side-effect-free migration phase contract for the runner and lint. */
import { splitStatements, stripComments } from "./migration-sql";
export type MigrationPhase = "pre" | "maintenance" | "post";
export type MigrationDeploymentMode = "rolling" | "maintenance" | "unclassified";
export type MigrationPhases = Record<MigrationPhase, string[]>;

/** A conservative posture classification, not a general rolling-safety proof.
 * Unknown/dynamic statements stay in the maintenance span rather than guessing.
 * TODO: relax only after forward-compatible readiness is deployed as
 * the OLD production binary; shipping it in the same release is not sufficient.
 */
export function ordinaryMigrationIsPostureInert(sqlText: string): boolean {
  const postureChange =
    /\b(?:CREATE\s+(?:(?:OR\s+REPLACE|UNLOGGED|TEMP(?:ORARY)?)\s+)?(?:TABLE|FUNCTION|PROCEDURE|SCHEMA|VIEW|MATERIALIZED\s+VIEW)|GRANT|REVOKE|ALTER\b[\s\S]*?\bOWNER|ROW\s+LEVEL\s+SECURITY|(?:CREATE|ALTER|DROP)\s+POLICY|ALTER\s+DEFAULT\s+PRIVILEGES|SECURITY\s+DEFINER|DROP\s+(?:FUNCTION|PROCEDURE|TABLE))\b/i;
  return splitStatements(sqlText).every((statement) => {
    const text = stripComments(statement).trim();
    if (!text) return true;
    if (postureChange.test(text)) return false;
    if (
      /^ALTER\s+TABLE\b[\s\S]*\b(?:RENAME\s+TO|SET\s+SCHEMA|INHERIT|(?:ATTACH|DETACH)\s+PARTITION)\b/i.test(
        text,
      )
    )
      return false;
    if (/^SET\s+(?:(?:LOCAL|SESSION)\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i.test(text))
      return false;
    // DO/CALL/EXECUTE and unknown statement forms may hide dynamic DDL. They
    // are intentionally not admitted even if no literal posture keyword occurs.
    // SELECT/CTEs can call arbitrary routines too; admit only literal SELECTs.
    if (/^SELECT\s+(?:\d+|TRUE|FALSE|NULL)\s*;?$/i.test(text)) return true;
    return /^(?:ALTER\s+(?:TABLE|INDEX)|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|INSERT|UPDATE|DELETE|SET|RESET)\b/i.test(
      text,
    );
  });
}

export function migrationDeploymentMode(sqlText: string): MigrationDeploymentMode {
  const firstLine = sqlText.replaceAll("\r\n", "\n").split("\n", 1)[0]?.trim();
  if (firstLine === "-- deployment-mode: rolling") return "rolling";
  if (firstLine === "-- deployment-mode: maintenance") return "maintenance";
  return "unclassified";
}

export const RELEASE_DIRECTIVE = /^-- opengeni:(pre-release|post-release)$/;

const EXTENSION_REQUIREMENT_PREFIX = /^-- opengeni:requires-extension\b/;
const EXTENSION_REQUIREMENT =
  /^-- opengeni:requires-extension ([a-z_][a-z0-9_]*)>=(\d+(?:\.\d+)*)$/;

/** A leading-comment line that the requirement parser owns, valid or not. */
export function isExtensionRequirementLine(line: string): boolean {
  return EXTENSION_REQUIREMENT_PREFIX.test(line.trim());
}

export interface MigrationExtensionRequirement {
  extension: string;
  minimumVersion: string;
}

/**
 * `-- opengeni:requires-extension <name>>=<version>` in the leading comment
 * block (on line 2 of an ordinary file, below the execution directive of a
 * concurrent-index or batched-backfill file). Until the database has that
 * extension at that version or later, the runner leaves the file unapplied and
 * moves on; the first run after an upgrade applies it. Only rolling files may
 * carry it, because such a file can run in any later release.
 */
export function migrationExtensionRequirement(
  file: string,
  sqlText: string,
): MigrationExtensionRequirement | null {
  let requirement: MigrationExtensionRequirement | null = null;
  for (const [index, raw] of sqlText.replaceAll("\r\n", "\n").split("\n").entries()) {
    const line = raw.trim();
    if (line && !line.startsWith("--")) break;
    if (index === 0 || !isExtensionRequirementLine(line)) continue;
    const match = EXTENSION_REQUIREMENT.exec(line);
    if (!match) {
      throw new Error(
        `${file}: malformed requirement; write -- opengeni:requires-extension <name>>=<version>`,
      );
    }
    if (requirement) throw new Error(`${file}: only one opengeni:requires-extension is allowed`);
    requirement = { extension: match[1]!, minimumVersion: match[2]! };
  }
  if (requirement && migrationDeploymentMode(sqlText) !== "rolling") {
    throw new Error(`${file}: opengeni:requires-extension needs -- deployment-mode: rolling`);
  }
  return requirement;
}

/** Numeric dotted comparison; a non-numeric tail in a part (0.8.0-dev) is ignored. */
export function compareExtensionVersions(left: string, right: string): number {
  const parts = (version: string) => version.split(".").map((part) => parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Only real directive lines in the leading comment block, never SQL strings. */
export function migrationReleaseDirectives(sqlText: string): Set<string> {
  const markers = new Set<string>();
  for (const raw of sqlText.replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (line && !line.startsWith("--")) break;
    const match = RELEASE_DIRECTIVE.exec(line);
    if (match) markers.add(match[1]!);
  }
  return markers;
}

const REQUIRES_EARLIER_RELEASE = /^-- requires-earlier-release: (\S+\.sql)$/;

/**
 * Migrations a release must have shipped, and that release must have run here,
 * before this one may apply while Opengeni is in use. Only lines in the leading
 * comment block count.
 */
export function migrationRequiredEarlierReleases(sqlText: string): string[] {
  const required: string[] = [];
  for (const raw of sqlText.replaceAll("\r\n", "\n").split("\n")) {
    const line = raw.trim();
    if (line && !line.startsWith("--")) break;
    if (!line.startsWith("-- requires-earlier-release:")) continue;
    const match = REQUIRES_EARLIER_RELEASE.exec(line);
    if (!match) throw new Error(`Malformed migration header: ${line}`);
    required.push(match[1]!);
  }
  return required;
}

export function parseMigrationPhase(value: string | undefined): MigrationPhase {
  if (value === undefined) return "post";
  if (value === "pre" || value === "maintenance" || value === "post") return value;
  throw new Error(
    `Invalid migration phase ${JSON.stringify(value)}; expected pre, maintenance or post`,
  );
}

/** Both CLI spellings work; an explicit flag takes precedence over the env. */
export function migrationPhaseFromArgs(
  args: readonly string[],
  environmentPhase: string | undefined,
): MigrationPhase {
  const index = args.findIndex((arg) => arg === "--phase" || arg.startsWith("--phase="));
  if (index === -1) return parseMigrationPhase(environmentPhase);
  const arg = args[index]!;
  return parseMigrationPhase(arg === "--phase" ? (args[index + 1] ?? "") : arg.slice(8));
}

/** Input is the database's pending set in file order, not the whole ledger. */
export function partitionMigrationPhases(
  pending: readonly {
    name: string;
    deploymentMode: MigrationDeploymentMode;
    preReleaseEligible: boolean;
    postReleaseEligible: boolean;
  }[],
): MigrationPhases {
  let postStart = pending.length;
  while (
    postStart > 0 &&
    pending[postStart - 1]!.deploymentMode === "rolling" &&
    pending[postStart - 1]!.postReleaseEligible
  )
    postStart--;
  let preEnd = 0;
  while (
    preEnd < postStart &&
    pending[preEnd]!.deploymentMode === "rolling" &&
    pending[preEnd]!.preReleaseEligible
  )
    preEnd++;
  return {
    pre: pending.slice(0, preEnd).map(({ name }) => name),
    maintenance: pending.slice(preEnd, postStart).map(({ name }) => name),
    post: pending.slice(postStart).map(({ name }) => name),
  };
}
