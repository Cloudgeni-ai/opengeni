import { sql } from "drizzle-orm";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";

export type PersonalGitHubRepositoryPermissions = {
  pull: boolean;
  push: boolean;
  admin: boolean;
  maintain: boolean;
  triage: boolean;
};

export type PersonalGitHubSelectedRepositoryRecord = {
  repositoryId: string;
  fullName: string;
  canonicalUrl: string;
  defaultBranch: string;
  visibility: "public" | "private" | "internal";
  private: boolean;
  archived: boolean;
  disabled: boolean;
  permissions: PersonalGitHubRepositoryPermissions;
  selectedAccess: "read" | "write";
  selectionGeneration: number;
  selectedAt: string;
  lastVerifiedAt: string;
};

export type PersonalGitHubRepositorySelectionState = {
  connectionAuthorityGeneration: number;
  credentialBindingId: string;
  providerPrincipalId: string;
  selectionGeneration: number;
  /** "All my repositories": null keeps only `repositories`. */
  allRepositoriesAccess: "read" | "write" | null;
  /**
   * The selection generation at which All my repositories was last turned
   * on, off or changed. Work accepted under the mode before it stays stopped.
   */
  allRepositoriesGeneration?: number | null | undefined;
  repositories: PersonalGitHubSelectedRepositoryRecord[];
};

export type PersonalGitHubVerifiedRepositoryInput = Omit<
  PersonalGitHubSelectedRepositoryRecord,
  "selectionGeneration" | "selectedAt"
>;

export type PersonalGitHubRepositorySelectionMutationInput = {
  accountId: string;
  originWorkspaceId: string;
  subjectId: string;
  connectionId: string;
  expectedConnectionAuthorityGeneration: number;
  expectedSelectionGeneration: number;
  idempotencyKey: string;
  repositories: PersonalGitHubVerifiedRepositoryInput[];
  /** Set "All my repositories" with the list (null turns it off); omitted keeps the mode. */
  allRepositoriesAccess?: "read" | "write" | null;
};

export class PersonalGitHubRepositorySelectionChangedError extends Error {
  readonly code = "PERSONAL_GITHUB_REPOSITORY_SELECTION_CHANGED";

  constructor() {
    super("The personal GitHub repository selection changed");
    this.name = "PersonalGitHubRepositorySelectionChangedError";
  }
}

export class PersonalGitHubRepositorySelectionIdempotencyError extends Error {
  readonly code = "PERSONAL_GITHUB_REPOSITORY_IDEMPOTENCY_KEY_REUSED";

  constructor() {
    super("The personal GitHub repository idempotency key was reused");
    this.name = "PersonalGitHubRepositorySelectionIdempotencyError";
  }
}

export class PersonalGitHubRepositorySelectionUnavailableError extends Error {
  readonly code = "PERSONAL_GITHUB_REPOSITORY_SELECTION_UNAVAILABLE";

  constructor() {
    super("The personal GitHub repository selection is unavailable");
    this.name = "PersonalGitHubRepositorySelectionUnavailableError";
  }
}

function personalGitHubRepositorySelectionStateFromDatabase(
  value: unknown,
): PersonalGitHubRepositorySelectionState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.repositories)) return null;
  return {
    connectionAuthorityGeneration: Number(record.connectionAuthorityGeneration),
    credentialBindingId: String(record.credentialBindingId),
    providerPrincipalId: String(record.providerPrincipalId),
    selectionGeneration: Number(record.selectionGeneration),
    allRepositoriesAccess:
      record.allRepositoriesAccess === "read" || record.allRepositoriesAccess === "write"
        ? record.allRepositoriesAccess
        : null,
    allRepositoriesGeneration:
      record.allRepositoriesGeneration === null || record.allRepositoriesGeneration === undefined
        ? null
        : Number(record.allRepositoriesGeneration),
    repositories: record.repositories.map((item) => {
      const repository = item as Record<string, unknown>;
      return {
        repositoryId: String(repository.repositoryId),
        fullName: String(repository.fullName),
        canonicalUrl: String(repository.canonicalUrl),
        defaultBranch: String(repository.defaultBranch),
        visibility: repository.visibility as "public" | "private" | "internal",
        private: repository.private === true,
        archived: repository.archived === true,
        disabled: repository.disabled === true,
        permissions: repository.permissions as PersonalGitHubRepositoryPermissions,
        selectedAccess: repository.selectedAccess as "read" | "write",
        selectionGeneration: Number(repository.selectionGeneration),
        selectedAt: String(repository.selectedAt),
        lastVerifiedAt: String(repository.lastVerifiedAt),
      };
    }),
  };
}

