/**
 * Secret ask-card answers on the way in. Every surface that accepts an answer
 * (the events route, `session_human_input_respond`) prepares them here: the
 * value is generated when asked for, encrypted with the vault key and sized.
 * The prepared answers go to `acceptSessionHumanInputResponse`, which writes
 * them in the accept transaction; nothing here is stored or logged.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  generatePassword,
  SECRET_ANSWER_NOT_SAVED_CODE,
  secretNameKey,
  standardVaultFieldName,
  VAULT_LIMITS,
  type HumanInputNewSecretsVault,
  type HumanInputSecretAnswer,
  type SecretPrincipal,
  type SessionHumanInputRequest,
} from "@opengeni/contracts";
import {
  answerNotSavedMessage,
  externalAttributionForAuthorization,
  hasPermission,
  isVerifiedDelegatedHumanAuthorization,
  newSecretsVaultProblem,
  saveInNewSecretsVault,
  vaultItemNamed,
  type AccessGrantAuthorization,
} from "@opengeni/core";
import {
  encryptEnvironmentValue,
  endHumanInputAnswerSave,
  getHumanInputSecretDestinations,
  getSessionHumanInputRequest,
  startHumanInputAnswerSave,
  validateHumanInputResponse,
  VaultError,
  type AnswerNewSecretsVault,
  type Database,
  type PreparedSecretAnswer,
  type PreparedSecretValue,
  type SavedSecretAnswer,
  type VaultDbContext,
} from "@opengeni/db";
import {
  looksLikeSshPrivateKey,
  sshPublicKeyFromPrivateKey,
  type VaultProviderRegistry,
} from "@opengeni/vaults";

export type SecretAnswerSource = "human" | "agent";

export function isSignedInSecretAnswerer(authorization: AccessGrantAuthorization): boolean {
  return (
    authorization.canonicalManagedHumanSession ||
    authorization.canonicalLocalHumanSession ||
    isVerifiedDelegatedHumanAuthorization(authorization)
  );
}

/** An embedding host's verified asUser request can write its user's own vault,
 * without being treated as a native sign-in for other kinds of cards. */
export function canSavePrivateSecretAnswer(authorization: AccessGrantAuthorization): boolean {
  const { grant } = authorization;
  return (
    isSignedInSecretAnswerer(authorization) ||
    (hasPermission(grant.permissions, "secrets:personal", grant.permissionMode) &&
      externalAttributionForAuthorization(authorization, grant)?.actingMode === "external")
  );
}

/** Project save destinations for the viewer; never rewrite the frozen question or the event. */
export async function projectSecretAnswerTargets(
  db: Database,
  authorization: AccessGrantAuthorization,
  requests: SessionHumanInputRequest[],
): Promise<SessionHumanInputRequest[]> {
  const canSavePrivate = canSavePrivateSecretAnswer(authorization);
  const context = humanSecretWriteContext(authorization.grant);
  const byTurn = new Map<string, ReturnType<typeof getHumanInputSecretDestinations>>();
  return await Promise.all(
    requests.map(async (request) => {
      if (
        request.status !== "pending" ||
        !request.questions.some((question) => question.kind === "secret")
      ) {
        return request;
      }
      let read = byTurn.get(request.turnId);
      if (!read) {
        read = getHumanInputSecretDestinations(db, context, request);
        byTurn.set(request.turnId, read);
      }
      const { saveTargets, newSecretsVault: chosen } = await read;
      if (!canSavePrivate || !chosen) {
        return {
          ...request,
          secretSaveTargets: saveTargets.filter((target) => target !== "user" || canSavePrivate),
        };
      }
      const names = request.questions.flatMap((question) => question.secret?.item ?? []);
      const inPrivate = await privateItemNames(db, context, chosen, names);
      const newSecretsVault: HumanInputNewSecretsVault = {
        name: chosen.name,
        questionIds: request.questions
          .filter(
            (question) => question.secret && !inPrivate.has(secretNameKey(question.secret.item)),
          )
          .map((question) => question.id),
        problem: newSecretsVaultProblem(chosen),
      };
      return {
        ...request,
        // Only me is also offered when the turn can read just the chosen vault.
        secretSaveTargets:
          chosen.reachable && !saveTargets.includes("user")
            ? ["user" as const, ...saveTargets]
            : saveTargets,
        newSecretsVault,
      };
    }),
  );
}

/** The names among `names` that this person's Private vault already has, where the turn can read it. */
async function privateItemNames(
  db: Database,
  context: VaultDbContext,
  chosen: AnswerNewSecretsVault,
  names: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  const { privateVaultId } = chosen;
  if (!privateVaultId) return found;
  for (const name of new Map(names.map((each) => [secretNameKey(each), each])).values()) {
    if (await vaultItemNamed(db, context, privateVaultId, name)) found.add(secretNameKey(name));
  }
  return found;
}

/** An answer the chosen vault didn't take. The message is for the person who typed it. */
function answerNotSaved(message: string): VaultError {
  return new VaultError("secret_save_forbidden", message, { code: SECRET_ANSWER_NOT_SAVED_CODE });
}

/** One item to save and the answers it holds. */
type ItemAnswers = {
  answers: HumanInputSecretAnswer[];
  item: Parameters<typeof saveInNewSecretsVault>[1]["item"];
};

/** How long an answer waits for another one to the same question that is being saved. */
const OTHER_ANSWER_WAIT_MS = 30_000;

/**
 * What a refusal says when an answer was already saved in the chosen vault:
 * the accept can still refuse, for example another answer on the same card.
 */
export function refusedAfterSaveMessage(
  saved: readonly SavedSecretAnswer[],
  reason: string,
): string {
  const items = [...new Set(saved.map((answer) => answer.saved.itemName))];
  const names =
    items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0];
  return `${names} ${items.length > 1 ? "are" : "is"} already saved in ${saved[0]?.saved.vaultName}, but your answer was not accepted: ${reason.replace(/\.$/u, "")}. What you typed is still here.`;
}

/**
 * Save the Only me answers that belong in the connected vault this person
 * chose for new secrets, before the answer is accepted: that vault can't take
 * part in the accept transaction. Returns every answer, those saved here
 * without their value. A refusal throws and leaves the question open. When the
 * accept wouldn't take the answer anyway (settled, expired, not this person's),
 * nothing is saved here and the accept says so. One answer to a question is
 * saved at a time, across processes: the caller ends the save with `done` once
 * the accept is over.
 */