export async function getPersonalGitHubRepositorySelectionState(
  db: Database,
  input: {
    accountId: string;
    originWorkspaceId: string;
    subjectId: string;
    connectionId: string;
  },
): Promise<PersonalGitHubRepositorySelectionState | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.originWorkspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.subjectId);
      const rows = await scopedDb.execute(sql<{ state: unknown }>`
        select get_self_personal_github_repository_selection(
          ${input.accountId}::uuid,
          ${input.originWorkspaceId}::uuid,
          ${input.subjectId},
          ${input.connectionId}::uuid
        ) as state
      `);
      return personalGitHubRepositorySelectionStateFromDatabase(
        (rows as unknown as Array<{ state?: unknown }>)[0]?.state,
      );
    },
  );
}

async function mutatePersonalGitHubRepositorySelections(
  db: Database,
  input: PersonalGitHubRepositorySelectionMutationInput,
  verifyOnly: boolean,
): Promise<PersonalGitHubRepositorySelectionState> {
  try {
    const result = await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.originWorkspaceId },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.subjectId);
        const rows = await scopedDb.execute(sql<{ state: unknown }>`
          select mutate_self_personal_github_repository_selection(
            ${input.accountId}::uuid,
            ${input.originWorkspaceId}::uuid,
            ${input.subjectId},
            ${input.connectionId}::uuid,
            ${input.expectedConnectionAuthorityGeneration},
            ${input.expectedSelectionGeneration},
            ${input.idempotencyKey},
            ${JSON.stringify(
              input.allRepositoriesAccess === undefined
                ? input.repositories
                : {
                    repositories: input.repositories,
                    allRepositoriesAccess: input.allRepositoriesAccess,
                  },
            )}::jsonb,
            ${verifyOnly}
          ) as state
        `);
        return personalGitHubRepositorySelectionStateFromDatabase(
          (rows as unknown as Array<{ state?: unknown }>)[0]?.state,
        );
      },
    );
    if (!result) throw new PersonalGitHubRepositorySelectionUnavailableError();
    return result;
  } catch (error) {
    if (
      error instanceof PersonalGitHubRepositorySelectionUnavailableError ||
      error instanceof PersonalGitHubRepositorySelectionChangedError ||
      error instanceof PersonalGitHubRepositorySelectionIdempotencyError
    ) {
      throw error;
    }
    const state = nestedPostgresSqlState(error);
    if (state === "23505") throw new PersonalGitHubRepositorySelectionIdempotencyError();
    if (state === "40001") throw new PersonalGitHubRepositorySelectionChangedError();
    if (state === "42501") throw new PersonalGitHubRepositorySelectionUnavailableError();
    throw error;
  }
}

export async function replacePersonalGitHubRepositorySelections(
  db: Database,
  input: PersonalGitHubRepositorySelectionMutationInput,
): Promise<PersonalGitHubRepositorySelectionState> {
  return await mutatePersonalGitHubRepositorySelections(db, input, false);
}

export async function verifyPersonalGitHubRepositorySelections(
  db: Database,
  input: PersonalGitHubRepositorySelectionMutationInput,
): Promise<PersonalGitHubRepositorySelectionState> {
  return await mutatePersonalGitHubRepositorySelections(db, input, true);
}