export async function saveAnswersInChosenVault(
  deps: { db: Database; encryptionKey: Uint8Array | null; providers: VaultProviderRegistry },
  authorization: AccessGrantAuthorization,
  input: {
    sessionId: string;
    requestId: string;
    response: unknown;
    answers: readonly HumanInputSecretAnswer[];
  },
): Promise<{
  saved: SavedSecretAnswer[];
  remaining: HumanInputSecretAnswer[];
  done: () => Promise<void>;
}> {
  const unchanged = { saved: [], remaining: [...input.answers], done: async () => {} };
  const onlyMe = input.answers.filter((answer) => answer.saveTo === "user" && !answer.vaultId);
  const ids = new Set(input.answers.map((answer) => answer.questionId));
  if (
    onlyMe.length === 0 ||
    ids.size !== input.answers.length ||
    !canSavePrivateSecretAnswer(authorization)
  )
    return unchanged;
  const context = humanSecretWriteContext(authorization.grant);
  const request = await getSessionHumanInputRequest(
    deps.db,
    context.workspaceId,
    input.sessionId,
    input.requestId,
  );
  if (
    request?.status !== "pending" ||
    (request.expiresAt !== null && Date.parse(request.expiresAt) <= Date.now())
  )
    return unchanged;
  const { newSecretsVault: chosen } = await getHumanInputSecretDestinations(
    deps.db,
    context,
    request,
  );
  if (!chosen) return unchanged;
  if (validateHumanInputResponse(request, input.response, ids).outcome !== "answered")
    return unchanged;

  // One item per name, however many of its fields the card asks for.
  const items = new Map<string, ItemAnswers>();
  for (const answer of onlyMe) {
    const spec = request.questions.find((question) => question.id === answer.questionId)?.secret;
    if (!spec) return unchanged;
    const { itemType: type, website, fieldKind: kind, field } = spec;
    const username = answer.username?.trim();
    for (const value of [answer.value, username]) assertValueSize(value ?? "");
    if (type === "ssh_key" && answer.generate) {
      throw new VaultError(
        "invalid_secret_name",
        "an SSH key question takes a pasted private key; generate key pairs with secret_save generateKey",
      );
    }
    // Bitwarden takes an SSH key only with its public key.
    const ssh =
      type === "ssh_key" &&
      standardVaultFieldName(type, field) === "private key" &&
      looksLikeSshPrivateKey(answer.value ?? "")
        ? sshPublicKeyFromPrivateKey(answer.value ?? "")
        : null;
    const key = secretNameKey(spec.item);
    const entry = items.get(key) ?? {
      answers: [],
      item: { name: spec.item, type, website, fields: [] },
    };
    items.set(key, {
      answers: [...entry.answers, answer],
      item: {
        ...entry.item,
        fields: [
          ...entry.item.fields,
          ...(username &&
          field.trim().toLowerCase() !== "username" &&
          !entry.item.fields.some((given) => given.name === "username")
            ? [{ name: "username", kind: "text" as const, value: username }]
            : []),
          {
            name: field,
            kind,
            ...(answer.generate ? { generate: answer.generate } : { value: answer.value ?? "" }),
          },
          ...(ssh
            ? [
                { name: "public key", kind: "text" as const, value: ssh.publicKey },
                { name: "fingerprint", kind: "text" as const, value: ssh.fingerprint },
              ]
            : []),
        ],
      },
    });
  }
  const inPrivate = await privateItemNames(
    deps.db,
    context,
    chosen,
    [...items.values()].map(({ item }) => item.name),
  );
  for (const key of inPrivate) items.delete(key);
  const [first] = items.values();
  if (!first) return unchanged;
  const problem = newSecretsVaultProblem(chosen);
  // A lost sign-in may have been repaired since the last sync: the vault itself answers.
  if (problem && problem !== "needs_sign_in")
    throw answerNotSaved(
      answerNotSavedMessage({ item: first.item.name, vault: chosen.name, reason: problem }),
    );
  const save = {
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    sessionId: input.sessionId,
    requestId: input.requestId,
    saveId: randomUUID(),
  };
  const waitUntil = Date.now() + OTHER_ANSWER_WAIT_MS;
  while (!(await startHumanInputAnswerSave(deps.db, save))) {
    const now = await getSessionHumanInputRequest(
      deps.db,
      context.workspaceId,
      input.sessionId,
      input.requestId,
    );
    if (now?.status !== "pending") return unchanged;
    if (Date.now() >= waitUntil)
      throw answerNotSaved(
        "Another answer to this question is being saved. What you typed is still here: try again in a moment.",
      );
    await sleep(250);
  }
  // Not ended is only slower: it stops counting by itself.
  const done = async () => await endHumanInputAnswerSave(deps.db, save).catch(() => {});
  try {
    const saved = await saveItems(deps, context, chosen, items.values(), async () => {
      await startHumanInputAnswerSave(deps.db, save);
    });
    const savedIds = new Set(saved.map((answer) => answer.questionId));
    return {
      saved,
      remaining: input.answers.filter((answer) => !savedIds.has(answer.questionId)),
      done,
    };
  } catch (error) {
    await done();
    throw error;
  }
}

async function saveItems(
  deps: { db: Database; encryptionKey: Uint8Array | null; providers: VaultProviderRegistry },
  context: ReturnType<typeof humanSecretWriteContext>,
  chosen: AnswerNewSecretsVault,
  items: Iterable<ItemAnswers>,
  stillSaving: () => Promise<void>,
): Promise<SavedSecretAnswer[]> {
  const saved: SavedSecretAnswer[] = [];
  for (const { answers, item } of items) {
    await stillSaving();
    const { vaultName, itemName } = await saveInNewSecretsVault(
      {
        ...deps,
        context,
        resolveReference: () => Promise.reject(new Error("an answer holds no reference")),
      },
      { vaultId: chosen.id, item },
    ).catch((error: unknown) => {
      if (!(error instanceof VaultError)) throw error;
      throw answerNotSaved(
        answerNotSavedMessage({ item: item.name, vault: chosen.name, reason: error }),
      );
    });
    for (const { questionId, username } of answers) {
      saved.push({
        questionId,
        saveTo: "user",
        saved: { vaultName, itemName, username: username?.trim() || null },
      });
    }
  }
  return saved;
}

function assertValueSize(plaintext: string): number {
  const valueSize = Buffer.byteLength(plaintext, "utf8");
  if (valueSize > VAULT_LIMITS.textValueMaxBytes) {
    throw new VaultError(
      "secret_value_too_large",
      `the value is larger than ${VAULT_LIMITS.textValueMaxBytes} bytes`,
      { limit: VAULT_LIMITS.textValueMaxBytes },
    );
  }
  return valueSize;
}

function encrypted(key: Uint8Array, plaintext: string): PreparedSecretValue {
  const valueSize = assertValueSize(plaintext);
  return { valueEncrypted: encryptEnvironmentValue(key, plaintext), valueSize };
}

/**
 * Generate and encrypt write-only secret answers. Agents may only send a
 * generate spec (AC-7): a raw value from an agent is refused here, before
 * anything is written.
 */
export function prepareSecretAnswers(
  settings: Settings,
  answers: readonly HumanInputSecretAnswer[],
  source: SecretAnswerSource,
): PreparedSecretAnswer[] {
  if (answers.length === 0) return [];
  if (source === "agent" && answers.some((answer) => answer.value !== undefined)) {
    throw new SecretAnswerRejectedError(
      "An agent answers a secret question with a {{secret:...}} reference or a generate spec, never a value.",
    );
  }
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key) {
    throw new VaultError(
      "encryption_key_missing",
      "vaults require OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
    );
  }
  return answers.map((answer) => {
    const generated = answer.generate !== undefined;
    const plaintext = generated ? generatePassword(answer.generate) : (answer.value ?? "");
    const username = answer.username?.trim();
    // An SSH private key brings its public key and fingerprint, which an
    // `ssh_key` question saves next to it (see secretAnswerWrite).
    const ssh =
      !generated && looksLikeSshPrivateKey(plaintext)
        ? sshPublicKeyFromPrivateKey(plaintext)
        : null;
    return {
      questionId: answer.questionId,
      saveTo: answer.saveTo,
      ...(answer.vaultId ? { vaultId: answer.vaultId } : {}),
      value: encrypted(key, plaintext),
      ...(username ? { username: { plain: username, ...encrypted(key, username) } } : {}),
      ...(ssh
        ? {
            sshPublicKey: {
              publicKey: encrypted(key, ssh.publicKey),
              fingerprint: encrypted(key, ssh.fingerprint),
            },
          }
        : {}),
      generated,
    };
  });
}

/** A raw value where only a reference or generate spec is allowed. */
export class SecretAnswerRejectedError extends Error {
  override readonly name = "SecretAnswerRejectedError";
}

/** The vault authority that writes a person's answers. */
export function humanSecretWriteContext(input: {
  accountId: string;
  workspaceId: string;
  subjectId: string;
}): Extract<VaultDbContext, { kind: "subject" }> {
  return {
    kind: "subject",
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
  };
}

/** The vault authority that writes an agent attempt's generated answers. */
export function attemptSecretWriteContext(
  principal: Extract<SecretPrincipal, { kind: "attempt" }>,
): VaultDbContext {
  return { kind: "principal", principal };
}

/**
 * Separate the write-only secret answers from a submitted response. They may
 * arrive inside the response (the documented shape) or next to it on the
 * event payload; both are merged and removed from what gets stored.
 */
export function splitSecretAnswers<T>(
  response: T,
  besideResponse: readonly HumanInputSecretAnswer[] | undefined,
): { response: T; secretAnswers: HumanInputSecretAnswer[] } {
  const inside =
    response && typeof response === "object" && "secretAnswers" in response
      ? ((response as { secretAnswers?: HumanInputSecretAnswer[] }).secretAnswers ?? [])
      : [];
  if (!response || typeof response !== "object" || !("secretAnswers" in response)) {
    return { response, secretAnswers: [...(besideResponse ?? [])] };
  }
  const { secretAnswers: _writeOnly, ...rest } = response as T & { secretAnswers?: unknown };
  return { response: rest as T, secretAnswers: [...inside, ...(besideResponse ?? [])] };
}
